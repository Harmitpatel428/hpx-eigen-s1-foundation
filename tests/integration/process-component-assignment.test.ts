/**
 * Process component assignment (HTTP integration, real router + middleware + PostgreSQL).
 * Tasks 6-8 append tests here and reuse seedWorld().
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
import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { DocumentationService } from '../../src/services/documentation.service';
import { ProcessComponentService } from '../../src/services/process-component.service';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';

let server: http.Server;
let baseUrl: string;
const trackedTenants: string[] = [];

function uid() { return crypto.randomUUID(); }

async function req(method: 'GET' | 'POST' | 'PATCH', path: string, token?: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1/process${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  let json: any;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}
const get = (p: string, t?: string) => req('GET', p, t);
const post = (p: string, t?: string, b?: unknown) => req('POST', p, t, b);
const patch = (p: string, t?: string, b?: unknown) => req('PATCH', p, t, b);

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

async function mkUser(tenantId: string, slugs: string[], isSystem = false) {
  const role = await prisma.role.create({ data: { tenantId, name: `Role-${uid().slice(0, 8)}`, isSystem } });
  for (const slug of slugs) {
    await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: await permId(slug) } });
  }
  const user = await prisma.user.create({
    data: { id: uid(), tenantId, email: `u-${uid()}@test.invalid`, password: pw, status: UserStatus.ACTIVE },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  return { user, token: await makeSession(user.id, tenantId) };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/process', createProcessRouter(prisma));
  app.use('/api/v1/documentation', createDocumentationRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }); return; }
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error' });
  });
  server = http.createServer(app);
  await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);

afterAll(async () => {
  await new Promise<void>(res => server.close(() => res()));
  for (const tenantId of trackedTenants) {
    await prisma.notification.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCaseEvent.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {}); // cascades assignments/selections/requirements
    await prisma.caseTypeComponent.deleteMany({ where: { tenantId } }).catch(() => {});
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

const MANAGER_PERMS = ['process:view', 'process:case:view-all', 'process:assign', 'process:assignable', 'process:requirement:annotate'];
const EXEC_PERMS = ['process:view', 'process:assignable', 'process:requirement:annotate'];

/** One Window case (TRANSFERRED_TO_PROCESS + ACCEPTED) with components A/B, selections selA/selB and requirements. */
async function seedWorld() {
  const tenantId = uid();
  trackedTenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `comp-${tenantId.slice(0, 8)}` } });

  const manager = await mkUser(tenantId, MANAGER_PERMS);
  const execA = await mkUser(tenantId, EXEC_PERMS);
  const execB = await mkUser(tenantId, EXEC_PERMS);
  const assignableNoView = await mkUser(tenantId, ['process:assignable']);
  const orgAdmin = await mkUser(tenantId, [...MANAGER_PERMS], true);

  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'L', lastName: uid().slice(0, 6) } });
  const docCase = await prisma.docCase.create({
    data: {
      tenantId, leadId: lead.id, createdBy: manager.user.id,
      status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.ACCEPTED,
      processAssignedTo: manager.user.id,
    },
  });
  const caseId = docCase.id;

  const caseType = await prisma.caseType.create({
    data: { tenantId, key: `ct-${uid().slice(0, 8)}`, name: 'Policy One', status: 'ACTIVE' },
  });
  const compA = await prisma.caseTypeComponent.create({ data: { tenantId, caseTypeId: caseType.id, name: 'Comp A', displayOrder: 0 } });
  const compB = await prisma.caseTypeComponent.create({ data: { tenantId, caseTypeId: caseType.id, name: 'Comp B', displayOrder: 1 } });
  const assignment = await prisma.docCasePolicyAssignment.create({
    data: { tenantId, caseId, caseTypeId: caseType.id, createdBy: manager.user.id },
  });
  await prisma.docCase.update({ where: { id: caseId }, data: { caseTypeId: caseType.id } });
  const selA = await prisma.docCasePolicyComponent.create({
    data: { tenantId, caseId, policyAssignmentId: assignment.id, componentId: compA.id, displayOrder: 0 },
  });
  const selB = await prisma.docCasePolicyComponent.create({
    data: { tenantId, caseId, policyAssignmentId: assignment.id, componentId: compB.id, displayOrder: 1 },
  });

  const mkReq = (name: string) => prisma.docCaseDocument.create({ data: { tenantId, caseId, name } });
  const reqShared = await mkReq('Shared');
  const reqAOnly = await mkReq('A only');
  const reqManual = await mkReq('Manual');
  const link = (documentId: string, sel: { id: string; componentId: string }) =>
    prisma.docCaseDocumentComponentSource.create({
      data: {
        tenantId, caseId, documentId, policyAssignmentId: assignment.id,
        policyComponentId: sel.id, componentId: sel.componentId,
      },
    });
  await link(reqShared.id, selA);
  await link(reqShared.id, selB);
  await link(reqAOnly.id, selA);

  return {
    tenantId, caseId, caseType, compA, compB, assignment,
    manager, execA, execB, assignableNoView, orgAdmin,
    selA: selA.id, selB: selB.id,
    reqShared: reqShared.id, reqAOnly: reqAOnly.id, reqManual: reqManual.id,
  };
}

const sel = (id: string) => prisma.docCasePolicyComponent.findUniqueOrThrow({ where: { id } });
const assignUrl = (id: string) => `/components/${id}/assign`;

