/**
 * A firm with one case that Process is working on, over the real routers, middleware and PostgreSQL.
 * Call startServer() in beforeAll and stopServer() in afterAll.
 */
import 'dotenv/config';
import { PrismaClient, DocCaseStatus, ProcessHandoffState, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';

import { createProcessRouter } from '../../src/routes/process.router';
import { createDocumentationRouter } from '../../src/routes/documentation.router';
import { createCaseCalendarRouter } from '../../src/routes/case-calendar.router';
import { createDeadlineSettingsRouter } from '../../src/routes/deadline-settings.router';
import { createRolesRouter } from '../../src/routes/roles.router';
import { createStatusListsRouter } from '../../src/routes/status-lists.router';
import { createUsersRouter } from '../../src/routes/users.router';
import { AppException } from '../../src/types/exceptions';

export const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';

let server: http.Server;
export let baseUrl: string;
const trackedTenants: string[] = [];

export function uid() { return crypto.randomUUID(); }

/** Any address of the app: call('PUT', '/settings/deadlines/people', token, body). */
export async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, token?: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  let json: any;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, body: json };
}
const req = (method: 'GET' | 'POST' | 'PATCH', p: string, t?: string, b?: unknown) => call(method, `/process${p}`, t, b);
export const get = (p: string, t?: string) => req('GET', p, t);
export const post = (p: string, t?: string, b?: unknown) => req('POST', p, t, b);
export const patch = (p: string, t?: string, b?: unknown) => req('PATCH', p, t, b);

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

export async function mkUser(tenantId: string, slugs: string[], isSystem = false) {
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

export async function startServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/process', createProcessRouter(prisma));
  app.use('/api/v1/documentation', createDocumentationRouter(prisma));
  app.use('/api/v1/case-calendar', createCaseCalendarRouter(prisma));
  app.use('/api/v1/settings/deadlines', createDeadlineSettingsRouter(prisma));
  app.use('/api/v1/roles', createRolesRouter(prisma));
  app.use('/api/v1/component-statuses', createStatusListsRouter(prisma));
  app.use('/api/v1/users', createUsersRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }); return; }
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Unexpected error' });
  });
  server = http.createServer(app);
  await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** A firm with deadline history stays in the test database: the database refuses to delete that history. */
export async function stopServer() {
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
}

export const MANAGER_PERMS = ['process:view', 'process:case:view-all', 'process:assign', 'process:assignable', 'process:requirement:annotate', 'process:case:complete'];
export const EXEC_PERMS = ['process:view', 'process:assignable', 'process:requirement:annotate'];

export const STAND_IN_PERMS = ['process:view', 'process:case:view-all', 'process:assign', 'doc:view', 'doc:case:view-all', 'process:case:complete'];

/** Deadlines on, with the three people behind them and the holidays of every year near today confirmed. */
export async function switchOn(tenantId: string, since: Date) {
  const [keeper, deputy, administrator] = [await mkUser(tenantId, STAND_IN_PERMS), await mkUser(tenantId, STAND_IN_PERMS), await mkUser(tenantId, [...STAND_IN_PERMS, 'role:manage'])];
  await prisma.tenantSettings.create({
    data: { tenantId, deadlinesSince: since, keeperId: keeper.user.id, deputyId: deputy.user.id, administratorId: administrator.user.id },
  });
  await prisma.holidayYear.createMany({
    data: Array.from({ length: 16 }, (_, i) => ({ tenantId, year: 2020 + i, confirmedBy: administrator.user.id })),
  });
  return { keeper, deputy, administrator };
}

/** One Window case (TRANSFERRED_TO_PROCESS + ACCEPTED) with components A/B, selections selA/selB and requirements. */
export async function seedWorld(opts: { deadlinesSince?: Date } = {}) {
  const tenantId = uid();
  trackedTenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `comp-${tenantId.slice(0, 8)}` } });

  const manager = await mkUser(tenantId, MANAGER_PERMS);
  const execA = await mkUser(tenantId, EXEC_PERMS);
  const execB = await mkUser(tenantId, EXEC_PERMS);
  const assignableNoView = await mkUser(tenantId, ['process:assignable']);
  const orgAdmin = await mkUser(tenantId, [...MANAGER_PERMS], true);

  const trio = opts.deadlinesSince ? await switchOn(tenantId, opts.deadlinesSince) : null;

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
    keeper: trio?.keeper ?? manager, deputy: trio?.deputy ?? manager, administrator: trio?.administrator ?? manager,
    selA: selA.id, selB: selB.id,
    reqShared: reqShared.id, reqAOnly: reqAOnly.id, reqManual: reqManual.id,
  };
}

export const sel = (id: string) => prisma.docCasePolicyComponent.findUniqueOrThrow({ where: { id } });
export const assignUrl = (id: string) => `/components/${id}/assign`;
