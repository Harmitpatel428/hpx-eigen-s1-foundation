/**
 * The real app (src/app) against bad accounts and bad input.
 *  - a suspended or terminated user can neither sign in nor keep using a session
 *  - malformed requests are the caller's error (4xx), never a 500
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import app from '../../src/app';
import { AuthService } from '../../src/services/auth.service';

const prisma = new PrismaClient();
const authService = new AuthService(prisma);
const PASSWORD = 'Password1!';
const tenantId = crypto.randomUUID();
let server: http.Server;
let base: string;
let roleId: string;

const send = async (method: string, path: string, token?: string, raw?: string) => {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { ...(raw === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(raw === undefined ? {} : { body: raw }),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};

async function mkUser(status: UserStatus) {
  const user = await prisma.user.create({
    data: { tenantId, email: `rh-${crypto.randomUUID()}@test.invalid`, password: bcryptjs.hashSync(PASSWORD, 4), status, emailVerified: new Date() },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleId, scopeType: 'ORGANIZATION' } });
  return user;
}
const login = (email: string) => send('POST', '/auth/login', undefined, JSON.stringify({ email, password: PASSWORD }));

beforeAll(async () => {
  await prisma.tenant.create({ data: { id: tenantId, name: 'Request hardening' } });
  roleId = (await prisma.role.create({ data: { tenantId, name: 'All Process + roles' } })).id;
  const perms = await prisma.permission.findMany({ where: { OR: [{ slug: { startsWith: 'process:' } }, { slug: { in: ['role:view', 'role:manage', 'lead:view', 'contact:view', 'opportunity:view', 'doc:view', 'audit:view'] } }] } });
  await prisma.rolePermission.createMany({ data: perms.map((p) => ({ roleId, permissionId: p.id })) });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
  await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
  await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  await prisma.$disconnect();
}, 30_000);

describe('disabled accounts', () => {
  it.each([UserStatus.SUSPENDED, UserStatus.TERMINATED])('%s: correct password is refused and no session is created', async (status) => {
    const user = await mkUser(status);
    const r = await login(user.email);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'ACCOUNT_DISABLED' });
    expect(r.body.data?.accessToken).toBeUndefined();
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it('a wrong password does not reveal that the account is disabled', async () => {
    const user = await mkUser(UserStatus.SUSPENDED);
    const r = await send('POST', '/auth/login', undefined, JSON.stringify({ email: user.email, password: 'nope-nope-1' }));
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('INVALID_CREDENTIALS');
  });

  it.each([UserStatus.SUSPENDED, UserStatus.TERMINATED])('%s: a session that is still live stops working', async (status) => {
    const user = await mkUser(UserStatus.ACTIVE);
    const { sessionId } = await authService.createSession(user.id, tenantId);
    const token = authService.signAccessToken({ userId: user.id, tenantId, sessionId });
    expect((await send('GET', '/process/dashboard', token)).status).toBe(200);
    await prisma.user.update({ where: { id: user.id }, data: { status } });
    expect((await send('GET', '/process/dashboard', token)).status).toBe(401);
  });

  it.each([UserStatus.ACTIVE, UserStatus.NEW])('%s accounts still sign in', async (status) => {
    const user = await mkUser(status);
    const r = await login(user.email);
    expect(r.status).toBe(200);
    expect((await send('GET', '/process/dashboard', r.body.data.accessToken)).status).toBe(200);
  });
});

describe('malformed requests are refused, not crashed on', () => {
  const id = crypto.randomUUID();
  let token: string;
  beforeAll(async () => { token = (await login((await mkUser(UserStatus.ACTIVE)).email)).body.data.accessToken; });

  it('broken JSON → 400, oversized body → 413', async () => {
    expect((await send('POST', '/auth/login', undefined, '{"email": ')).status).toBe(400);
    expect((await send('POST', '/auth/login', undefined, JSON.stringify({ email: 'x'.repeat(600 * 1024) }))).status).toBe(413);
  });

  it.each([
    ['POST', `/process/cases/${id}/assign`], ['POST', `/process/components/${id}/assign`], ['POST', `/process/cases/${id}/return`],
    ['POST', `/process/cases/${id}/activities`], ['POST', '/roles'], ['POST', '/auth/login'], ['POST', '/auth/verify-email'],
  ])('%s %s without a body → 400', async (method, path) => {
    expect((await send(method, path, token)).status).toBe(400);
  });

  it.each([
    ['POST', `/process/components/${id}/assign`, { assigneeUserId: [id] }],
    ['POST', `/process/cases/${id}/assign`, { assigneeUserId: [id] }],
    ['POST', `/process/cases/${id}/return`, { reasonCode: 'OTHER', note: 5 }],
    ['POST', `/process/cases/${id}/activities`, { type: 'NOTE', subject: 5 }],
    ['PATCH', `/process/activities/${id}/complete`, { note: 5 }],
    ['PATCH', `/process/activities/${id}`, { notes: 5 }],
    ['POST', '/roles', { name: 5 }],
    ['POST', '/auth/login', { email: 5, password: 5 }],
  ])('%s %s with wrong types → 400', async (method, path, body) => {
    expect((await send(method, path, token, JSON.stringify(body))).status).toBe(400);
  });

  it.each(['/process/cases', '/process/activities', '/leads', '/lead-activities', '/contacts', '/opportunities', '/documentation/cases', '/documentation/activities', '/audit-logs'])('GET %s refuses an unusable page and accepts a normal one', async (path) => {
    for (const q of ['page=abc', 'page=0', 'page=-1', 'page=1.5', 'page=99999999999999999999', 'pageSize=abc', 'pageSize=-1']) {
      expect([q, (await send('GET', `${path}?${q}`, token)).status]).toEqual([q, 400]);
    }
    for (const q of ['', 'page=2&pageSize=5', 'page=&pageSize=']) {
      expect([q, (await send('GET', `${path}?${q}`, token)).status]).toEqual([q, 200]);
    }
  });

  it('a null character in a search and a non-uuid id → 400', async () => {
    expect((await send('GET', '/process/cases?search=%00', token)).status).toBe(400);
    expect((await send('GET', '/roles/abc/permissions', token)).status).toBe(400);
    expect((await send('POST', `/roles/${roleId}/users`, token, JSON.stringify({ userId: 'abc' }))).status).toBe(400);
    expect((await send('POST', `/roles/${roleId}/users`, token, JSON.stringify({ userId: [id] }))).status).toBe(400);
  });
});