describe('POST /process/components/:selectionId/assign', () => {
  it('assign writes assignee, event and audit; notifies the new assignee only', async () => {
    const w = await seedWorld();
    const cn = `CN-${uid().slice(0, 8)}`;
    await prisma.docCase.update({ where: { id: w.caseId }, data: { caseNumber: cn } });
    const r = await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ selectionId: w.selA, assignedTo: w.execA.user.id, processStatus: 'NOT_STARTED' });

    const row = await sel(w.selA);
    expect(row.assignedTo).toBe(w.execA.user.id);
    expect(row.assignedBy).toBe(w.manager.user.id);
    expect(row.assignedAt).not.toBeNull();

    const events = await prisma.docCaseEvent.findMany({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_ASSIGNED' } });
    expect(events).toHaveLength(1);
    expect(events[0].payload).toEqual({ selectionId: w.selA, assignedTo: w.execA.user.id, previous: null });

    const audit = await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: 'PROCESS_COMPONENT_ASSIGNED' } });
    expect(audit).toHaveLength(1);
    expect(audit[0].entityType).toBe('DocCasePolicyComponent');
    expect(audit[0].entityId).toBe(w.selA);

    const notes = await prisma.notification.findMany({ where: { tenantId: w.tenantId } });
    expect(notes).toHaveLength(1);
    expect(notes[0].recipientUserId).toBe(w.execA.user.id);
    expect(notes[0].title).toBe('Component assigned to you');
    expect(notes[0].actionUrl).toBe(`/process?component=${w.selA}`);
    expect(notes[0].message).toBe(`Comp A · Policy One · ${cn}`);
  });

  it('reassign keeps processStatus and notifies only the new assignee', async () => {
    const w = await seedWorld();
    await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: 'IN_PROGRESS' } });
    const r = await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execB.user.id });
    expect(r.status).toBe(200);
    expect((await sel(w.selA)).processStatus).toBe('IN_PROGRESS');
    expect(r.body.data.processStatus).toBe('IN_PROGRESS');

    const toB = await prisma.notification.findMany({ where: { recipientUserId: w.execB.user.id } });
    expect(toB.map(n => n.title)).toEqual(['Component reassigned to you']);
    const toA = await prisma.notification.findMany({ where: { recipientUserId: w.execA.user.id } });
    expect(toA).toHaveLength(1); // only the original assignment
    const ev = await prisma.docCaseEvent.findMany({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_ASSIGNED' }, orderBy: { createdAt: 'desc' } });
    expect(ev[0].payload).toEqual({ selectionId: w.selA, assignedTo: w.execB.user.id, previous: w.execA.user.id });
  });

  it('assign rejects users outside E-component (400)', async () => {
    const w = await seedWorld();
    for (const id of [w.assignableNoView.user.id, w.orgAdmin.user.id, uid()]) {
      const r = await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: id });
      expect(r.status).toBe(400);
    }
    expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: 'nope' })).status).toBe(400);
    expect((await post(assignUrl('nope'), w.manager.token, { assigneeUserId: w.execA.user.id })).status).toBe(400);
    expect((await sel(w.selA)).assignedTo).toBeNull();
  });

  it('assign outside the Window → 422 (pending review and frozen)', async () => {
    const w = await seedWorld();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'PENDING_PROCESS_REVIEW', processHandoffState: 'PENDING_REVIEW' } });
    expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id })).status).toBe(422);

    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'COMPLETED' } });
    expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id })).status).toBe(422);
    expect((await sel(w.selA)).assignedTo).toBeNull();
  });

  it('assign without process:assign → 403', async () => {
    const w = await seedWorld();
    const r = await post(assignUrl(w.selA), w.execA.token, { assigneeUserId: w.execA.user.id });
    expect(r.status).toBe(403);
  });

  it('unknown or foreign selection → 404', async () => {
    const w = await seedWorld();
    const other = await seedWorld();
    expect((await post(assignUrl(uid()), w.manager.token, { assigneeUserId: w.execA.user.id })).status).toBe(404);
    expect((await post(assignUrl(other.selA), w.manager.token, { assigneeUserId: w.execA.user.id })).status).toBe(404);
  });

  it('assigning the current assignee is a no-op', async () => {
    const w = await seedWorld();
    await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    for (const [sel, user] of [[w.selA, w.execA.user.id], [w.selA.toUpperCase(), w.execA.user.id.toUpperCase()]]) {
      const r = await post(assignUrl(sel), w.manager.token, { assigneeUserId: user });
      expect(r.status).toBe(200);
      expect(r.body.data.assignedTo).toBe(w.execA.user.id);
    }
    expect(await prisma.docCaseEvent.count({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_ASSIGNED' } })).toBe(1);
    expect(await prisma.notification.count({ where: { tenantId: w.tenantId } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { tenantId: w.tenantId, eventType: 'PROCESS_COMPONENT_ASSIGNED' } })).toBe(1);
  });

  it('deselect clears assignment; revive starts unassigned NOT_STARTED', async () => {
    const w = await seedWorld();
    await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: 'IN_PROGRESS' } });
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'RETURNED_TO_DOCUMENTATION' } });

    const ctx = { tenantId: w.tenantId, userId: w.manager.user.id };
    const docs = new DocumentationService(prisma);
    await docs.assignPolicies(ctx, w.caseId, { policies: [{ caseTypeId: w.caseType.id, componentIds: [w.compB.id] }] });
    const gone = await sel(w.selA);
    expect(gone.deletedAt).not.toBeNull();
    expect(gone.assignedTo).toBeNull();
    expect(gone.processStatus).toBe('NOT_STARTED');

    await docs.assignPolicies(ctx, w.caseId, { policies: [{ caseTypeId: w.caseType.id, componentIds: [w.compA.id, w.compB.id] }] });
    const revived = await sel(w.selA);
    expect(revived.deletedAt).toBeNull();
    expect(revived.assignedTo).toBeNull();
    expect(revived.assignedAt).toBeNull();
    expect(revived.assignedBy).toBeNull();
    expect(revived.processStatus).toBe('NOT_STARTED');
    expect(revived.statusChangedAt).toBeNull();
  });
});

