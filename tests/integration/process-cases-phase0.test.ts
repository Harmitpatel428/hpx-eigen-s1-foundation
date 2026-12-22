/**
 * Process department Phase 0 — queue/detail/assign scoping (HTTP integration).
 * Real Express router + auth/permission middleware + PostgreSQL, no mocks.
 *
 * Covers:
 *   - Executive (no process:case:view-all) sees only processAssignedTo = self
 *   - Manager (process:case:view-all) sees the full tenant Process queue
 *   - Cross-tenant isolation (another tenant's cases never returned)
 *   - POST /cases/:id/assign writes ONLY processAssignedTo (status/handoff untouched)
 *   - permission denial returns 403
 *   - an out-of-scope / other-tenant / unknown id on detail returns 404
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, DocCaseStatus, ProcessHandoffState, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';

import { createProcessRouter } from '../../src/routes/process.router';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';

let server: http.Server;
let baseUrl: string;
const trackedTenants: string[] = [];

function uid() { return crypto.randomUUID(); }

async function req(method: 'GET' | 'POST', path: string, token?: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1/process${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  let json: any;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}
const get = (p: string, t?: string) => req('GET', p, t);
const post = (p: string, t?: string, b?: unknown) => req('POST', p, t, b);

async function makeSession(userId: string, tenantId: string): Promise<string> {
  const sessionId = uid();
  await prisma.session.create({
    data: {
      id: sessionId, userId, tenantId, status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 3_600_000),
      refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    },
  });
  return jwt.sign({ sessionId, userId, tenantId }, JWT_SECRET, { expiresIn: '1h' });
}

async function permId(slug: string): Promise<string> {
  const p = await prisma.permission.findFirst({ where: { slug } });
  if (!p) throw new Error(`Permission '${slug}' not seeded — run prisma migrate deploy.`);
  return p.id;
}

const pw = bcryptjs.hashSync('Password1!', 4);

async function mkUser(tenantId: string, slugs: string[]) {
  const role = await prisma.role.create({ data: { tenantId, name: `Role-${uid().slice(0, 8)}` } });
  for (const slug of slugs) {
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: await permId(slug) } });
  }
  const user = await prisma.user.create({
    data: { id: uid(), tenantId, email: `u-${uid()}@test.invalid`, password: pw, status: UserStatus.ACTIVE },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  return { user, token: await makeSession(user.id, tenantId) };
}

async function mkCase(
  tenantId: string, createdBy: string,
  o: { status?: DocCaseStatus; processAssignedTo?: string; handoffState?: ProcessHandoffState; transferredAt?: Date } = {},
) {
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'L', lastName: uid().slice(0, 6) } });
  const c = await prisma.docCase.create({
    data: {
      tenantId, leadId: lead.id, createdBy,
      status: o.status ?? DocCaseStatus.PENDING_PROCESS_REVIEW,
      processHandoffState: o.handoffState ?? ProcessHandoffState.PENDING_REVIEW,
      processAssignedTo: o.processAssignedTo ?? null,
      transferredAt: o.transferredAt ?? null,
    },
    select: { id: true },
  });
  return c.id;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/process', createProcessRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message }); return; }
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error' });
  });
  server = http.createServer(app);
  await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>(res => server.close(() => res()));
  for (const tenantId of trackedTenants) {
    await prisma.docCaseEvent.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.caseType.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
    await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  }
  await prisma.$disconnect();
}, 60_000);

const idsOf = (r: { body: any }): string[] => r.body.data.cases.map((c: any) => c.id);

async function seed() {
  const tenantId = uid();
  trackedTenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `proc-${tenantId.slice(0, 8)}` } });

  const manager = await mkUser(tenantId, ['process:view', 'process:case:view-all', 'process:assign']);
  // process:assignable — a Process assignee holds the assignee-pool marker (as the Process Executive preset does)
  const exec = await mkUser(tenantId, ['process:view', 'process:accept', 'process:return', 'process:assignable']);
  const exec2 = await mkUser(tenantId, ['process:view']);

  const mine = await mkCase(tenantId, manager.user.id, { processAssignedTo: exec.user.id });
  const otherAssigned = await mkCase(tenantId, manager.user.id, {
    status: DocCaseStatus.TRANSFERRED_TO_PROCESS, handoffState: ProcessHandoffState.ACCEPTED, processAssignedTo: exec2.user.id,
  });
  const unassigned = await mkCase(tenantId, manager.user.id); // PENDING, processAssignedTo = null

  // A second tenant whose cases must never leak into tenantId's queue.
  const otherTenantId = uid();
  trackedTenants.push(otherTenantId);
  await prisma.tenant.create({ data: { id: otherTenantId, name: `proc-${otherTenantId.slice(0, 8)}` } });
  const foreignAdmin = await mkUser(otherTenantId, ['process:view']);
  const foreignCase = await mkCase(otherTenantId, foreignAdmin.user.id, { processAssignedTo: foreignAdmin.user.id });

  return { tenantId, manager, exec, exec2, mine, otherAssigned, unassigned, foreignCase };
}

describe('Process Phase 0 — queue / detail / assign', () => {
  it('Executive (no view-all) sees only processAssignedTo = self', async () => {
    const s = await seed();
    const res = await get('/cases', s.exec.token);
    expect(res.status).toBe(200);
    expect(idsOf(res).sort()).toEqual([s.mine].sort());
    expect(idsOf(res)).not.toContain(s.otherAssigned);
    expect(idsOf(res)).not.toContain(s.unassigned);
  });

  it('Manager (view-all) sees the full tenant Process queue, never another tenant', async () => {
    const s = await seed();
    const res = await get('/cases', s.manager.token);
    expect(res.status).toBe(200);
    expect(idsOf(res).sort()).toEqual([s.mine, s.otherAssigned, s.unassigned].sort());
    expect(idsOf(res)).not.toContain(s.foreignCase);
  });

  it('detail: in-scope 200, out-of-scope / unknown / other-tenant → 404', async () => {
    const s = await seed();
    expect((await get(`/cases/${s.mine}`, s.exec.token)).status).toBe(200);
    // exec is not assigned otherAssigned → out of scope → 404 (not 403)
    expect((await get(`/cases/${s.otherAssigned}`, s.exec.token)).status).toBe(404);
    expect((await get(`/cases/${uid()}`, s.exec.token)).status).toBe(404);
    // foreign-tenant case id is invisible to this tenant's manager → 404
    expect((await get(`/cases/${s.foreignCase}`, s.manager.token)).status).toBe(404);
    // manager can see all three
    expect((await get(`/cases/${s.unassigned}`, s.manager.token)).status).toBe(200);
  });

  it('assign writes ONLY processAssignedTo (status + handoff state untouched), then exec sees it', async () => {
    const s = await seed();
    const manager2 = await mkUser(s.tenantId, ['process:view', 'process:case:view-all', 'process:assignable']);
    const before = await prisma.docCase.findUnique({ where: { id: s.unassigned } });
    const r = await post(`/cases/${s.unassigned}/assign`, s.manager.token, { assigneeUserId: manager2.user.id });
    expect(r.status).toBe(200);

    const after = await prisma.docCase.findUnique({ where: { id: s.unassigned } });
    expect(after?.processAssignedTo).toBe(manager2.user.id);
    expect(after?.status).toBe(before?.status);                         // unchanged
    expect(after?.processHandoffState).toBe(before?.processHandoffState); // unchanged
    expect(after?.processAcceptedAt).toBe(before?.processAcceptedAt ?? null);

    // Legacy data: an Executive-owned case is still visible to that exec in their self-scoped queue.
    await prisma.docCase.update({ where: { id: s.unassigned }, data: { processAssignedTo: s.exec.user.id } });
    expect(idsOf(await get('/cases', s.exec.token))).toContain(s.unassigned);
  });

  it('assign rejects an Executive (no view-all) as case owner', async () => {
    const s = await seed();
    expect((await post(`/cases/${s.unassigned}/assign`, s.manager.token, { assigneeUserId: s.exec.user.id })).status).toBe(400);
  });

  it('assign rejects a system-role view-all user', async () => {
    const s = await seed();
    const sys = await mkUser(s.tenantId, ['process:view', 'process:case:view-all', 'process:assignable']);
    const ur = await prisma.userRole.findFirstOrThrow({ where: { userId: sys.user.id } });
    await prisma.role.update({ where: { id: ur.roleId }, data: { isSystem: true } });
    expect((await post(`/cases/${s.unassigned}/assign`, s.manager.token, { assigneeUserId: sys.user.id })).status).toBe(400);
  });

  it('assignees pool=owner lists only E-owner; pool=component requires process:view; bad pool 400', async () => {
    const s = await seed();
    const manager2 = await mkUser(s.tenantId, ['process:view', 'process:case:view-all', 'process:assignable']);
    const assignableNoView = await mkUser(s.tenantId, ['process:assignable']);
    const ids = (r: { body: any }): string[] => r.body.data.map((u: any) => u.id);

    const owner = await get('/assignees?pool=owner', s.manager.token);
    expect(owner.status).toBe(200);
    expect(ids(owner)).toEqual([manager2.user.id]);

    const comp = await get('/assignees?pool=component', s.manager.token);
    expect(comp.status).toBe(200);
    expect(ids(comp)).toEqual(expect.arrayContaining([manager2.user.id, s.exec.user.id]));
    expect(ids(comp)).not.toContain(assignableNoView.user.id);

    expect((await get('/assignees?pool=bogus', s.manager.token)).status).toBe(400);
  });

  it('assignees pool=owner excludes a user whose view-all + assignable + view come only via a system role', async () => {
    const s = await seed();
    const sys = await mkUser(s.tenantId, ['process:view', 'process:case:view-all', 'process:assignable']);
    const ur = await prisma.userRole.findFirstOrThrow({ where: { userId: sys.user.id } });
    await prisma.role.update({ where: { id: ur.roleId }, data: { isSystem: true } });
    const owner = await get('/assignees?pool=owner', s.manager.token);
    expect(owner.status).toBe(200);
    expect(owner.body.data.map((u: any) => u.id)).not.toContain(sys.user.id);
  });

  it('assign rejects a non-tenant assignee (400) and a bad uuid (400)', async () => {
    const s = await seed();
    expect((await post(`/cases/${s.unassigned}/assign`, s.manager.token, { assigneeUserId: uid() })).status).toBe(400);
    expect((await post(`/cases/${s.unassigned}/assign`, s.manager.token, { assigneeUserId: 'not-a-uuid' })).status).toBe(400);
  });

  it('permission denial: no process:view → 403 on queue; no process:assign → 403 on assign', async () => {
    const s = await seed();
    const noPerms = await mkUser(s.tenantId, []);
    expect((await get('/cases', noPerms.token)).status).toBe(403);
    expect((await get('/dashboard', noPerms.token)).status).toBe(403);
    // exec has process:view but not process:assign
    expect((await post(`/cases/${s.unassigned}/assign`, s.exec.token, { assigneeUserId: s.exec.user.id })).status).toBe(403);
  });

  it('dashboard counts are view-all/self scoped', async () => {
    const s = await seed();
    const mgr = (await get('/dashboard', s.manager.token)).body.data;
    expect(mgr.incoming).toBeGreaterThanOrEqual(2);   // mine + unassigned are PENDING
    expect(mgr.processing).toBeGreaterThanOrEqual(1);  // otherAssigned is TRANSFERRED
    const ex = (await get('/dashboard', s.exec.token)).body.data;
    expect(ex.incoming).toBe(1);   // only `mine` (PENDING, assigned to exec)
    expect(ex.processing).toBe(0); // exec is assigned no TRANSFERRED case
  });
});

describe('queue pills, dashboard and list agree; detail holds no file locations', () => {
  it('every bucket the screen offers answers, and its rows match both totals', async () => {
    const s = await seed();
    const T = DocCaseStatus.TRANSFERRED_TO_PROCESS, C = ProcessHandoffState.COMPLETED, R = ProcessHandoffState.RETURNED;
    const done = await mkCase(s.tenantId, s.manager.user.id, { status: T, handoffState: C });
    await mkCase(s.tenantId, s.manager.user.id, { status: DocCaseStatus.CLOSED, handoffState: C });          // closed after Process finished
    const back = await mkCase(s.tenantId, s.manager.user.id, { status: DocCaseStatus.RETURNED_TO_DOCUMENTATION, handoffState: R });
    await mkCase(s.tenantId, s.manager.user.id, { status: DocCaseStatus.CLOSED, handoffState: R });          // returned, then closed
    const dash = (await get('/dashboard', s.manager.token)).body.data;
    for (const bucket of ['incoming', 'processing', 'completed', 'returned', 'overdue']) {
      const r = await get(`/cases?status=${bucket}`, s.manager.token);
      expect([bucket, r.status]).toEqual([bucket, 200]);
      expect([bucket, r.body.data.cases.length, r.body.data.counts[bucket]]).toEqual([bucket, dash[bucket], dash[bucket]]);
    }
    expect(idsOf(await get('/cases?status=completed', s.manager.token))).toEqual([done]);
    expect(idsOf(await get('/cases?status=returned', s.manager.token))).toEqual([back]);
    expect((await get('/cases?status=nope', s.manager.token)).status).toBe(400);
  });

  it('case detail lists documents without their storage location', async () => {
    const s = await seed();
    const doc = await prisma.docCaseDocument.create({ data: { tenantId: s.tenantId, caseId: s.unassigned, name: 'RC' } });
    await prisma.docStorageRef.create({ data: { tenantId: s.tenantId, documentId: doc.id, storageType: 'GOOGLE_DRIVE', reference: 'https://drive.example/SECRET', addedBy: s.manager.user.id } });
    const r = await get(`/cases/${s.unassigned}`, s.manager.token);
    expect(r.body.data.documents.map((d: any) => d.name)).toEqual(['RC']);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|storageRefs/);
  });
});

describe('Process sees only cases handed to Process; return follows ownership', () => {
  const NEVER = { status: DocCaseStatus.ACTIVE, handoffState: ProcessHandoffState.NONE };

  async function world() {
    const s = await seed();
    const manager = await mkUser(s.tenantId, [
      'process:view', 'process:case:view-all', 'process:assign', 'process:return',
      'process:requirement:annotate', 'process:activity:write', 'process:assignable',
    ]);
    return { ...s, manager, mk: (o: Parameters<typeof mkCase>[2]) => mkCase(s.tenantId, manager.user.id, o) };
  }

  it('view-all: a never-transferred case is 404 for detail, activities, assign, annotate and component; nothing written', async () => {
    const w = await world();
    const caseId = await w.mk(NEVER);
    const tenantId = w.tenantId;
    const reqRow = await prisma.docCaseDocument.create({ data: { tenantId, caseId, name: 'R' } });
    const caseType = await prisma.caseType.create({ data: { tenantId, key: `ct-${uid().slice(0, 8)}`, name: 'P', status: 'ACTIVE' } });
    const comp = await prisma.caseTypeComponent.create({ data: { tenantId, caseTypeId: caseType.id, name: 'C' } });
    const pa = await prisma.docCasePolicyAssignment.create({ data: { tenantId, caseId, caseTypeId: caseType.id } });
    const sel = await prisma.docCasePolicyComponent.create({ data: { tenantId, caseId, policyAssignmentId: pa.id, componentId: comp.id } });

    expect((await get(`/cases/${caseId}`, w.manager.token)).status).toBe(404);
    expect((await get(`/cases/${caseId}/activities`, w.manager.token)).status).toBe(404);
    expect((await post(`/cases/${caseId}/activities`, w.manager.token, { type: 'NOTE', subject: 'x' })).status).toBe(404);
    expect((await post(`/cases/${caseId}/assign`, w.manager.token, { assigneeUserId: w.manager.user.id })).status).toBe(404);
    const patched = await fetch(`${baseUrl}/api/v1/process/cases/${caseId}/requirements/${reqRow.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.manager.token}` },
      body: JSON.stringify({ processRequirementStatus: 'BLOCKED' }),
    });
    expect(patched.status).toBe(404);
    expect((await get(`/components/${sel.id}`, w.manager.token)).status).toBe(404);

    expect((await prisma.docCase.findUniqueOrThrow({ where: { id: caseId } })).processAssignedTo).toBeNull();
    expect((await prisma.docCaseDocument.findUniqueOrThrow({ where: { id: reqRow.id } })).processRequirementStatus).toBeNull();
    expect(await prisma.processActivity.count({ where: { caseId } })).toBe(0);
    expect(await prisma.docCaseEvent.count({ where: { caseId } })).toBe(0);
  });

  it('view-all: a leftover activity on a never-transferred case is not listed, completable or editable', async () => {
    const w = await world();
    const caseId = await w.mk({ ...NEVER, processAssignedTo: w.manager.user.id });
    const handed = await w.mk({ processAssignedTo: w.manager.user.id });
    const mkRow = (id: string, subject: string) => prisma.processActivity.create({
      data: { tenantId: w.tenantId, caseId: id, actorUserId: w.manager.user.id, type: 'FOLLOW_UP', subject, state: 'PENDING', scheduledAt: new Date() },
    });
    const stale = await mkRow(caseId, 'stale');
    await mkRow(handed, 'live');

    for (const filter of ['ALL', 'MINE']) {
      const r = await get(`/activities?filter=${filter}`, w.manager.token);
      expect(r.status).toBe(200);
      expect(r.body.data.data.map((a: any) => a.subject)).toEqual(['live']);
      expect(r.body.data.total).toBe(1);
    }
    for (const path of [`/activities/${stale.id}/complete`, `/activities/${stale.id}`]) {
      const r = await fetch(`${baseUrl}/api/v1/process${path}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.manager.token}` },
        body: JSON.stringify({ notes: 'x' }),
      });
      expect(r.status).toBe(404);
    }
    expect(await prisma.processActivity.findUniqueOrThrow({ where: { id: stale.id } })).toEqual(stale);
  });

  it('dashboard: an overdue never-transferred case is not counted', async () => {
    const w = await world();
    const overdue = async () => (await get('/dashboard', w.manager.token)).body.data.overdue;
    const before = await overdue();
    const caseId = await w.mk(NEVER);
    await prisma.docCase.update({ where: { id: caseId }, data: { dueDate: new Date(Date.now() - 86_400_000) } });
    expect(await overdue()).toBe(before);
  });

  it('view-all: every case that was handed to Process stays readable', async () => {
    const w = await world();
    const T = DocCaseStatus.TRANSFERRED_TO_PROCESS;
    const ids = [
      await w.mk({}), // pending
      await w.mk({ status: T, handoffState: ProcessHandoffState.ACCEPTED }),
      await w.mk({ status: DocCaseStatus.RETURNED_TO_DOCUMENTATION, handoffState: ProcessHandoffState.RETURNED }),
      await w.mk({ status: T, handoffState: ProcessHandoffState.NONE }), // pre-handoff-state transfer
      await w.mk({ status: DocCaseStatus.CLOSED, handoffState: ProcessHandoffState.COMPLETED }),
      await w.mk({ status: DocCaseStatus.CLOSED, handoffState: ProcessHandoffState.NONE, transferredAt: new Date() }),
    ];
    for (const id of ids) expect((await get(`/cases/${id}`, w.manager.token)).status).toBe(200);
    const closedNever = await w.mk({ status: DocCaseStatus.CLOSED, handoffState: ProcessHandoffState.NONE });
    expect((await get(`/cases/${closedNever}`, w.manager.token)).status).toBe(404);
  });

  it('return: Executive gets 404 on an unowned case (unchanged) and 200 on their own', async () => {
    const w = await world();
    const before = await prisma.docCase.findUniqueOrThrow({ where: { id: w.unassigned } });
    expect((await post(`/cases/${w.unassigned}/return`, w.exec.token, { reasonCode: 'MISSING_DOCUMENT' })).status).toBe(404);
    expect(await prisma.docCase.findUniqueOrThrow({ where: { id: w.unassigned } })).toEqual(before);
    expect((await post(`/cases/${w.mine}/return`, w.exec.token, { reasonCode: 'MISSING_DOCUMENT' })).status).toBe(200);
  });

  it('return: view-all keeps 422 on a wrong state, including a never-transferred case', async () => {
    const w = await world();
    const caseId = await w.mk(NEVER);
    expect((await post(`/cases/${caseId}/return`, w.manager.token, { reasonCode: 'MISSING_DOCUMENT' })).status).toBe(422);
    expect((await post(`/cases/${w.unassigned}/return`, w.manager.token, { reasonCode: 'MISSING_DOCUMENT' })).status).toBe(200);
  });
});
