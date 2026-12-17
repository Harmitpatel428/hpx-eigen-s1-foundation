/**
 * A role declares the scopes it may be assigned at (Role.allowedScopes). Assignment rejects any other
 * scope; permission resolution caps an existing assignment at the role's widest allowed scope, so a
 * mis-scoped legacy row cannot widen access. Real routers + auth/permission middleware + PostgreSQL.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import app from '../../src/app';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
let server: http.Server;
let base: string;
let T: string;
let dept: string;
const R: Record<string, string> = {};
let admin: { id: string; token: string };

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '10.3.3.3', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}
async function mkRole(name: string, slugs: string[], data: Record<string, unknown> = {}) {
  const r = await prisma.role.create({ data: { tenantId: T, name, ...data } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
  return r.id;
}
async function mkUser(roles: Array<[string, ScopeType]>) {
  const u = await prisma.user.create({ data: { tenantId: T, email: `sc-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE, departmentId: dept } });
  for (const [roleId, scopeType] of roles) await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType } });
  const sessionId = uid();
  await prisma.session.create({ data: { id: sessionId, userId: u.id, tenantId: T, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId: T }, JWT_SECRET, { expiresIn: '1h' }) };
}
const leadIds = async (token: string) => ((await call('GET', '/leads?pageSize=200', token)).body?.data ?? []).map((l: any) => l.id).sort();

beforeAll(async () => {
  T = uid();
  await prisma.tenant.create({ data: { id: T, name: `scope-ceiling-${T.slice(0, 8)}` } });
  dept = (await prisma.department.create({ data: { tenantId: T, name: 'Sales' } })).id;
  R.exec = await mkRole('Sales Executive', ['lead:view', 'lead:create', 'lead:edit'], { presetKey: 'sales_executive', allowedScopes: [ScopeType.OWN] });
  R.mgr = await mkRole('Sales Manager', ['lead:view', 'lead:assign'], { presetKey: 'sales_manager' });
  R.custom = await mkRole('Regional Viewer', ['lead:view']);
  R.admin = await mkRole('Admin', ['role:manage', 'role:view', 'user:view', 'lead:view']);
  admin = await mkUser([[R.admin, ScopeType.ORGANIZATION]]);
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  await prisma.session.deleteMany({ where: { tenantId: T } });
  await prisma.lead.deleteMany({ where: { tenantId: T } });
  await prisma.userRole.deleteMany({ where: { user: { tenantId: T } } });
  await prisma.rolePermission.deleteMany({ where: { role: { tenantId: T } } });
  await prisma.role.deleteMany({ where: { tenantId: T } });
  await prisma.user.deleteMany({ where: { tenantId: T } });
  await prisma.department.deleteMany({ where: { tenantId: T } });
  await prisma.tenant.deleteMany({ where: { id: T } }).catch(() => {});
  await prisma.$disconnect();
}, 60_000);

describe('assignment validates against Role.allowedScopes', () => {
  it('an executive role at DEPARTMENT is rejected (400) and nothing is written', async () => {
    const u = await mkUser([]);
    const r = await call('POST', `/roles/${R.exec}/users`, admin.token, { userId: u.id, scopeType: 'DEPARTMENT' });
    expect(r.status).toBe(400);
    expect(await prisma.userRole.count({ where: { userId: u.id } })).toBe(0);
  });

  it('an executive role at OWN, a manager at DEPARTMENT and a custom role at ORGANIZATION are accepted', async () => {
    const u = await mkUser([]);
    expect((await call('POST', `/roles/${R.exec}/users`, admin.token, { userId: u.id, scopeType: 'OWN' })).status).toBe(201);
    expect((await call('POST', `/roles/${R.mgr}/users`, admin.token, { userId: u.id, scopeType: 'DEPARTMENT' })).status).toBe(201);
    expect((await call('POST', `/roles/${R.custom}/users`, admin.token, { userId: u.id, scopeType: 'ORGANIZATION' })).status).toBe(201);
  });
});

describe('resolution caps an assignment at the role\'s widest allowed scope', () => {
  it('a legacy executive row at DEPARTMENT resolves to OWN: no other user\'s lead is visible', async () => {
    const owner = await mkUser([[R.exec, ScopeType.OWN]]);
    const foreign = await prisma.lead.create({ data: { tenantId: T, firstName: 'Dept', lastName: 'Lead', ownerId: owner.id } });
    const legacy = await mkUser([[R.exec, ScopeType.DEPARTMENT]]); // written before validation existed
    const mine = await prisma.lead.create({ data: { tenantId: T, firstName: 'Own', lastName: 'Lead', ownerId: legacy.id } });
    expect(await leadIds(legacy.token)).toEqual([mine.id]);
    expect(await leadIds(legacy.token)).not.toContain(foreign.id);
  });

  it('a manager at DEPARTMENT is accepted but does not see the department\'s leads (assigned-only policy)', async () => {
    const owner = await mkUser([[R.exec, ScopeType.OWN]]);
    const lead = await prisma.lead.create({ data: { tenantId: T, firstName: 'Team', lastName: 'Lead', ownerId: owner.id } });
    const mgr = await mkUser([[R.mgr, ScopeType.DEPARTMENT]]);
    expect(await leadIds(mgr.token)).not.toContain(lead.id);
  });
});

describe('role creation and cloning carry the scope metadata', () => {
  it('a clone keeps the source\'s allowed scopes', async () => {
    const r = await call('POST', `/roles/${R.exec}/clone`, admin.token);
    expect(r.status).toBe(201);
    const clone = await prisma.role.findUniqueOrThrow({ where: { id: r.body.data?.id ?? r.body.id } });
    expect(clone.allowedScopes).toEqual(['OWN']);
    expect(clone.presetKey).toBeNull();
  });

  it('POST /roles accepts allowedScopes and rejects empty or unknown values', async () => {
    const ok = await call('POST', '/roles', admin.token, { name: `Viewer ${uid().slice(0, 6)}`, allowedScopes: ['OWN', 'TEAM'] });
    expect(ok.status).toBe(201);
    expect((await prisma.role.findUniqueOrThrow({ where: { id: ok.body.data?.id ?? ok.body.id } })).allowedScopes).toEqual(['OWN', 'TEAM']);
    expect((await call('POST', '/roles', admin.token, { name: `Bad ${uid().slice(0, 6)}`, allowedScopes: [] })).status).toBe(400);
    expect((await call('POST', '/roles', admin.token, { name: `Bad ${uid().slice(0, 6)}`, allowedScopes: ['GALAXY'] })).status).toBe(400);
  });

  it('GET /roles lists each role\'s allowed scopes (so a client can offer only those)', async () => {
    const r = await call('GET', '/roles', admin.token);
    expect(r.status).toBe(200);
    const exec = (r.body as any[]).find(x => x.id === R.exec);
    expect(exec.allowedScopes).toEqual(['OWN']);
  });
});
