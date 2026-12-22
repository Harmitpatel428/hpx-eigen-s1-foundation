/**
 * Phase 1e — Process visibility scoping on the shared Case Operations Engine routes
 * (HTTP integration; real Express + auth/permission middleware + PostgreSQL, no mocks).
 *
 * Regression coverage for the requireProcessCaseVisible guard: a caller WITHOUT
 * process:case:view-all may only read/act on a case assigned to them (processAssignedTo = self);
 * any other case reads as 404. Holders of process:case:view-all (Manager) reach every case handed to
 * Process; a case never handed over also needs the caller's own Documentation access to it.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';
import { PrismaClient, ScopeType, UserStatus, CaseTypeStatus, DocCaseStatus, ProcessHandoffState } from '@prisma/client';

import { createCaseTimelineRouter, createCaseStageActionsRouter } from '../../src/routes/case-timeline.router';
import { createProcessRouter } from '../../src/routes/process.router';
import { PermissionService } from '../../src/services/permission.service';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();
const permissionService = new PermissionService(prisma);
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
const uid = () => crypto.randomUUID();

let server: http.Server; let baseUrl: string;
let tenantId: string;
let manager: { id: string; token: string }, execA: { id: string; token: string }, execB: { id: string; token: string };
let caseA: string, caseB: string, stageA: string, stageB: string;

const TL = (c: string) => `/api/v1/cases/${c}/timeline`;
const SG = (c: string, s: string) => `/api/v1/cases/${c}/stages/${s}`;

async function req(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
  let json: any; try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}
async function permId(slug: string) { const p = await prisma.permission.findFirst({ where: { slug } }); if (!p) throw new Error(`${slug} not seeded — run prisma migrate deploy`); return p.id; }
async function grant(slugs: string[]) {
  const user = await prisma.user.create({ data: { id: uid(), tenantId, email: `ss-${uid()}@test.invalid`, password: await bcryptjs.hash('x', 4), status: UserStatus.ACTIVE }, select: { id: true } });
  const role = await prisma.role.create({ data: { tenantId, name: `R-${uid().slice(0, 8)}` } });
  for (const s of slugs) await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: await permId(s) } });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  const sid = uid();
  await prisma.session.create({ data: { id: sid, userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3.6e6), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return { id: user.id, token: jwt.sign({ sessionId: sid, userId: user.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
}
async function mkCase(caseTypeId: string, assignee: string) {
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'T', lastName: 'C' }, select: { id: true } });
  const c = await prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: manager.id, caseTypeId, processAssignedTo: assignee, status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.ACCEPTED }, select: { id: true } });
  return c.id;
}

// process:assignable — a Process assignee holds the assignee-pool marker (as the Process Executive preset does)
const EXEC = ['case-timeline:view', 'case-stage:start', 'case-stage:reopen', 'process:assignable']; // NO process:case:view-all
const MGR = ['case-timeline:view', 'case-timeline:manage', 'case-stage:start', 'process:case:view-all'];

beforeAll(async () => {
  tenantId = uid();
  await prisma.tenant.create({ data: { id: tenantId, name: 'SS' } });
  await prisma.tenantSettings.create({ data: { tenantId, caseOperationsEngineEnabled: true } });
  manager = await grant(MGR);
  execA = await grant(EXEC);
  execB = await grant(EXEC);
  await permissionService.invalidatePermissionCache(tenantId);

  const type = await prisma.caseType.create({ data: { tenantId, key: `t_${uid().slice(0, 8)}`, name: 'T', status: CaseTypeStatus.ACTIVE }, select: { id: true } });
  await prisma.caseStageTemplate.create({ data: { tenantId, caseTypeId: type.id, key: 'intake', label: 'Intake', sequence: 0, dependsOnPrevious: false } });
  caseA = await mkCase(type.id, execA.id);
  caseB = await mkCase(type.id, execB.id);

  const app = express();
  app.use(express.json());
  app.use('/api/v1/process', createProcessRouter(prisma));
  app.use('/api/v1/cases/:caseId/timeline', createCaseTimelineRouter(prisma));
  app.use('/api/v1/cases/:caseId/stages', createCaseStageActionsRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message }); return; }
    res.status(500).json({ code: 'INTERNAL_ERROR', message: String(err) });
  });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  // Manager (view-all + manage) materializes both timelines.
  const ta = await req('POST', TL(caseA), manager.token); expect(ta.status).toBe(201); stageA = ta.body.data.stages[0].id;
  const tb = await req('POST', TL(caseB), manager.token); expect(tb.status).toBe(201); stageB = tb.body.data.stages[0].id;
}, 60_000);

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.caseStageEvent.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.caseStage.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.caseTimeline.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.caseStageTemplate.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.docCase.updateMany({ where: { tenantId }, data: { caseTypeId: null } }).catch(() => {});
  await prisma.caseType.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenantSettings.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.docCase.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.userRole.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
  await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
  await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  await prisma.$disconnect();
});

describe('Phase 1e — Process visibility scoping on engine routes', () => {
  it('exec (no view-all) reads their OWN case timeline -> 200', async () => {
    expect((await req('GET', TL(caseA), execA.token)).status).toBe(200);
  });
  it('exec (no view-all) reads a NOT-their case timeline -> 404', async () => {
    expect((await req('GET', TL(caseB), execA.token)).status).toBe(404);
  });
  it('exec (no view-all) stage action on a NOT-their case -> 404', async () => {
    expect((await req('POST', SG(caseB, stageB) + '/start', execA.token)).status).toBe(404);
  });
  it('exec (no view-all) stage action on their OWN case -> 200', async () => {
    expect((await req('POST', SG(caseA, stageA) + '/start', execA.token)).status).toBe(200);
  });
  it('manager (view-all) reads any handed-over case timeline -> 200', async () => {
    expect((await req('GET', TL(caseB), manager.token)).status).toBe(200);
  });
  it('timeline initialize: only on a case handed to Process and inside the caller\'s scope', async () => {
    const { caseTypeId } = await prisma.docCase.findUniqueOrThrow({ where: { id: caseA } });
    const lead = await prisma.lead.create({ data: { tenantId, firstName: 'T', lastName: 'N' } });
    const never = (await prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: manager.id, status: DocCaseStatus.ACTIVE, processHandoffState: ProcessHandoffState.NONE } })).id;
    const lead2 = await prisma.lead.create({ data: { tenantId, firstName: 'T', lastName: 'H' } });
    const handed = (await prisma.docCase.create({ data: { tenantId, leadId: lead2.id, createdBy: manager.id, processAssignedTo: execB.id, status: DocCaseStatus.TRANSFERRED_TO_PROCESS, processHandoffState: ProcessHandoffState.ACCEPTED } })).id;
    const selfOnly = await grant(['case-timeline:manage']); // no process:case:view-all
    const init = (c: string, token: string) => req('POST', `/api/v1/process/cases/${c}/timeline/initialize`, token, { caseTypeId });

    expect((await init(never, manager.token)).status).toBe(404);
    expect((await init(handed, selfOnly.token)).status).toBe(404);
    expect(await prisma.caseTimeline.count({ where: { caseId: { in: [never, handed] } } })).toBe(0);
    for (const id of [never, handed]) expect((await prisma.docCase.findUniqueOrThrow({ where: { id } })).caseTypeId).toBeNull();
    expect((await init(handed, manager.token)).status).toBe(201);
  });
});

describe('Cases never handed to Process — reachable only through the caller\'s own Documentation access', () => {
  let never: string, neverStage: string, neverOwn: string, neverAssigned: string;
  let orgAdmin: { token: string }, managerAndDocExec: { id: string; token: string };

  const mkNever = async (over: { ownerId?: string; processAssignedTo?: string } = {}) => {
    const { caseTypeId } = await prisma.docCase.findUniqueOrThrow({ where: { id: caseA } });
    const lead = await prisma.lead.create({ data: { tenantId, firstName: 'T', lastName: 'N', ownerId: over.ownerId } });
    const c = await prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: manager.id, caseTypeId, processAssignedTo: over.processAssignedTo, status: DocCaseStatus.ACTIVE, processHandoffState: ProcessHandoffState.NONE } });
    const t = await req('POST', TL(c.id), orgAdmin.token); expect(t.status).toBe(201);
    return { id: c.id, stageId: t.body.data.stages[0].id as string };
  };

  beforeAll(async () => {
    orgAdmin = await grant([...MGR, 'doc:view', 'doc:case:view-all']);
    managerAndDocExec = await grant([...MGR, 'doc:view']); // sees only their own Documentation cases
    ({ id: never, stageId: neverStage } = await mkNever());
    neverOwn = (await mkNever({ ownerId: managerAndDocExec.id })).id;
    neverAssigned = (await mkNever({ processAssignedTo: execA.id })).id;
  });

  it('Process Manager gets 404 reading the timeline, and 200 on a handed-over case', async () => {
    expect((await req('GET', TL(never), manager.token)).status).toBe(404);
    expect((await req('GET', TL(never) + '/forecast', manager.token)).status).toBe(404);
    expect((await req('GET', TL(caseA), manager.token)).status).toBe(200);
  });
  it('Process Manager gets 404 on a stage action, and the stage does not change', async () => {
    const before = await prisma.caseStage.findUniqueOrThrow({ where: { id: neverStage } });
    expect((await req('POST', SG(never, neverStage) + '/start', manager.token)).status).toBe(404);
    expect(await prisma.caseStage.findUniqueOrThrow({ where: { id: neverStage } })).toEqual(before);
  });
  it('Process Executive gets 404 even when the case carries their Process assignment', async () => {
    expect((await req('GET', TL(neverAssigned), execA.token)).status).toBe(404);
  });
  it('Process Manager with own-cases Documentation access reaches only their own case', async () => {
    expect((await req('GET', TL(never), managerAndDocExec.token)).status).toBe(404);
    expect((await req('GET', TL(neverOwn), managerAndDocExec.token)).status).toBe(200);
    expect((await req('GET', TL(caseB), managerAndDocExec.token)).status).toBe(200);
  });
  it('Organization Admin (all Documentation cases) is unchanged: reads and acts on any case', async () => {
    expect((await req('GET', TL(never), orgAdmin.token)).status).toBe(200);
    expect((await req('POST', SG(never, neverStage) + '/start', orgAdmin.token)).status).toBe(200);
  });
});