describe('POST /process/components/:selectionId/:action', () => {
  const act = (id: string, a: string) => `/components/${id}/${a}`;
  const assignTo = async (w: Awaited<ReturnType<typeof seedWorld>>, userId: string) =>
    post(assignUrl(w.selA), w.manager.token, { assigneeUserId: userId });

  it('assignee walks start→complete→reopen; each writes event + audit', async () => {
    const w = await seedWorld();
    await assignTo(w, w.execA.user.id);
    const steps: Array<[string, string, string]> = [['start', 'NOT_STARTED', 'IN_PROGRESS'], ['complete', 'IN_PROGRESS', 'COMPLETED'], ['reopen', 'COMPLETED', 'IN_PROGRESS']];
    for (const [a, from, to] of steps) {
      const r = await post(act(w.selA, a), w.execA.token);
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ selectionId: w.selA, assignedTo: w.execA.user.id, processStatus: to });
      const ev = await prisma.docCaseEvent.findMany({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' }, orderBy: { createdAt: 'desc' } });
      expect(ev[0].payload).toEqual({ selectionId: w.selA, from, to, action: a });
    }
    expect((await sel(w.selA)).statusChangedAt).not.toBeNull();
    expect(await prisma.docCaseEvent.count({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' } })).toBe(3);
    const audit = await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' } });
    expect(audit).toHaveLength(3);
    expect(audit[0].entityId).toBe(w.selA);
  });

  it('manager (view-all) may transition an unassigned component', async () => {
    const w = await seedWorld();
    const r = await post(act(w.selA, 'start'), w.manager.token);
    expect(r.status).toBe(200);
    expect(r.body.data.processStatus).toBe('IN_PROGRESS');
    expect(r.body.data.assignedTo).toBeNull();
  });

  it('non-assignee executive gets 404', async () => {
    const w = await seedWorld();
    await assignTo(w, w.execA.user.id);
    expect((await post(act(w.selA, 'start'), w.execB.token)).status).toBe(404);
    expect((await post(act(w.selB, 'start'), w.execB.token)).status).toBe(404); // unassigned
    expect((await sel(w.selA)).processStatus).toBe('NOT_STARTED');
  });

  it('illegal transition → 422; bad action/id → 400', async () => {
    const w = await seedWorld();
    await assignTo(w, w.execA.user.id);
    expect((await post(act(w.selA, 'complete'), w.execA.token)).status).toBe(422);
    expect((await post(act(w.selA, 'bogus'), w.execA.token)).status).toBe(400);
    expect((await post(act('nope', 'start'), w.execA.token)).status).toBe(400);
  });

  it('Frozen case → 422 for every action', async () => {
    const w = await seedWorld();
    await assignTo(w, w.execA.user.id);
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'COMPLETED' } });
    for (const a of ['start', 'complete', 'reopen']) {
      expect((await post(act(w.selA, a), w.execA.token)).status).toBe(422);
    }
    expect((await sel(w.selA)).processStatus).toBe('NOT_STARTED');
  });

  it('concurrent duplicate start → exactly one transition applied', async () => {
    const w = await seedWorld();
    await assignTo(w, w.execA.user.id);
    const rs = await Promise.all([post(act(w.selA, 'start'), w.execA.token), post(act(w.selA, 'start'), w.execA.token)]);
    const codes = rs.map(r => r.status).sort();
    expect(codes[0]).toBe(200);
    expect([409, 422]).toContain(codes[1]);
    expect(await prisma.docCaseEvent.count({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' } })).toBe(1);
  });

  it('old assignee gets 404 after reassign (sequential; lock-race itself not deterministic)', async () => {
    const w = await seedWorld();
    await assignTo(w, w.execA.user.id);
    await assignTo(w, w.execB.user.id);
    expect((await post(act(w.selA, 'start'), w.execA.token)).status).toBe(404);
    expect((await sel(w.selA)).processStatus).toBe('NOT_STARTED');
  });

  it('assign notification omits the separator when caseNumber is null', async () => {
    const w = await seedWorld();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { caseNumber: `CN-${uid().slice(0, 8)}` } });
    await prisma.$executeRaw`UPDATE "DocCase" SET "caseNumber" = NULL WHERE id = ${w.caseId}::uuid`;
    await assignTo(w, w.execA.user.id);
    const n = await prisma.notification.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect(n.message).toBe('Comp A · Policy One');
  });
});

describe('component read models', () => {
  const assign = (w: Awaited<ReturnType<typeof seedWorld>>, selectionId: string, userId: string) =>
    post(assignUrl(selectionId), w.manager.token, { assigneeUserId: userId });
  const dropPerm = async (userId: string, slug: string) => {
    const ur = await prisma.userRole.findFirstOrThrow({ where: { userId } });
    await prisma.rolePermission.deleteMany({ where: { roleId: ur.roleId, permission: { slug } } });
  };

  it('mine lists only own, Window or Frozen cases, with requirementStatuses from linked sources only', async () => {
    const w = await seedWorld();
    await assign(w, w.selA, w.execA.user.id);
    await prisma.docCaseDocument.update({ where: { id: w.reqShared }, data: { processRequirementStatus: 'RECEIVED_BY_PROCESS' } });

    const r = await get('/components/mine', w.execA.token);
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(1);
    const row = r.body.data[0];
    expect(row).toMatchObject({
      selectionId: w.selA, componentName: 'Comp A', isMandatory: false, policyName: 'Policy One', processStatus: 'NOT_STARTED',
      case: { id: w.caseId, frozen: false },
    });
    expect([...row.requirementStatuses].sort()).toEqual(['RECEIVED_BY_PROCESS', null].sort());

    expect((await get('/components/mine', w.execB.token)).body.data).toEqual([]);

    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'COMPLETED' } });
    const frozen = await get('/components/mine', w.execA.token);
    expect(frozen.body.data.map((x: any) => x.case.frozen)).toEqual([true]);

    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'RETURNED_TO_DOCUMENTATION', processHandoffState: 'RETURNED' } });
    expect((await get('/components/mine', w.execA.token)).body.data).toEqual([]);
  });

  it('mine counts a requirement once however often it is linked, in requirement order, and no deleted one', async () => {
    const w = await seedWorld();
    await assign(w, w.selA, w.execA.user.id);
    const statuses = async () => (await get('/components/mine', w.execA.token)).body.data[0].requirementStatuses;
    const link = (documentId: string, deletedAt: Date | null = null) => prisma.docCaseDocumentComponentSource.create({
      data: { tenantId: w.tenantId, caseId: w.caseId, documentId, policyAssignmentId: w.assignment.id, policyComponentId: w.selA, componentId: w.compA.id, deletedAt },
    });
    await prisma.docCaseDocument.update({ where: { id: w.reqShared }, data: { processRequirementStatus: 'BLOCKED', displayOrder: 2 } });
    await prisma.docCaseDocument.update({ where: { id: w.reqAOnly }, data: { processRequirementStatus: 'RECEIVED_BY_PROCESS', displayOrder: 1 } });
    await link(w.reqShared);
    await link(w.reqManual, new Date());
    expect(await statuses()).toEqual(['RECEIVED_BY_PROCESS', 'BLOCKED']);

    await prisma.docCaseDocument.update({ where: { id: w.reqShared }, data: { deletedAt: new Date() } });
    expect(await statuses()).toEqual(['RECEIVED_BY_PROCESS']);
    await prisma.docCaseDocument.update({ where: { id: w.reqAOnly }, data: { deletedAt: new Date() } });
    expect(await statuses()).toEqual([]);
  });

  it('mine is empty once the user leaves E-component', async () => {
    const w = await seedWorld();
    await assign(w, w.selA, w.execA.user.id);
    expect((await get('/components/mine', w.execA.token)).body.data).toHaveLength(1);

    await dropPerm(w.execA.user.id, 'process:assignable');
    const r = await get('/components/mine', w.execA.token);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([]);

    await dropPerm(w.execA.user.id, 'process:view');
    const svc = new ProcessComponentService(prisma);
    expect(await svc.listMine({ tenantId: w.tenantId, userId: w.execA.user.id })).toEqual([]);
  });

  it('component detail lists sharedWith naming the other component and its assignee', async () => {
    const w = await seedWorld();
    await prisma.user.update({ where: { id: w.execB.user.id }, data: { firstName: 'Bea', lastName: 'Exec' } });
    await assign(w, w.selA, w.execA.user.id);
    await assign(w, w.selB, w.execB.user.id);

    const r = await get(`/components/${w.selA}`, w.execA.token);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({
      selectionId: w.selA, componentName: 'Comp A', policyName: 'Policy One', processStatus: 'NOT_STARTED',
      assignee: { id: w.execA.user.id, eligible: true, emailHandle: w.execA.user.email.split('@')[0] },
      case: { id: w.caseId, windowOpen: true, frozen: false },
    });
    expect(d.assignedAt).not.toBeNull();
    expect(d.requirements.map((q: any) => q.id)).toEqual([w.reqShared, w.reqAOnly]);
    expect(d.requirements[0].sharedWith).toEqual([{ componentName: 'Comp B', assigneeName: 'Bea Exec' }]);
    expect(d.requirements[1].sharedWith).toEqual([]);
    expect(d.requirements[0]).toMatchObject({ name: 'Shared', isMandatory: true, status: 'PENDING_COLLECTION', processRequirementStatus: null });

    // Each requirement names its newest stored file, never a replaced one.
    expect(d.requirements.map((q: any) => q.file)).toEqual([null, null]);
    const mkFile = (createdAt: string, isActive = true) => prisma.document.create({
      data: {
        tenantId: w.tenantId, caseId: w.caseId, requirementId: w.reqAOnly, category: 'GENERAL', name: 'f', originalFilename: 'f.pdf',
        storageKey: `k/${uid()}`, mimeType: 'application/pdf', sizeBytes: 1, sourceChannel: 'FIRM_UPLOAD', uploadedByParty: 'FIRM',
        createdAt: new Date(createdAt), isActive,
      },
    });
    const newest = await mkFile('2026-12-02');
    await mkFile('2026-12-01');
    await mkFile('2026-12-03', false);
    const withFile = (await get(`/components/${w.selA}`, w.execA.token)).body.data.requirements;
    expect(withFile.map((q: any) => q.file)).toEqual([null, { id: newest.id, uploadedAt: newest.createdAt.toISOString() }]);

    // Unassigned sibling → assigneeName null; nameless assignee → email handle.
    await assign(w, w.selB, w.execA.user.id);
    const again = await get(`/components/${w.selA}`, w.manager.token);
    expect(again.body.data.requirements[0].sharedWith).toEqual([{ componentName: 'Comp B', assigneeName: w.execA.user.email.split('@')[0] }]);
    const b = await get(`/components/${w.selB}`, w.manager.token);
    expect(b.body.data.requirements[0].sharedWith).toEqual([{ componentName: 'Comp A', assigneeName: w.execA.user.email.split('@')[0] }]);
  });

  it('component detail 404 body is identical for a foreign, a reassigned-away and a nonexistent id', async () => {
    const w = await seedWorld();
    const other = await seedWorld();
    await assign(w, w.selA, w.execA.user.id);
    await assign(w, w.selA, w.execB.user.id);

    const reassigned = await get(`/components/${w.selA}`, w.execA.token);
    const foreign = await get(`/components/${other.selA}`, w.execA.token);
    const missing = await get(`/components/${uid()}`, w.execA.token);
    const foreignViewAll = await get(`/components/${other.selA}`, w.manager.token);
    for (const r of [reassigned, foreign, missing, foreignViewAll]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual(missing.body);
    }
    expect((await get('/components/nope', w.execA.token)).status).toBe(400);
    expect((await get(`/components/${w.selA}`, w.execB.token)).status).toBe(200);
  });

  it('Process case detail carries policyAssignments with assignee/processStatus and componentSources on documents', async () => {
    const w = await seedWorld();
    await assign(w, w.selA, w.execA.user.id);
    const r = await get(`/cases/${w.caseId}`, w.manager.token);
    expect(r.status).toBe(200);
    expect(r.body.data.ownerEligible).toBe(true);
    const comps = r.body.data.policyAssignments[0].components;
    expect(comps.map((c: any) => c.selectionId)).toEqual([w.selA, w.selB]);
    expect(comps[0].assignee).toMatchObject({ id: w.execA.user.id, eligible: true });
    expect(comps[0].processStatus).toBe('NOT_STARTED');
    expect(comps[1].assignee).toBeNull();
    const shared = r.body.data.documents.find((d: any) => d.id === w.reqShared);
    expect(shared.componentSources.map((s: any) => s.componentName).sort()).toEqual(['Comp A', 'Comp B']);
    expect(r.body.data.documents.find((d: any) => d.id === w.reqManual).componentSources).toEqual([]);
  });

  it('Doc case detail components carry assignee and processStatus', async () => {
    const w = await seedWorld();
    await assign(w, w.selA, w.execA.user.id);
    await dropPerm(w.execA.user.id, 'process:assignable');
    const doc = await mkUser(w.tenantId, ['doc:view', 'doc:case:view-all']);
    const res = await fetch(`${baseUrl}/api/v1/documentation/cases/${w.caseId}`, { headers: { Authorization: `Bearer ${doc.token}` } });
    expect(res.status).toBe(200);
    const data = (await res.json() as any).data;
    const comps = data.policyAssignments[0].components;
    expect(comps[0]).toMatchObject({
      selectionId: w.selA, processStatus: 'NOT_STARTED',
      assignee: { id: w.execA.user.id, firstName: null, lastName: null, emailHandle: w.execA.user.email.split('@')[0], eligible: false },
    });
    expect(comps[1]).toMatchObject({ selectionId: w.selB, assignee: null, processStatus: 'NOT_STARTED' });
    expect(data.documents.find((d: any) => d.id === w.reqShared).componentSources).toHaveLength(2);
  });
});

