/**
 * Assignment fields are attribution; they grant access only while the user CURRENTLY holds the role
 * marker that made them eligible for the assignment. DocCase.processAssignedTo counts for case
 * visibility only while the assignee holds `process:assignable` (the Process assignee pool) — after a
 * move out of Process, the old assignment stops granting on the next request, on every case surface.
 * Real app + PostgreSQL, no mocks.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus, DocCaseStatus } from '@prisma/client';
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
const R: Record<string, string> = {};
let admin: { id: string; token: string };

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '10.5.5.5', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}
async function role(name: string, slugs: string[], data: Record<string, unknown> = {}) {
  const r = await prisma.role.create({ data: { tenantId: T, name, ...data } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: r.id, permissionId: p.id })) });
  return r.id;
}
async function mkUser(roles: Array<[string, ScopeType]>) {
  const u = await prisma.user.create({ data: { tenantId: T, email: `as-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
  for (const [roleId, scopeType] of roles) await prisma.userRole.create({ data: { userId: u.id, roleId, scopeType } });
  const sessionId = uid();
  await prisma.session.create({ data: { id: sessionId, userId: u.id, tenantId: T, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return { id: u.id, token: jwt.sign({ sessionId, userId: u.id, tenantId: T }, JWT_SECRET, { expiresIn: '1h' }) };
}
/** A case owned (via its lead) by someone else and assigned to `assignee` in Process. */
async function processCase(assignee: string) {
  const owner = await prisma.user.create({ data: { tenantId: T, email: `ow-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
  const lead = await prisma.lead.create({ data: { tenantId: T, firstName: 'Proc', lastName: 'Lead', ownerId: owner.id } });
  const c = await prisma.docCase.create({ data: { tenantId: T, leadId: lead.id, createdBy: owner.id, status: DocCaseStatus.ACTIVE, processAssignedTo: assignee } });
  return { caseId: c.id, leadId: lead.id };
}
/** What the user sees of the case on every Documentation case surface. */
async function surfaces(token: string, c: { caseId: string; leadId: string }) {
  const list = await call('GET', '/documentation/cases?pageSize=100', token);
  return {
    list: (list.body?.data ?? []).some((x: any) => x.id === c.caseId),
    detail: (await call('GET', `/documentation/cases/${c.caseId}`, token)).status,
    caseLead: (await call('GET', `/leads/${c.leadId}?caseId=${c.caseId}`, token)).status,
  };
}

beforeAll(async () => {
  T = uid();
  await prisma.tenant.create({ data: { id: T, name: `assign-role-${T.slice(0, 8)}` } });
  R.procExec = await role('Process Executive', ['process:view', 'process:assignable']);
  R.docExec = await role('Documentation Executive', ['lead:view', 'doc:view']);
  R.admin = await role('Admin', ['role:manage', 'role:view', 'user:view', 'lead:view', 'process:view', 'process:assignable']);
  admin = await mkUser([[R.admin, ScopeType.ORGANIZATION]]);
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  await prisma.docCase.deleteMany({ where: { tenantId: T } });
  await prisma.session.deleteMany({ where: { tenantId: T } });
  await prisma.lead.deleteMany({ where: { tenantId: T } });
  await prisma.userRole.deleteMany({ where: { user: { tenantId: T } } });
  await prisma.rolePermission.deleteMany({ where: { role: { tenantId: T } } });
  await prisma.role.deleteMany({ where: { tenantId: T } });
  await prisma.user.deleteMany({ where: { tenantId: T } });
  await prisma.tenant.deleteMany({ where: { id: T } }).catch(() => {});
  await prisma.$disconnect();
}, 60_000);

describe('processAssignedTo grants case visibility only while the assignee holds process:assignable', () => {
  it('a user holding both a Process and a Documentation role sees their process-assigned case (unchanged)', async () => {
    const u = await mkUser([[R.procExec, ScopeType.OWN], [R.docExec, ScopeType.OWN]]);
    const c = await processCase(u.id);
    expect(await surfaces(u.token, c)).toEqual({ list: true, detail: 200, caseLead: 200 });
  });

  it('after a move out of Process (same open session), the old assignment grants nothing on the next request', async () => {
    const u = await mkUser([[R.procExec, ScopeType.OWN], [R.docExec, ScopeType.OWN]]);
    const c = await processCase(u.id);
    const moved = await call('DELETE', `/roles/${R.procExec}/users/${u.id}`, admin.token);
    expect(moved.status).toBe(204);
    expect(await surfaces(u.token, c)).toEqual({ list: false, detail: 404, caseLead: 404 });
  });

  it('given the Process role back, the same assignment counts again (derived from current roles only)', async () => {
    const u = await mkUser([[R.docExec, ScopeType.OWN]]);
    const c = await processCase(u.id);
    expect((await surfaces(u.token, c)).list).toBe(false);
    expect((await call('POST', `/roles/${R.procExec}/users`, admin.token, { userId: u.id, scopeType: 'OWN' })).status).toBe(201);
    expect(await surfaces(u.token, c)).toEqual({ list: true, detail: 200, caseLead: 200 });
  });

  it('a Process case can only be assigned to a current holder of process:assignable (400 otherwise, nothing written)', async () => {
    const mgrRole = await role(`Process Manager ${uid().slice(0, 6)}`, ['process:view', 'process:assign', 'process:case:view-all']);
    const mgr = await mkUser([[mgrRole, ScopeType.OWN]]);
    const docOnly = await mkUser([[R.docExec, ScopeType.OWN]]);
    const ownerRole = await role(`Process Owner ${uid().slice(0, 6)}`, ['process:view', 'process:assignable', 'process:case:view-all']);
    const inPool = await mkUser([[ownerRole, ScopeType.OWN]]);
    const execNoViewAll = await mkUser([[R.procExec, ScopeType.OWN]]);
    const c = await processCase(inPool.id);
    await prisma.docCase.update({ where: { id: c.caseId }, data: { processAssignedTo: null, status: DocCaseStatus.PENDING_PROCESS_REVIEW } });
    const rejected = await call('POST', `/process/cases/${c.caseId}/assign`, mgr.token, { assigneeUserId: docOnly.id });
    expect(rejected.status).toBe(400);
    expect((await prisma.docCase.findUniqueOrThrow({ where: { id: c.caseId } })).processAssignedTo).toBeNull();
    expect((await call('POST', `/process/cases/${c.caseId}/assign`, mgr.token, { assigneeUserId: execNoViewAll.id })).status).toBe(400);
    expect((await call('POST', `/process/cases/${c.caseId}/assign`, mgr.token, { assigneeUserId: inPool.id })).status).toBe(200);
  });
});
