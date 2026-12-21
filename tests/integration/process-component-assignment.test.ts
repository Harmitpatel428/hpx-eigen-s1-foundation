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
import { DocumentationService } from '../../src/services/documentation.service';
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
    const r = await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    expect(r.status).toBe(200);
    expect(r.body.data.assignedTo).toBe(w.execA.user.id);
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
    console.log('concurrent start statuses:', codes);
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