describe('PATCH /process/cases/:caseId/requirements/:reqId (annotate)', () => {
  const url = (w: Awaited<ReturnType<typeof seedWorld>>, reqId: string) => `/cases/${w.caseId}/requirements/${reqId}`;
  const audits = (w: Awaited<ReturnType<typeof seedWorld>>) =>
    prisma.auditLog.count({ where: { tenantId: w.tenantId, eventType: 'PROCESS_REQUIREMENT_ANNOTATED' } });
  const setup = async () => {
    const w = await seedWorld();
    await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    await post(assignUrl(w.selB), w.manager.token, { assigneeUserId: w.execB.user.id });
    return w;
  };

  it('execA annotates reqShared; execB sees it and may change it (last write wins, two audit rows)', async () => {
    const w = await setup();
    expect((await patch(url(w, w.reqShared), w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(200);
    expect((await prisma.docCaseDocument.findUniqueOrThrow({ where: { id: w.reqShared } })).processRequirementStatus).toBe('BLOCKED');
    const r = await patch(url(w, w.reqShared), w.execB.token, { processRequirementStatus: 'RECEIVED_BY_PROCESS' });
    expect(r.status).toBe(200);
    expect(r.body.data.processRequirementStatus).toBe('RECEIVED_BY_PROCESS');
    expect(await audits(w)).toBe(2);
    const a = await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: 'PROCESS_REQUIREMENT_ANNOTATED' }, orderBy: { createdAt: 'desc' } });
    expect(a[0].payload).toMatchObject({ caseId: w.caseId, from: 'BLOCKED', to: 'RECEIVED_BY_PROCESS' });
  });

  it('execA cannot annotate reqManual or a requirement linked only to selB -> 404', async () => {
    const w = await setup();
    const onlyB = await prisma.docCaseDocument.create({ data: { tenantId: w.tenantId, caseId: w.caseId, name: 'B only' } });
    await prisma.docCaseDocumentComponentSource.create({
      data: { tenantId: w.tenantId, caseId: w.caseId, documentId: onlyB.id, policyAssignmentId: w.assignment.id, policyComponentId: w.selB, componentId: w.compB.id },
    });
    expect((await patch(url(w, w.reqManual), w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(404);
    expect((await patch(url(w, onlyB.id), w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(404);
    expect(await audits(w)).toBe(0);
  });

  it('manager annotates reqManual', async () => {
    const w = await setup();
    const r = await patch(url(w, w.reqManual), w.manager.token, { processRequirementStatus: 'PENDING_EXTERNAL' });
    expect(r.status).toBe(200);
    expect(r.body.data.processRequirementStatus).toBe('PENDING_EXTERNAL');
  });

  it('re-submitting the current value writes no audit row (null == null included)', async () => {
    const w = await setup();
    expect((await patch(url(w, w.reqAOnly), w.execA.token, { processRequirementStatus: null })).status).toBe(200);
    expect(await audits(w)).toBe(0);
    await patch(url(w, w.reqAOnly), w.execA.token, { processRequirementStatus: 'BLOCKED' });
    const r = await patch(url(w, w.reqAOnly), w.execA.token, { processRequirementStatus: 'BLOCKED' });
    expect(r.status).toBe(200);
    expect(r.body.data.processRequirementStatus).toBe('BLOCKED');
    expect(await audits(w)).toBe(1);
  });

  it('execB cannot annotate reqManual -> 404, no audit', async () => {
    const w = await setup();
    expect((await patch(url(w, w.reqManual), w.execB.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(404);
    expect(await audits(w)).toBe(0);
  });

  it("execA's annotation on reqShared shows on execB's component detail", async () => {
    const w = await setup();
    expect((await patch(url(w, w.reqShared), w.execA.token, { processRequirementStatus: 'RECEIVED_BY_PROCESS' })).status).toBe(200);
    const r = await get(`/components/${w.selB}`, w.execB.token);
    expect(r.status).toBe(200);
    expect(r.body.data.requirements.find((q: any) => q.id === w.reqShared).processRequirementStatus).toBe('RECEIVED_BY_PROCESS');
  });

  it('non-view-all annotate requires TRANSFERRED_TO_PROCESS (else 404)', async () => {
    const w = await setup();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'RETURNED_TO_DOCUMENTATION', processHandoffState: 'RETURNED' } });
    expect((await patch(url(w, w.reqShared), w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(404);
    expect((await patch(url(w, w.reqManual), w.manager.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(200);
    expect(await audits(w)).toBe(1);
  });

  it('annotate racing case complete never lands after the completion', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await setup();
      const completer = await mkUser(w.tenantId, ['process:view', 'process:case:view-all', 'process:case:complete']);
      const [a, c] = await Promise.all([
        patch(url(w, w.reqShared), w.execA.token, { processRequirementStatus: 'BLOCKED' }),
        post(`/cases/${w.caseId}/complete`, completer.token),
      ]);
      expect(c.status).toBe(200);
      expect((await prisma.docCase.findUniqueOrThrow({ where: { id: w.caseId } })).processHandoffState).toBe('COMPLETED');
      expect([200, 422]).toContain(a.status);
      const ann = await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: 'PROCESS_REQUIREMENT_ANNOTATED' } });
      const req = await prisma.docCaseDocument.findUniqueOrThrow({ where: { id: w.reqShared } });
      if (a.status === 422) {
        expect(ann).toHaveLength(0);
        expect(req.processRequirementStatus).toBeNull();
      } else {
        // complete()'s own audit row is appended only after it commits, which the annotate's
        // FOR SHARE forces to happen after the annotate commits. processCompletedAt is a JS clock
        // taken before complete() blocks, so it is not a commit-order witness.
        const done = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: w.tenantId, eventType: 'PROCESS_CASE_COMPLETED' } });
        expect(ann).toHaveLength(1);
        expect(ann[0].createdAt.getTime()).toBeLessThanOrEqual(done.createdAt.getTime());
        expect(req.processRequirementStatus).toBe('BLOCKED');
      }
    }
  });

  it('annotate on a Frozen case -> 422 (manager and executive); non-visible still 404', async () => {
    const w = await setup();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: ProcessHandoffState.COMPLETED } });
    expect((await patch(url(w, w.reqShared), w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(422);
    expect((await patch(url(w, w.reqManual), w.manager.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(422);
    expect((await patch(url(w, w.reqManual), w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(404);
    expect(await audits(w)).toBe(0);
  });
});

describe('POST /process/cases/:caseId/components/bulk-assign', () => {
  type World = Awaited<ReturnType<typeof seedWorld>>;
  const bulk = (w: World, ids: unknown, assigneeUserId: string, token = w.manager.token, caseId = w.caseId) =>
    post(`/cases/${caseId}/components/bulk-assign`, token, { selectionIds: ids, assigneeUserId });
  const trail = async (w: World) => ({
    audits: await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: 'PROCESS_COMPONENTS_BULK_ASSIGNED' } }),
    events: await prisma.docCaseEvent.findMany({ where: { tenantId: w.tenantId, eventType: 'PROCESS_COMPONENT_ASSIGNED' } }),
    notes: await prisma.notification.findMany({ where: { tenantId: w.tenantId } }),
  });
  const expectUntouched = async (w: World) => {
    expect((await sel(w.selA)).assignedTo).toBeNull();
    expect((await sel(w.selB)).assignedTo).toBeNull();
    const t = await trail(w);
    expect([t.audits.length, t.events.length, t.notes.length]).toEqual([0, 0, 0]);
  };

  it('assigns all: one audit, one event per component, ONE notification with the case link', async () => {
    const w = await seedWorld();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { caseNumber: `HPX-T-${w.caseId.slice(0, 8)}` } });
    const r = await bulk(w, [w.selA, w.selB, w.selA], w.execA.user.id);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ caseId: w.caseId, assignedTo: w.execA.user.id, changed: 2, unchanged: 0 });
    for (const id of [w.selA, w.selB]) {
      const s = await sel(id);
      expect([s.assignedTo, s.assignedBy]).toEqual([w.execA.user.id, w.manager.user.id]);
      expect(s.assignedAt).not.toBeNull();
    }
    const t = await trail(w);
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0]).toMatchObject({ entityType: 'DocCase', entityId: w.caseId, actorUserId: w.manager.user.id });
    expect((t.audits[0].payload as any).components).toHaveLength(2);
    expect(t.events.map(e => (e.payload as any).selectionId).sort()).toEqual([w.selA, w.selB].sort());
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({
      recipientUserId: w.execA.user.id, type: 'PROCESS_COMPONENT_ASSIGNED', title: '2 components assigned to you',
      message: `HPX-T-${w.caseId.slice(0, 8)}`, actionUrl: `/process?caseId=${w.caseId}`,
    });
  });

  it('mixed selection: no-ops leave no trace; overwrite keeps status and annotations', async () => {
    const w = await seedWorld();
    const at = new Date('2026-01-01T00:00:00Z');
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { assignedTo: w.execA.user.id, assignedAt: at } });
    await prisma.docCasePolicyComponent.update({ where: { id: w.selB }, data: { assignedTo: w.execB.user.id, processStatus: 'IN_PROGRESS' } });
    await prisma.docCaseDocument.update({ where: { id: w.reqShared }, data: { processRequirementStatus: 'RECEIVED_BY_PROCESS' } });
    const links = await prisma.docCaseDocumentComponentSource.findMany({ where: { caseId: w.caseId }, orderBy: { id: 'asc' } });
    const r = await bulk(w, [w.selA, w.selB], w.execA.user.id);
    expect(r.body.data).toMatchObject({ changed: 1, unchanged: 1 });
    expect((await sel(w.selA)).assignedAt).toEqual(at);
    expect(await sel(w.selB)).toMatchObject({ assignedTo: w.execA.user.id, processStatus: 'IN_PROGRESS' });
    const t = await trail(w);
    expect(t.events).toHaveLength(1);
    expect(t.events[0].payload).toEqual({ selectionId: w.selB, assignedTo: w.execA.user.id, previous: w.execB.user.id });
    expect((t.audits[0].payload as any).components).toEqual([{ selectionId: w.selB, previous: w.execB.user.id }]);
    expect(t.notes.map(n => [n.recipientUserId, n.title])).toEqual([[w.execA.user.id, '1 component assigned to you']]);
    // Shared requirement untouched: one status, same component links.
    expect((await prisma.docCaseDocument.findUniqueOrThrow({ where: { id: w.reqShared } })).processRequirementStatus).toBe('RECEIVED_BY_PROCESS');
    expect(await prisma.docCaseDocumentComponentSource.findMany({ where: { caseId: w.caseId }, orderBy: { id: 'asc' } })).toEqual(links);
  });

  it('all already assigned to the target -> 200, nothing written; self-assign notifies nobody', async () => {
    const w = await seedWorld();
    expect((await bulk(w, [w.selA, w.selB], w.manager.user.id)).body.data.changed).toBe(2);
    const before = await trail(w);
    expect(before.notes).toHaveLength(0);
    const r = await bulk(w, [w.selA, w.selB], w.manager.user.id);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ changed: 0, unchanged: 2 });
    const after = await trail(w);
    expect([after.audits.length, after.events.length, after.notes.length]).toEqual([1, 2, 0]);
  });

  it('rejects atomically with the same reason for unknown, deleted, other-case and other-tenant components', async () => {
    const w = await seedWorld();
    const other = await seedWorld();
    const lead = await prisma.lead.create({ data: { tenantId: w.tenantId, firstName: 'L', lastName: 'other' } });
    const case2 = await prisma.docCase.create({ data: { tenantId: w.tenantId, leadId: lead.id, createdBy: w.manager.user.id, status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.ACCEPTED } });
    const pa2 = await prisma.docCasePolicyAssignment.create({ data: { tenantId: w.tenantId, caseId: case2.id, caseTypeId: w.caseType.id, createdBy: w.manager.user.id } });
    const mk = (caseId: string, policyAssignmentId: string, extra = {}) => prisma.docCasePolicyComponent.create({ data: { tenantId: w.tenantId, caseId, policyAssignmentId, componentId: w.compA.id, ...extra } });
    const otherCaseSel = await mk(case2.id, pa2.id);
    for (const bad of [uid(), other.selA, otherCaseSel.id]) {
      const r = await bulk(w, [w.selA, bad, w.selB], w.execA.user.id);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'BULK_ASSIGN_REJECTED', details: { items: [{ selectionId: bad, reason: 'NOT_ON_CASE' }] } });
    }
    await expectUntouched(w);
    await prisma.docCasePolicyComponent.update({ where: { id: w.selB }, data: { deletedAt: new Date() } });
    const r = await bulk(w, [w.selA, w.selB], w.execA.user.id);
    expect(r.body.details.items).toEqual([{ selectionId: w.selB, reason: 'NOT_ON_CASE' }]);
    await expectUntouched(w);
  });

  it('frozen and out-of-window cases reject every item', async () => {
    const w = await seedWorld();
    for (const [status, state, reason] of [
      [DocCaseStatus.TRANSFERRED_TO_PROCESS, ProcessHandoffState.COMPLETED, 'CASE_FROZEN'],
      [DocCaseStatus.PENDING_PROCESS_REVIEW, ProcessHandoffState.PENDING_REVIEW, 'OUT_OF_WINDOW'],
    ] as const) {
      await prisma.docCase.update({ where: { id: w.caseId }, data: { status, processHandoffState: state } });
      const r = await bulk(w, [w.selA, w.selB], w.execA.user.id);
      expect(r.status).toBe(422);
      expect(r.body.details.items.map((i: any) => i.reason)).toEqual([reason, reason]);
    }
    await expectUntouched(w);
  });

  it('authorization, tenant and assignee eligibility', async () => {
    const w = await seedWorld();
    const other = await seedWorld();
    expect((await bulk(w, [w.selA], w.execA.user.id, w.execA.token)).status).toBe(403);
    expect((await post(`/cases/${w.caseId}/components/bulk-assign`, undefined, {})).status).toBe(401);
    const foreign = await bulk(w, [other.selA], w.execA.user.id, w.manager.token, other.caseId);
    const missing = await bulk(w, [other.selA], w.execA.user.id, w.manager.token, uid());
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    for (const bad of [w.assignableNoView.user.id, w.orgAdmin.user.id, other.execA.user.id, uid()]) {
      expect((await bulk(w, [w.selA], bad)).status).toBe(400);
    }
    // Marker revoked after the picker loaded.
    await prisma.rolePermission.deleteMany({ where: { role: { users: { some: { userId: w.execA.user.id } } }, permission: { slug: 'process:assignable' } } });
    expect((await bulk(w, [w.selA], w.execA.user.id)).status).toBe(400);
    await expectUntouched(w);
    await expectUntouched(other);
  });

  it('accepts uppercase uuids and still recognises a no-op', async () => {
    const w = await seedWorld();
    expect((await bulk(w, [w.selA.toUpperCase()], w.execA.user.id.toUpperCase())).body.data.changed).toBe(1);
    expect((await bulk(w, [w.selA.toUpperCase(), w.selA], w.execA.user.id.toUpperCase())).body.data).toMatchObject({ changed: 0, unchanged: 1 });
  });

  it('validates the body', async () => {
    const w = await seedWorld();
    for (const ids of [[], undefined, 'x', ['not-a-uuid'], [w.selA, 5], Array.from({ length: 201 }, uid)]) {
      expect((await bulk(w, ids, w.execA.user.id)).status).toBe(400);
    }
    expect((await bulk(w, [w.selA], 'nope')).status).toBe(400);
    expect((await bulk(w, [w.selA], w.execA.user.id, w.manager.token, 'nope')).status).toBe(400);
    await expectUntouched(w);
  });

  it('parallel bulk assigns serialize: both succeed, one assignee wins every row, history chains', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await seedWorld();
      const rs = await Promise.all([bulk(w, [w.selA, w.selB], w.execA.user.id), bulk(w, [w.selB, w.selA], w.execB.user.id)]);
      expect(rs.map(r => r.status)).toEqual([200, 200]);
      const [a, b] = [await sel(w.selA), await sel(w.selB)];
      expect(a.assignedTo).toBe(b.assignedTo);
      const { events } = await trail(w);
      const forA = events.map(e => e.payload as any).filter(p => p.selectionId === w.selA);
      const first = forA.find(p => p.previous === null)!;
      expect(forA.find(p => p.previous === first.assignedTo)!.assignedTo).toBe(a.assignedTo);
    }
  });

  it('parallel bulk + single assign ends consistent (single may lose its optimistic guard)', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await seedWorld();
      const [b, s] = await Promise.all([bulk(w, [w.selA, w.selB], w.execA.user.id), post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execB.user.id })]);
      expect(b.status).toBe(200);
      expect([200, 409]).toContain(s.status);
      const forA = (await trail(w)).events.map(e => e.payload as any).filter(p => p.selectionId === w.selA);
      const last = forA.find(p => !forA.some(q => q.previous === p.assignedTo))!;
      expect((await sel(w.selA)).assignedTo).toBe(last.assignedTo);
    }
  });

  it('racing case complete: either fully assigned before it or fully rejected after it', async () => {
    for (let i = 0; i < 5; i++) {
      const w = await seedWorld();
      const completer = await mkUser(w.tenantId, ['process:view', 'process:case:view-all', 'process:case:complete']);
      const [b, c] = await Promise.all([bulk(w, [w.selA, w.selB], w.execA.user.id), post(`/cases/${w.caseId}/complete`, completer.token)]);
      expect(c.status).toBe(200);
      const got = [(await sel(w.selA)).assignedTo, (await sel(w.selB)).assignedTo];
      if (b.status === 200) expect(got).toEqual([w.execA.user.id, w.execA.user.id]);
      else { expect(b.status).toBe(422); expect(got).toEqual([null, null]); }
    }
  });
});
