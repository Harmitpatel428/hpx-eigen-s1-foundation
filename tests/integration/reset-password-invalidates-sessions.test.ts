/**
 * POST /auth/reset-password — must revoke every NON-TERMINAL session (integration, real PG).
 *
 * This path already revoked sessions, but with an inline `updateMany` matching only
 * `status: 'ACTIVE'` and no tenant scoping — so a CREATED (minted, never-yet-used) session
 * survived a password reset even though authMiddleware and AuthService.refresh both still
 * honour CREATED. It now shares invalidateAllSessionsInTx with change-password, inside the
 * same transaction as the password write, so the whole thing fails closed.
 *
 * Harness mirrors change-password-invalidates-sessions.test.ts.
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

const OLD = 'OldPass123!';
const NEXT = 'ResetPass456!';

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
    console.error('[reset-password-test] Unhandled error:', detail);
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
const resetPassword = (token: string, newPassword: string) =>
  call('POST', '/api/v1/auth/reset-password', { body: { token, newPassword } });

type Device = { sessionId: string; refreshToken: string; accessToken: string };

async function mintDevice(opts: { userId?: string; status?: SessionStatus } = {}): Promise<Device> {
  const userId = opts.userId ?? USER_ID;
  const secret = crypto.randomBytes(64).toString('hex');
  const session = await prisma.session.create({
    data: {
      tenantId: TENANT_ID,
      userId,
      status: opts.status ?? SessionStatus.ACTIVE,
      refreshTokenHash: crypto.createHash('sha256').update(secret).digest('hex'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  return {
    sessionId: session.id,
    refreshToken: `${session.id}.${secret}`,
    accessToken: authService.signAccessToken({ userId, tenantId: TENANT_ID, sessionId: session.id }),
  };
}

/** A usable reset token. The router hashes with sha256 hex (TokenService.hashToken). */
async function mintResetToken(userId = USER_ID): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await prisma.passwordResetToken.create({
    data: {
      userId,
      tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  return token;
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
      email: `rstpw-${label}-${tag}@x.com`,
      password: await bcrypt.hash(OLD, 12),
      tenantId: TENANT_ID,
      status: 'ACTIVE',
      emailVerified: new Date(),
    },
  });
}

beforeAll(async () => {
  await prisma.tenant.create({ data: { id: TENANT_ID, name: 'ResetPw Tenant' } });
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
  await prisma.passwordResetToken.deleteMany({ where: { user: { tenantId: TENANT_ID } } });
  await prisma.notification.deleteMany({ where: { tenantId: TENANT_ID } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { tenantId: TENANT_ID } });
  await prisma.tenant.delete({ where: { id: TENANT_ID } }).catch(() => undefined);
  await prisma.$disconnect();
});

beforeEach(async () => {
  checkRefreshAttempts.mockReset();
  checkRefreshAttempts.mockResolvedValue(undefined);
  await prisma.session.deleteMany({ where: { tenantId: TENANT_ID } });
  await prisma.passwordResetToken.deleteMany({ where: { user: { tenantId: TENANT_ID } } });
  const password = await bcrypt.hash(OLD, 12);
  await prisma.user.updateMany({ where: { tenantId: TENANT_ID }, data: { password } });
});

