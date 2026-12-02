/**
 * POST /auth/change-password — must revoke every session (integration, real Postgres).
 *
 * A password change exists to make a leaked password stop working. That is only true if
 * every session dies with it, the caller's own included. Same primitive and same gate as
 * /logout-all: the Session row is what authMiddleware and AuthService.refresh re-read, so
 * flipping every row to INVALIDATED kills every access and refresh token the old password
 * ever produced — and nobody else's.
 *
 * Harness mirrors logout-all-devices.test.ts: in-process express app, real fetch, sessions
 * minted directly, and only checkRefreshAttempts mocked (test env is Redis-free and the
 * real limiter is fail-closed).
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, beforeEach, expect } from '@jest/globals';
import { PrismaClient, SessionStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';

const checkRefreshAttempts = jest.fn();
jest.mock('../../src/services/auth/RateLimitService', () => ({
  ...jest.requireActual('../../src/services/auth/RateLimitService'),
  checkRefreshAttempts: (...args: unknown[]) => checkRefreshAttempts(...args),
}));

import { createAuthRouter } from '../../src/routes/auth.router';
import { AuthService } from '../../src/services/auth.service';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();
const authService = new AuthService(prisma);
let server: http.Server;
let baseUrl: string;

const TENANT_ID = crypto.randomUUID();
const USER_ID = crypto.randomUUID();
const OTHER_USER_ID = crypto.randomUUID();
const tag = TENANT_ID.slice(0, 8);

const CURRENT = 'TestPass123!';
const NEXT = 'BrandNewPass456!';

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
    console.error('[change-password-test] Unhandled error:', detail);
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
const refresh = (refreshToken: string) =>
  call('POST', '/api/v1/auth/refresh', { body: { refreshToken } });
const changePassword = (token: string, currentPassword: string, newPassword: string) =>
  call('POST', '/api/v1/auth/change-password', { token, body: { currentPassword, newPassword } });

type Device = { sessionId: string; refreshToken: string; refreshTokenHash: string; accessToken: string };

/** Mint one "device": a session row plus its own access and refresh tokens. */
async function mintDevice(opts: { userId?: string; status?: SessionStatus } = {}): Promise<Device> {
  const userId = opts.userId ?? USER_ID;
  const secret = crypto.randomBytes(64).toString('hex');
  const refreshTokenHash = crypto.createHash('sha256').update(secret).digest('hex');
  const session = await prisma.session.create({
    data: {
      tenantId: TENANT_ID,
      userId,
      status: opts.status ?? SessionStatus.ACTIVE,
      refreshTokenHash,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  return {
    sessionId: session.id,
    refreshToken: `${session.id}.${secret}`,
    refreshTokenHash,
    accessToken: authService.signAccessToken({ userId, tenantId: TENANT_ID, sessionId: session.id }),
  };
}

const rows = (ids: string[]) => prisma.session.findMany({ where: { id: { in: ids } } });
const liveCount = (userId: string) =>
  prisma.session.count({
    where: { userId, status: { in: [SessionStatus.ACTIVE, SessionStatus.CREATED] } },
  });

async function makeUser(id: string, label: string) {
  await prisma.user.create({
    data: {
      id,
      email: `chpw-${label}-${tag}@x.com`,
      password: await bcrypt.hash(CURRENT, 12),
      tenantId: TENANT_ID,
      status: 'ACTIVE',
      emailVerified: new Date(),
    },
  });
}

beforeAll(async () => {
  await prisma.tenant.create({ data: { id: TENANT_ID, name: 'ChangePw Tenant' } });
  await makeUser(USER_ID, 'main');
  await makeUser(OTHER_USER_ID, 'other');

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
  await prisma.session.deleteMany({ where: { tenantId: TENANT_ID } });
  await prisma.notification.deleteMany({ where: { tenantId: TENANT_ID } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { tenantId: TENANT_ID } });
  await prisma.tenant.delete({ where: { id: TENANT_ID } }).catch(() => undefined);
  await prisma.$disconnect();
});

beforeEach(async () => {
  checkRefreshAttempts.mockReset();
  checkRefreshAttempts.mockResolvedValue(undefined);
  await prisma.session.deleteMany({ where: { tenantId: TENANT_ID } });
  // Each test must start from the known current password — a previous test changed it.
  const password = await bcrypt.hash(CURRENT, 12);
  await prisma.user.updateMany({ where: { tenantId: TENANT_ID }, data: { password } });
});

describe('POST /auth/change-password invalidates every session', () => {
  it('1. multi-session: all three devices die, access AND refresh, caller included', async () => {
    const devices = [await mintDevice(), await mintDevice(), await mintDevice()];
    for (const d of devices) expect((await me(d.accessToken)).status).toBe(200); // not vacuous

    const res = await changePassword(devices[0].accessToken, CURRENT, NEXT);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.sessionsInvalidated).toBe(3);

    // Old access tokens rejected — including the one that made the call.
    for (const d of devices) {
      const r = await me(d.accessToken);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('SESSION_REVOKED');
    }

    // Old refresh tokens rejected, uniformly.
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
    expect(await liveCount(USER_ID)).toBe(0);
  });

  it('2. the new password works afterwards and the old one does not', async () => {
    const d = await mintDevice();
    expect((await changePassword(d.accessToken, CURRENT, NEXT)).status).toBe(200);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: USER_ID } });
    expect(await bcrypt.compare(NEXT, stored.password)).toBe(true);
    expect(await bcrypt.compare(CURRENT, stored.password)).toBe(false);
  });

  it('3. a CREATED (never-used) session is killed too, not just ACTIVE ones', async () => {
    const active = await mintDevice();
    const created = await mintDevice({ status: SessionStatus.CREATED });

    const res = await changePassword(active.accessToken, CURRENT, NEXT);
    expect(res.status).toBe(200);
    expect(res.body.sessionsInvalidated).toBe(2);

    expect((await me(created.accessToken)).status).toBe(401);
    expect((await refresh(created.refreshToken)).status).toBe(401);
    expect(await liveCount(USER_ID)).toBe(0);
  });

  it('4. concurrent refreshes cannot resurrect a session or outlive the change', async () => {
    const devices: Device[] = [];
    for (let i = 0; i < 4; i++) devices.push(await mintDevice());

    // Race the password change against refreshes and authenticated reads on the others.
    const results = await Promise.all([
      changePassword(devices[0].accessToken, CURRENT, NEXT),
      ...devices.slice(1).flatMap((d) => [refresh(d.refreshToken), me(d.accessToken), refresh(d.refreshToken)]),
    ]);
    expect(results[0].status).toBe(200);

    // Whichever refreshes happened to win the race, their tokens must be dead now.
    const raced = results
      .slice(1)
      .map((r) => r.body?.accessToken as string | undefined)
      .filter((t): t is string => typeof t === 'string');
    for (const token of raced) expect((await me(token)).status).toBe(401);

    // And the invariant that actually matters: nothing of this user's is still live.
    for (const d of devices) {
      expect((await me(d.accessToken)).status).toBe(401);
      expect((await refresh(d.refreshToken)).status).toBe(401);
    }
    expect(await liveCount(USER_ID)).toBe(0);
  });

  it('5. a FAILED change (wrong current password) invalidates nothing', async () => {
    const devices = [await mintDevice(), await mintDevice()];

    const res = await changePassword(devices[0].accessToken, 'WrongPassword!', NEXT);
    expect(res.status).toBe(401);

    for (const d of devices) expect((await me(d.accessToken)).status).toBe(200);
    expect(await liveCount(USER_ID)).toBe(2);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: USER_ID } });
    expect(await bcrypt.compare(CURRENT, stored.password)).toBe(true);
  });

  it('5b. FAIL CLOSED: if the invalidation throws, the password write rolls back', async () => {
    const devices = [await mintDevice(), await mintDevice()];
    const spy = jest
      .spyOn(AuthService.prototype, 'invalidateAllSessionsInTx')
      .mockRejectedValue(new Error('INJECTED_INVALIDATION_FAILURE'));

    try {
      const res = await changePassword(devices[0].accessToken, CURRENT, NEXT);
      expect(res.status).toBe(500);

      // The whole point: no half-done state. Old password still works...
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: USER_ID } });
      expect(await bcrypt.compare(CURRENT, stored.password)).toBe(true);
      expect(await bcrypt.compare(NEXT, stored.password)).toBe(false);
      // ...and the sessions it protects are still live, consistent with it.
      for (const d of devices) expect((await me(d.accessToken)).status).toBe(200);
      expect(await liveCount(USER_ID)).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('6. a too-short new password is rejected and invalidates nothing', async () => {
    const d = await mintDevice();
    expect((await changePassword(d.accessToken, CURRENT, 'short')).status).toBe(400);
    expect((await me(d.accessToken)).status).toBe(200);
    expect(await liveCount(USER_ID)).toBe(1);
  });

  it('7. another user in the same tenant keeps their sessions', async () => {
    const mine = await mintDevice();
    const theirs = await mintDevice({ userId: OTHER_USER_ID });

    expect((await changePassword(mine.accessToken, CURRENT, NEXT)).body.sessionsInvalidated).toBe(1);

    expect((await me(theirs.accessToken)).status).toBe(200);
    expect((await refresh(theirs.refreshToken)).status).toBe(200);
    expect(await liveCount(OTHER_USER_ID)).toBe(1);
  });
});
