/**
 * Documentation → Process handover (Option B) — integration tests.
 *
 * Exercises the real routes against PostgreSQL:
 *   POST /api/v1/documentation/cases/:id/transfer  (doc:transfer)
 *   GET  /api/v1/process/cases                      (process:view)
 *   POST /api/v1/process/cases/:id/accept           (process:accept)
 *   POST /api/v1/process/cases/:id/return           (process:return)
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, DocCaseStatus, ProcessHandoffState, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { createProcessRouter } from '../../src/routes/process.router';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();

let server: http.Server;
let baseUrl: string;

const TENANT_ID = crypto.randomUUID();
const ADMIN_ID = crypto.randomUUID();   // doc:transfer + process:*
const NOPERMS_ID = crypto.randomUUID(); // nothing

let adminToken: string;
let noPermsToken: string;

function makeTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/documentation', createDocumentationRouter(prisma));
  app.use('/api/v1/process', createProcessRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) {
      res.status(err.httpStatus).json({ code: err.code, message: err.message });
      return;
    }
    const detail = err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err);
    console.error('[process-handoff-test] Unhandled error:', detail);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error', detail });
  });
  return app;
}

async function makeSession(userId: string): Promise<string> {
  const session = await prisma.session.create({
    data: {
      tenantId: TENANT_ID, userId, status: 'ACTIVE',
      refreshTokenHash: await bcrypt.hash(crypto.randomBytes(64).toString('hex'), 12),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  return jwt.sign({ userId, tenantId: TENANT_ID, sessionId: session.id }, process.env.JWT_SECRET!, { expiresIn: '1h' });
}

async function seed() {
  await prisma.tenant.create({ data: { id: TENANT_ID, name: 'Process Test Tenant' } });
  const pw = await bcrypt.hash('TestPass123!', 12);
  await prisma.user.createMany({
    data: [
      { id: ADMIN_ID, email: `ph-admin-${TENANT_ID.slice(0, 8)}@example.com`, password: pw, tenantId: TENANT_ID },
      { id: NOPERMS_ID, email: `ph-nop-${TENANT_ID.slice(0, 8)}@example.com`, password: pw, tenantId: TENANT_ID },
    ],
  });

  // Admin is the full-visibility actor: include process:case:view-all so the queue is
  // unscoped (Phase 0 self-scopes non-view-all callers to processAssignedTo = self).
  const slugs = ['doc:transfer', 'doc:view', 'doc:case:view-all', 'process:view', 'process:accept', 'process:return', 'process:case:view-all', 'process:case:complete'];
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } } });
  if (perms.length !== slugs.length) {
    throw new Error(`process/doc permissions not seeded (found ${perms.length}/${slugs.length}) — run prisma migrate deploy`);
  }

  const adminRole = await prisma.role.create({ data: { tenantId: TENANT_ID, name: 'PH Admin', isSystem: true } });
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: adminRole.id, permissionId: p.id })) });
  await prisma.userRole.create({ data: { userId: ADMIN_ID, roleId: adminRole.id, scopeType: ScopeType.ORGANIZATION } });

  const noPermsRole = await prisma.role.create({ data: { tenantId: TENANT_ID, name: 'PH NoPerms' } });
  await prisma.userRole.create({ data: { userId: NOPERMS_ID, roleId: noPermsRole.id, scopeType: ScopeType.ORGANIZATION } });

  adminToken = await makeSession(ADMIN_ID);
  noPermsToken = await makeSession(NOPERMS_ID);
}

async function createCase(status: DocCaseStatus = DocCaseStatus.ACTIVE, isReady = true) {
  const lead = await prisma.lead.create({
    data: { tenantId: TENANT_ID, firstName: 'PH', lastName: 'Test', email: `ph-${crypto.randomUUID()}@example.com` },
  });
  return prisma.docCase.create({
    data: {
      tenantId: TENANT_ID, leadId: lead.id,
      caseNumber: `HPX-${crypto.randomUUID().slice(0, 4).toUpperCase()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`,
      status, isReady, createdBy: ADMIN_ID,
      // Sending to Process reads the papers, not the flag, so a ready case has an approved one.
      ...(isReady && { documents: { create: { tenantId: TENANT_ID, name: 'PAN Card', status: 'APPROVED', isMandatory: true } } }),
    },
  });
}

function post(path: string, token?: string, body?: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
}
function get(path: string, token?: string) {
  return fetch(`${baseUrl}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
}

const transfer = (id: string, token = adminToken, remarks?: string) =>
  post(`/api/v1/documentation/cases/${id}/transfer`, token, remarks ? { remarks } : {});
const accept = (id: string, token = adminToken) => post(`/api/v1/process/cases/${id}/accept`, token);
const complete = (id: string, token = adminToken) => post(`/api/v1/process/cases/${id}/complete`, token);
const ret = (id: string, reasonCode?: string, note?: string, token = adminToken) =>
  post(`/api/v1/process/cases/${id}/return`, token, { reasonCode, note });

beforeAll(async () => {
  await seed();
  server = makeTestApp().listen(0);
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>(res => server.close(() => res()));
  await prisma.$disconnect();
});

describe('Doc → Process handover', () => {
  it('transfer → appears in queue → accept → leaves queue', async () => {
    const c = await createCase();
    expect((await transfer(c.id)).status).toBe(200);

    const after = await prisma.docCase.findUnique({ where: { id: c.id } });
    expect(after?.status).toBe(DocCaseStatus.PENDING_PROCESS_REVIEW);
    expect(after?.processHandoffState).toBe(ProcessHandoffState.PENDING_REVIEW);

    const queue = await get('/api/v1/process/cases', adminToken);
    expect(queue.status).toBe(200);
    const row = queue.body.data.cases.find((x: any) => x.id === c.id);
    expect(row).toBeTruthy();
    // 6a: queue payload carries caseType (null when unset) and a resolved transferred-by name.
    expect('caseType' in row).toBe(true);
    expect(typeof row.processHandoffByName).toBe('string');
    expect(row.processHandoffByName.length).toBeGreaterThan(0);
    const detail = await get(`/api/v1/process/cases/${row.id}`, adminToken);
    expect(detail.body.data.processHandoffByName).toBe(row.processHandoffByName);

    // Header counts travel in the process:view response and equal direct status counts.
    const PROCESS_QUEUE = ['PENDING_PROCESS_REVIEW', 'TRANSFERRED_TO_PROCESS', 'RETURNED_TO_DOCUMENTATION'] as const;
    const [inc, proc, comp, ret, ovd] = await Promise.all([
      prisma.docCase.count({ where: { tenantId: TENANT_ID, deletedAt: null, status: 'PENDING_PROCESS_REVIEW' } }),
      prisma.docCase.count({ where: { tenantId: TENANT_ID, deletedAt: null, status: 'TRANSFERRED_TO_PROCESS' } }),
      // Completed = Process-owned (TRANSFERRED_TO_PROCESS) with processHandoffState COMPLETED; these are
      // carved out of the processing bucket (processing = TRANSFERRED_TO_PROCESS minus completed).
      prisma.docCase.count({ where: { tenantId: TENANT_ID, deletedAt: null, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'COMPLETED' } }),
      prisma.docCase.count({ where: { tenantId: TENANT_ID, deletedAt: null, status: 'RETURNED_TO_DOCUMENTATION' } }),
      prisma.docCase.count({ where: { tenantId: TENANT_ID, deletedAt: null, status: { in: PROCESS_QUEUE as unknown as string[] }, dueDate: { lt: new Date() } } }),
    ]);
    expect(queue.body.data.counts).toEqual({ incoming: inc, processing: proc - comp, completed: comp, returned: ret, overdue: ovd });
    expect(inc).toBeGreaterThanOrEqual(1);

    expect((await accept(c.id)).status).toBe(200);
    const accepted = await prisma.docCase.findUnique({ where: { id: c.id } });
    expect(accepted?.status).toBe(DocCaseStatus.TRANSFERRED_TO_PROCESS);
    expect(accepted?.processAssignedTo).toBe(ADMIN_ID);

    // /cases now spans all three Process statuses, so assert against the incoming filter:
    // the accepted case left PENDING_PROCESS_REVIEW (it is now TRANSFERRED_TO_PROCESS).
    const queue2 = await get('/api/v1/process/cases?status=incoming', adminToken);
    expect(queue2.body.data.cases.some((x: any) => x.id === c.id)).toBe(false);
    // The accepted case moved out of incoming and into processing.
    expect(queue2.body.data.counts.processing).toBeGreaterThanOrEqual(1);
  });

  it('accept → complete marks Process done without closing the case', async () => {
    const c = await createCase();
    await transfer(c.id);
    await accept(c.id);

    expect((await complete(c.id)).status).toBe(200);

    const done = await prisma.docCase.findUnique({ where: { id: c.id } });
    expect(done?.processHandoffState).toBe(ProcessHandoffState.COMPLETED);
    expect(done?.processCompletedAt).not.toBeNull();
    expect(done?.processCompletedBy).toBe(ADMIN_ID);
    // Completion does NOT close the case — status stays Process-owned.
    expect(done?.status).toBe(DocCaseStatus.TRANSFERRED_TO_PROCESS);

    // Completed cases are carved out of processing and surfaced under `completed`.
    const dash = await get('/api/v1/process/dashboard', adminToken);
    expect(dash.body.data.completed).toBeGreaterThanOrEqual(1);
    const inProc = await get('/api/v1/process/cases?status=processing', adminToken);
    expect(inProc.body.data.cases.some((x: any) => x.id === c.id)).toBe(false);

    // A second complete is an illegal transition (no longer ACCEPTED) → 422.
    expect((await complete(c.id)).status).toBe(422);
  });

  it('complete is gated on process:case:complete (403 without it)', async () => {
    const c = await createCase();
    await transfer(c.id);
    await accept(c.id);
    expect((await complete(c.id, noPermsToken)).status).toBe(403);
  });

  it('transfer → return (reason) → RETURNED_TO_DOCUMENTATION → re-transfer', async () => {
    const c = await createCase();
    await transfer(c.id);
    const r = await ret(c.id, 'MISSING_DOCUMENT');
    expect(r.status).toBe(200);
    const returned = await prisma.docCase.findUnique({ where: { id: c.id } });
    expect(returned?.status).toBe(DocCaseStatus.RETURNED_TO_DOCUMENTATION);
    expect(returned?.processReturnCount).toBe(1);
    expect(returned?.processReturnReasonCode).toBe('MISSING_DOCUMENT');
    // Re-transfer after a return is allowed.
    expect((await transfer(c.id)).status).toBe(200);
  });

  it('rejects return with no reason (400) and OTHER with no note (400)', async () => {
    const c = await createCase();
    await transfer(c.id);
    expect((await ret(c.id, undefined)).status).toBe(400);
    expect((await ret(c.id, 'OTHER', '')).status).toBe(400);
    // OTHER with a note succeeds.
    expect((await ret(c.id, 'OTHER', 'client sent the wrong entity')).status).toBe(200);
  });

  it('rejects accept of a non-pending case (422)', async () => {
    const c = await createCase(); // ACTIVE, never transferred
    expect((await accept(c.id)).status).toBe(422);
  });

  it('accept without process:case:view-all -> 403, case untouched', async () => {
    const c = await createCase();
    await transfer(c.id);
    const role = await prisma.role.create({ data: { tenantId: TENANT_ID, name: `NoVA-${crypto.randomUUID().slice(0, 6)}` } });
    for (const p of await prisma.permission.findMany({ where: { slug: { in: ['process:view', 'process:accept'] } } })) {
      await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: p.id } });
    }
    const uid = crypto.randomUUID();
    await prisma.user.create({ data: { id: uid, email: `nova-${uid}@example.com`, password: 'x', tenantId: TENANT_ID } });
    await prisma.userRole.create({ data: { userId: uid, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
    expect((await accept(c.id, await makeSession(uid))).status).toBe(403);
    const after = await prisma.docCase.findUnique({ where: { id: c.id } });
    expect(after?.status).toBe(DocCaseStatus.PENDING_PROCESS_REVIEW);
    expect(after?.processAssignedTo).toBeNull();
  });

  it('system-role view-all accept makes the actor owner with ownerEligible true', async () => {
    await prisma.user.update({ where: { id: ADMIN_ID }, data: { status: 'ACTIVE' } });
    const c = await createCase();
    await transfer(c.id);
    expect((await accept(c.id)).status).toBe(200);
    expect((await prisma.docCase.findUnique({ where: { id: c.id } }))?.processAssignedTo).toBe(ADMIN_ID);
    const d = await get(`/api/v1/process/cases/${c.id}`, adminToken);
    expect(d.status).toBe(200);
    expect(d.body.data.ownerEligible).toBe(true);
  });

  it('enforces permissions (403) for a user with none', async () => {
    const c = await createCase();
    expect((await transfer(c.id, noPermsToken)).status).toBe(403);
    expect((await get('/api/v1/process/cases', noPermsToken)).status).toBe(403);
    await transfer(c.id); // put it in the queue as admin
    expect((await accept(c.id, noPermsToken)).status).toBe(403);
    expect((await ret(c.id, 'MISSING_DOCUMENT', undefined, noPermsToken)).status).toBe(403);
  });

  it('concurrent transfer: exactly one wins, no double-apply', async () => {
    const c = await createCase();
    const [a, b] = await Promise.all([transfer(c.id), transfer(c.id)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses.filter(s => s === 200)).toHaveLength(1);           // exactly one success
    expect(statuses.find(s => s !== 200)).toBeGreaterThanOrEqual(409); // other lost (409 race or 422 stale)
    const events = await prisma.docCaseEvent.count({
      where: { caseId: c.id, eventType: 'PROCESS_REVIEW_REQUESTED' },
    });
    expect(events).toBe(1); // no duplicate state change
  });
});