describe('POST /auth/reset-password invalidates every non-terminal session', () => {
  it('1. ACTIVE and CREATED sessions all die, access AND refresh', async () => {
    const active1 = await mintDevice();
    const active2 = await mintDevice();
    const created = await mintDevice({ status: SessionStatus.CREATED });
    // Not vacuous: ACTIVE and CREATED both authenticate beforehand.
    expect((await me(active1.accessToken)).status).toBe(200);
    expect((await me(created.accessToken)).status).toBe(200);

    expect((await resetPassword(await mintResetToken(), NEXT)).status).toBe(200);

    const all = [active1, active2, created];
    for (const d of all) {
      const r = await me(d.accessToken);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('SESSION_REVOKED');
    }
    for (const d of all) {
      const r = await refresh(d.refreshToken);
      expect(r.status).toBe(401);
      expect(r.body.code).toBe('AUTHENTICATION_FAILED');
    }

    const after = await rows(all.map((d) => d.sessionId));
    expect(after).toHaveLength(3);
    for (const row of after) {
      expect(row.status).toBe(SessionStatus.INVALIDATED);
      expect(row.invalidatedAt).not.toBeNull();
    }
    expect(await liveCount(USER_ID)).toBe(0);
  });

  it('2. the new password is in place and the reset token is spent', async () => {
    const token = await mintResetToken();
    expect((await resetPassword(token, NEXT)).status).toBe(200);

    const stored = await prisma.user.findUniqueOrThrow({ where: { id: USER_ID } });
    expect(await bcrypt.compare(NEXT, stored.password)).toBe(true);
    expect(await bcrypt.compare(OLD, stored.password)).toBe(false);

    // Replay of a spent token does nothing.
    expect((await resetPassword(token, 'ThirdPassword789!')).status).toBe(400);
  });

  it('3. concurrent refreshes cannot resurrect a session or outlive the reset', async () => {
    const devices: Device[] = [];
    for (let i = 0; i < 3; i++) devices.push(await mintDevice());
    devices.push(await mintDevice({ status: SessionStatus.CREATED }));
    const token = await mintResetToken();

    const results = await Promise.all([
      resetPassword(token, NEXT),
      ...devices.flatMap((d) => [refresh(d.refreshToken), me(d.accessToken), refresh(d.refreshToken)]),
    ]);
    expect(results[0].status).toBe(200);

    const raced = results
      .slice(1)
      .map((r) => r.body?.accessToken as string | undefined)
      .filter((t): t is string => typeof t === 'string');
    for (const t of raced) expect((await me(t)).status).toBe(401);

    for (const d of devices) {
      expect((await me(d.accessToken)).status).toBe(401);
      expect((await refresh(d.refreshToken)).status).toBe(401);
    }
    expect(await liveCount(USER_ID)).toBe(0);
  });

  it('4. FAIL CLOSED: if the invalidation throws, password and reset token both roll back', async () => {
    const d = await mintDevice();
    const token = await mintResetToken();
    const spy = jest
      .spyOn(AuthService.prototype, 'invalidateAllSessionsInTx')
      .mockRejectedValue(new Error('INJECTED_INVALIDATION_FAILURE'));

    try {
      expect((await resetPassword(token, NEXT)).status).toBe(500);

      const stored = await prisma.user.findUniqueOrThrow({ where: { id: USER_ID } });
      expect(await bcrypt.compare(OLD, stored.password)).toBe(true);
      expect(await bcrypt.compare(NEXT, stored.password)).toBe(false);
      // The token must NOT be burned by a failed attempt, or the user loses their one reset.
      const row = await prisma.passwordResetToken.findFirstOrThrow({ where: { userId: USER_ID } });
      expect(row.status).toBe('PENDING');
      expect(row.usedAt).toBeNull();
      expect((await me(d.accessToken)).status).toBe(200);
    } finally {
      spy.mockRestore();
    }

    // And once the fault clears, the same token still works.
    expect((await resetPassword(token, NEXT)).status).toBe(200);
    expect((await me(d.accessToken)).status).toBe(401);
  });

  it('5. an invalid or expired token changes nothing', async () => {
    const d = await mintDevice();
    expect((await resetPassword('not-a-real-token', NEXT)).status).toBe(400);

    const expired = crypto.randomBytes(32).toString('hex');
    await prisma.passwordResetToken.create({
      data: {
        userId: USER_ID,
        tokenHash: crypto.createHash('sha256').update(expired).digest('hex'),
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    expect((await resetPassword(expired, NEXT)).status).toBe(400);

    expect((await me(d.accessToken)).status).toBe(200);
    expect(await liveCount(USER_ID)).toBe(1);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: USER_ID } });
    expect(await bcrypt.compare(OLD, stored.password)).toBe(true);
  });

  it('6. another user in the same tenant keeps their sessions', async () => {
    const mine = await mintDevice();
    const theirs = await mintDevice({ userId: OTHER_USER_ID });

    expect((await resetPassword(await mintResetToken(), NEXT)).status).toBe(200);

    expect((await me(mine.accessToken)).status).toBe(401);
    expect((await me(theirs.accessToken)).status).toBe(200);
    expect((await refresh(theirs.refreshToken)).status).toBe(200);
    expect(await liveCount(OTHER_USER_ID)).toBe(1);
  });
});
