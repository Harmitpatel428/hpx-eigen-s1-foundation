/**
 * PUT /api/v1/users/:id/roles — first-class role transition (compare-and-set).
 * Body { from, to, departmentId? }: `from` is the role set the admin is looking at, `to` the target set.
 * Applied atomically (all or nothing), audited once, one permission-cache bump, idempotent on retry,
 * 409 when the user's roles changed underneath, last-admin protected, and an open session of the moved
 * user follows the new roles on its next request. Real app + PostgreSQL, no mocks.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, afterEach, expect, jest } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import app from '../../src/app';
import { PermissionService } from '../../src/services/permission.service';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();
let server: http.Server;
let base: string;
const tenants: string[] = [];

type W = Awaited<ReturnType<typeof world>>;
type U = { id: string; token: string };

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '10.4.4.4', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

/** A tenant with Sales/Documentation departments, preset-shaped roles and an admin. */
async function world() {
  const T = uid();
  tenants.push(T);
  await prisma.tenant.create({ data: { id: T, name: `transition-${T.slice(0, 8)}` } });
  const dS = (await prisma.department.create({ data: { tenantId: T, name: 'Sales' } })).id;
  const dD = (await prisma.department.create({ data: { tenantId: T, name: 'Documentation' } })).id;
  const role = async (name: string, slugs: string[], data: Record<string, unknown> = {}) => {
    const r = await prisma.role.create({ data: { tenantId: T, name, ...data } });
    const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
    await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
    return r.id;
  };
  const R = {
    salesExec: await role('Sales Executive', ['lead:view', 'lead:create', 'lead:edit'], { presetKey: 'sales_executive', allowedScopes: [ScopeType.OWN] }),
    docExec: await role('Documentation Executive', ['lead:view', 'doc:view', 'lead:receive:documentation'], { presetKey: 'documentation_executive', allowedScopes: [ScopeType.OWN] }),
    salesMgr: await role('Sales Manager', ['lead:view', 'lead:assign', 'lead:view:assigned-by-me'], { presetKey: 'sales_manager' }),
    admin: await role('Admin', ['role:manage', 'role:view', 'user:view', 'user:manage', 'lead:view']),
  };
  const mkUser = async (roles: Array<[string, ScopeType]>, departmentId: string | null = dS): Promise<U> => {
    const u = await prisma.user.create({ data: { tenantId: T, email: `tr-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE, departmentId } });
    for (const [roleId, scopeType] of roles) await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType } });
    const sessionId = uid();
    await prisma.session.create({ data: { id: sessionId, userId: u.id, tenantId: T, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
    return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId: T }, JWT_SECRET, { expiresIn: '1h' }) };
  };
  const admin = await mkUser([[R.admin, ScopeType.ORGANIZATION]]);
  return { T, dS, dD, R, admin, mkUser };
}
const rolesOf = async (userId: string) =>
  (await prisma.userRole.findMany({ where: { userId } })).map(r => `${r.roleId}:${r.scopeType}`).sort();
const transition = (w: W, userId: string, body: unknown, token = w.admin.token) => call('PUT', `/users/${userId}/roles`, token, body);
const A = (roleId: string, scopeType: ScopeType = ScopeType.OWN) => ({ roleId, scopeType });

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  for (const T of tenants) {
    await prisma.session.deleteMany({ where: { tenantId: T } });
    await prisma.lead.deleteMany({ where: { tenantId: T } });
    await prisma.userRole.deleteMany({ where: { user: { tenantId: T } } });
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId: T } } });
    await prisma.role.deleteMany({ where: { tenantId: T } });
    await prisma.user.deleteMany({ where: { tenantId: T } });
    await prisma.department.deleteMany({ where: { tenantId: T } });
    await prisma.tenant.deleteMany({ where: { id: T } }).catch(() => {});
  }
  await prisma.$disconnect();
}, 60_000);

describe('PUT /users/:id/roles', () => {
  it('moves Sales → Documentation atomically: old role gone, new role + department set, one audit row', async () => {
    const w = await world();
    const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    const r = await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec)], departmentId: w.dD });
    expect(r.status).toBe(200);
    expect(r.body.data.changed).toBe(true);
    expect(await rolesOf(u.id)).toEqual([`${w.R.docExec}:OWN`]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).departmentId).toBe(w.dD);
    expect(await prisma.auditLog.count({ where: { tenantId: w.T, eventType: 'USER_ROLES_TRANSITIONED', entityId: u.id } })).toBe(1);
  });

  it('an open session follows the new roles on its very next request (no re-login)', async () => {
    const w = await w2();
    const u = await w.mkUser([[w.R.salesMgr, ScopeType.OWN]]);
    const other = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    const assigned = await prisma.lead.create({ data: { tenantId: w.T, firstName: 'By', lastName: 'Me', ownerId: other.id, managerId: u.id } });
    const sees = async () => ((await call('GET', '/leads?pageSize=200', u.token)).body?.data ?? []).map((l: any) => l.id);
    expect(await sees()).toContain(assigned.id);
    expect((await transition(w, u.id, { from: [A(w.R.salesMgr)], to: [A(w.R.docExec)] })).status).toBe(200);
    expect(await sees()).not.toContain(assigned.id);                                   // assigned-by-me ended with the role
    expect((await call('GET', '/documentation/cases?pageSize=5', u.token)).status).toBe(200); // doc:view now held
    expect((await call('POST', '/leads', u.token, { firstName: 'x', lastName: 'y', email: `x-${uid()}@t.invalid` })).status).toBe(403);
  });

  it('is idempotent: retrying an applied transition is a 200 no-op (no audit row, no cache bump)', async () => {
    const w = await world();
    const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    const body = { from: [A(w.R.salesExec)], to: [A(w.R.docExec)] };
    expect((await transition(w, u.id, body)).body.data.changed).toBe(true);
    const bump = jest.spyOn(PermissionService.prototype, 'invalidatePermissionCache');
    const again = await transition(w, u.id, body);
    expect(again.status).toBe(200);
    expect(again.body.data.changed).toBe(false);
    expect(bump).not.toHaveBeenCalled();
    expect(await prisma.auditLog.count({ where: { tenantId: w.T, eventType: 'USER_ROLES_TRANSITIONED', entityId: u.id } })).toBe(1);
  });

  it('bumps the permission cache exactly once for a change', async () => {
    const w = await world();
    const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    const bump = jest.spyOn(PermissionService.prototype, 'invalidatePermissionCache');
    expect((await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec), A(w.R.salesMgr, ScopeType.DEPARTMENT)] })).status).toBe(200);
    expect(bump).toHaveBeenCalledTimes(1);
  });

  it('a stale `from` is a 409 and changes nothing', async () => {
    const w = await world();
    const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN], [w.R.salesMgr, ScopeType.OWN]]);
    const r = await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec)] });
    expect(r.status).toBe(409);
    expect(await rolesOf(u.id)).toEqual([`${w.R.salesExec}:OWN`, `${w.R.salesMgr}:OWN`].sort());
  });

  it('an invalid target (executive at DEPARTMENT, unknown role, foreign department) is a 400 and changes nothing', async () => {
    const w = await world();
    const other = await world();
    const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    for (const to of [[A(w.R.docExec, ScopeType.DEPARTMENT)], [A(uid())], [A(other.R.docExec)]]) {
      expect((await transition(w, u.id, { from: [A(w.R.salesExec)], to })).status).toBe(400);
    }
    expect((await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec)], departmentId: other.dD })).status).toBe(400);
    expect((await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec, 'GALAXY' as ScopeType)] })).status).toBe(400);
    expect(await rolesOf(u.id)).toEqual([`${w.R.salesExec}:OWN`]);
  });

  it('concurrent transitions from the same `from`: exactly one wins, the other is a 409; final state is the winner\'s', async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) {
      const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
      const toA = [A(w.R.docExec)];
      const toB = [A(w.R.salesMgr, ScopeType.DEPARTMENT)];
      const [ra, rb] = await Promise.all([
        transition(w, u.id, { from: [A(w.R.salesExec)], to: toA }),
        transition(w, u.id, { from: [A(w.R.salesExec)], to: toB }),
      ]);
      expect([ra.status, rb.status].sort()).toEqual([200, 409]);
      const winner = ra.status === 200 ? toA : toB;
      expect(await rolesOf(u.id)).toEqual(winner.map(a => `${a.roleId}:${a.scopeType}`).sort());
    }
  });

  it('never removes the tenant\'s last admin (422, unchanged)', async () => {
    const w = await world();
    const r = await transition(w, w.admin.id, { from: [A(w.R.admin, ScopeType.ORGANIZATION)], to: [A(w.R.salesExec)] });
    expect(r.status).toBe(422);
    expect(await rolesOf(w.admin.id)).toEqual([`${w.R.admin}:ORGANIZATION`]);
  });

  it('requires role:manage and stays inside the caller\'s tenant', async () => {
    const w = await world();
    const other = await world();
    const u = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    const exec = await w.mkUser([[w.R.salesExec, ScopeType.OWN]]);
    expect((await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec)] }, exec.token)).status).toBe(403);
    expect((await transition(w, u.id, { from: [A(w.R.salesExec)], to: [A(w.R.docExec)] }, other.admin.token)).status).toBe(404);
    expect(await rolesOf(u.id)).toEqual([`${w.R.salesExec}:OWN`]);
  });
});

// The open-session cell needs no Sales Manager guard rail: a fresh world.
const w2 = world;
