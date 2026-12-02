/**
 * POST /auth/logout-all — "Log out from all devices" (integration, real Postgres).
 *
 * The Session row is the gate (authMiddleware re-reads it on every request, refresh
 * requires CREATED|ACTIVE), so flipping every row to INVALIDATED must kill every access
 * and refresh token of the user — and nobody else's. Only checkRefreshAttempts is mocked
 * (test env is Redis-free; the real limiter is fail-closed), same as auth-refresh-contract.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, beforeEach, expect } from '@jest/globals';
import { PrismaClient, SessionStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

const checkRefreshAttempts = jest.fn();
jest.mock('../../src/services/auth/RateLimitService', () => ({
  ...jest.requireActual('../../src/services/auth/RateLimitService'),
  checkRefreshAttempts: (...args: unknown[]) => checkRefreshAttempts(...args),
}));

import { createAuthRouter } from '../../src/routes/auth.router';
import { AuthService } from '../../src/services/auth.service';
import { AppException } from '../../src/types/exceptions';
import { prisma as sharedPrisma } from '../../src/db';

const prisma = new PrismaClient();
const authService = new AuthService(prisma);
let server: http.Server;
let baseUrl: string;

const TENANT_ID = crypto.randomUUID();
const TENANT_B = crypto.randomUUID();
const USER_ID = crypto.randomUUID();
const OTHER_USER_ID = crypto.randomUUID(); // same tenant
const FOREIGN_USER_ID = crypto.randomUUID(); // other tenant
const tag = TENANT_ID.slice(0, 8);

function makeTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', createAuthRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) {
      res.status(err.httpStatus).json({ code: err.code, message: err.message });
      return;
    }
    const detail = err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err);
    console.error('[logout-all-test] Unhandled error:', detail);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error', detail });
  });
  return app;
}

const call = (method: string, path: string, opts: { body?: unknown; token?: string } = {}) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const me = (token?: string) => call('GET', '/api/v1/auth/me', { token });
const logoutAll = (token?: string) => call('POST', '/api/v1/auth/logout-all', { token });
const refresh = (refreshToken: string) =>
  call('POST', '/api/v1/auth/refresh', { body: { refreshToken } });

type Device = { sessionId: string; refreshToken: string; refreshTokenHash: string; accessToken: string };

/** Mint one "device": a session row + its own access and refresh tokens. */
async function mintDevice(
  opts: { status?: SessionStatus; expiresAt?: Date; userId?: string; tenantId?: string } = {}
): Promise<Device> {
  const userId = opts.userId ?? USER_ID;
  const tenantId = opts.tenantId ?? TENANT_ID;
  const secret = crypto.randomBytes(64).toString('hex');
  const refreshTokenHash = crypto.createHash('sha256').update(secret).digest('hex');
  const session = await prisma.session.create({
    data: {
      tenantId,
      userId,
      status: opts.status ?? SessionStatus.ACTIVE,
      refreshTokenHash,
      expiresAt: opts.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  return {
    sessionId: session.id,
    refreshToken: `${session.id}.${secret}`,
    refreshTokenHash,
    accessToken: authService.signAccessToken({ userId, tenantId, sessionId: session.id }),
  };
}

const rows = (ids: string[]) => prisma.session.findMany({ where: { id: { in: ids } } });
const liveCount = (userId: string) =>
  prisma.session.count({
    where: { userId, status: { in: [SessionStatus.ACTIVE, SessionStatus.CREATED] } },
  });

async function makeUser(id: string, tenantId: string, label: string) {
  await prisma.user.create({
    data: {
      id,
      email: `logout-all-${label}-${tag}@x.com`,
      password: await bcrypt.hash('TestPass123!', 12),
      tenantId,
      status: 'ACTIVE',
      emailVerified: new Date(),
    },
  });
}

beforeAll(async () => {
  await prisma.tenant.create({ data: { id: TENANT_ID, name: 'Logout-All Tenant A' } });
  await prisma.tenant.create({ data: { id: TENANT_B, name: 'Logout-All Tenant B' } });
  await makeUser(USER_ID, TENANT_ID, 'main');
  await makeUser(OTHER_USER_ID, TENANT_ID, 'other');
  await makeUser(FOREIGN_USER_ID, TENANT_B, 'foreign');

  await new Promise<void>((resolve) => {
    server = makeTestApp().listen(0, () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const tenantIds = [TENANT_ID, TENANT_B];
  await prisma.session.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { tenantId: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(() => undefined);
  await prisma.$disconnect();
});

beforeEach(async () => {
  checkRefreshAttempts.mockReset();
  checkRefreshAttempts.mockResolvedValue(undefined);
  // Each test starts from a clean slate of sessions.
  await prisma.session.deleteMany({ where: { tenantId: { in: [TENANT_ID, TENANT_B] } } });
});

describe('POST /auth/logout-all', () => {
  it('1. invalidates every device: access tokens, refresh tokens and rows', async () => {
    const devices = [await mintDevice(), await mintDevice(), await mintDevice()];
    for (const d of devices) expect((await me(d.accessToken)).status).toBe(200); // not vacuous

    const res = await logoutAll(devices[0].accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Signed out of all devices.', count: 3 });

    for (const d of devices) expect((await me(d.accessToken)).status).toBe(401);
    for (const d of devices) {
      const r = await refresh(d.refreshToken);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('AUTHENTICATION_FAILED');
    }
    const after = await rows(devices.map((d) => d.sessionId));
    expect(after).toHaveLength(3);
    for (const row of after) {
      expect(row.status).toBe(SessionStatus.INVALIDATED);
      expect(row.invalidatedAt).not.toBeNull();
    }
  });

  it("2. the caller's own token is dead on its next request", async () => {
    const d = await mintDevice();
    expect((await logoutAll(d.accessToken)).status).toBe(200);
    expect((await me(d.accessToken)).status).toBe(401);
  });

  it('3. old access tokens fail with a session-revoked code; a re-signed JWT for the dead session fails too', async () => {
    const d = await mintDevice();
    await logoutAll(d.accessToken);

    const old = await me(d.accessToken);
    expect(old.status).toBe(401);
    expect(old.body.code).toBe('SESSION_REVOKED');

    // Brand-new, unexpired JWT for the invalidated session: the row is the gate, not token expiry.
    const fresh = authService.signAccessToken({ userId: USER_ID, tenantId: TENANT_ID, sessionId: d.sessionId });
    const res = await me(fresh);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SESSION_REVOKED');
  });

  it('4. old refresh tokens fail uniformly and nothing is rotated', async () => {
    const devices = [await mintDevice(), await mintDevice()];
    await logoutAll(devices[0].accessToken);
    for (const d of devices) {
      const r = await refresh(d.refreshToken);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('AUTHENTICATION_FAILED');
    }
    const after = await rows(devices.map((d) => d.sessionId));
    for (const d of devices) {
      expect(after.find((row) => row.id === d.sessionId)!.refreshTokenHash).toBe(d.refreshTokenHash);
    }
  });

  it('5. concurrent refresh/me/logout-all: no token minted in the race survives, no live row remains', async () => {
    const devices: Device[] = [];
    for (let i = 0; i < 4; i++) devices.push(await mintDevice());
    const [caller, ...others] = devices;

    const results = await Promise.all([
      logoutAll(caller.accessToken),
      ...others.flatMap((d) => [refresh(d.refreshToken), me(d.accessToken), refresh(d.refreshToken)]),
    ]);
    expect(results[0].status).toBe(200);

    // Every access token any refresh handed out during the race must now be dead.
    const raced = results
      .slice(1)
      .filter((r) => r.status === 200 && r.body?.accessToken)
      .map((r) => r.body.accessToken as string);
    for (const t of raced) expect((await me(t)).status).toBe(401);
    for (const d of devices) expect((await me(d.accessToken)).status).toBe(401);
    expect(await liveCount(USER_ID)).toBe(0);
  });

  it('6. replay is a uniform failure with no DB change', async () => {
    const d = await mintDevice();
    await logoutAll(d.accessToken);
    const snapshot = JSON.stringify(await rows([d.sessionId]));

    expect((await logoutAll(d.accessToken)).status).toBe(401);
    const r = await refresh(d.refreshToken);
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('AUTHENTICATION_FAILED');

    expect(JSON.stringify(await rows([d.sessionId]))).toBe(snapshot);
    expect(await prisma.session.count({ where: { userId: USER_ID } })).toBe(1);
  });

  it('7. a fresh login after logout-all works and logout-all on it reports count 1', async () => {
    const old = await mintDevice();
    await logoutAll(old.accessToken);

    const login = await call('POST', '/api/v1/auth/login', {
      body: { email: `logout-all-main-${tag}@x.com`, password: 'TestPass123!' },
    });
    expect(login.status).toBe(200);
    const token: string = login.body.data.accessToken;
    expect((await me(token)).status).toBe(200);

    const res = await logoutAll(token);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
  });

  it('8. negative: missing, garbage, wrong-secret, expired JWT, EXPIRED and REVOKED sessions all 401', async () => {
    const live = await mintDevice();
    const claims = { userId: USER_ID, tenantId: TENANT_ID, sessionId: live.sessionId };

    const missing = await logoutAll(undefined);
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe('MISSING_TOKEN');

    expect((await logoutAll('not-a-jwt')).status).toBe(401);
    expect((await logoutAll(live.accessToken.slice(0, -4) + 'AAAA')).status).toBe(401);
    expect((await logoutAll(jwt.sign(claims, 'some-other-secret', { expiresIn: 60 }))).status).toBe(401);
    expect((await logoutAll(jwt.sign(claims, process.env.JWT_SECRET!, { expiresIn: -1 }))).status).toBe(401);

    const expired = await mintDevice({ status: SessionStatus.EXPIRED });
    expect((await logoutAll(expired.accessToken)).status).toBe(401);
    const revoked = await mintDevice({ status: SessionStatus.REVOKED });
    expect((await logoutAll(revoked.accessToken)).status).toBe(401);

    // None of the failures touched the live session.
    expect((await rows([live.sessionId]))[0].status).toBe(SessionStatus.ACTIVE);
  });

  it('10. a CREATED session mid-promotion is not resurrected by a concurrent logout-all', async () => {
    const assertDead = async (d: Device) => {
      expect((await rows([d.sessionId]))[0].status).toBe(SessionStatus.INVALIDATED);
      expect((await me(d.accessToken)).status).toBe(401);
      const r = await refresh(d.refreshToken);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('AUTHENTICATION_FAILED');
    };

    // (a) Deterministic interleave: the middleware has read the row as CREATED; hold ONLY its
    // CREATED -> ACTIVE write until logout-all has fully committed, then release it.
    const d = await mintDevice({ status: SessionStatus.CREATED });
    const store = sharedPrisma.session as any;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reachedPromote!: () => void;
    const reached = new Promise<void>((r) => (reachedPromote = r));
    let gated = false;
    const spies = (['update', 'updateMany'] as const).map((name) => {
      const orig = store[name].bind(store);
      return jest.spyOn(store, name).mockImplementation(async (args: any) => {
        if (args?.data?.status !== SessionStatus.ACTIVE || gated) return orig(args);
        gated = true; // only the first request's promote is held
        reachedPromote();
        await gate;
        return orig(args);
      });
    });
    try {
      const meInFlight = me(d.accessToken);
      await reached;
      expect((await logoutAll(d.accessToken)).status).toBe(200);
      release();
      await meInFlight; // stale promote runs now, after the invalidation
    } finally {
      release();
      spies.forEach((sp) => sp.mockRestore());
    }
    await assertDead(d);

    // (b) Free race on a fresh CREATED session: /me and logout-all fired together.
    const e = await mintDevice({ status: SessionStatus.CREATED });
    const [meRes, outRes] = await Promise.all([me(e.accessToken), logoutAll(e.accessToken)]);
    expect([200, 401]).toContain(meRes.status);
    expect(outRes.status === 200 || outRes.status === 401).toBe(true);
    await assertDead(e);
  });

  it('9. isolation: other users (same tenant and other tenant) keep their sessions', async () => {
    const mine = await mintDevice();
    const sameTenant = await mintDevice({ userId: OTHER_USER_ID });
    const foreign = await mintDevice({ userId: FOREIGN_USER_ID, tenantId: TENANT_B });

    const res = await logoutAll(mine.accessToken);
    expect(res.body.count).toBe(1);

    for (const d of [sameTenant, foreign]) {
      expect((await rows([d.sessionId]))[0].status).toBe(SessionStatus.ACTIVE);
      expect((await me(d.accessToken)).status).toBe(200);
    }
  });
});
