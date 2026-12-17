/**
 * Shared harness for the Sales follow-up suites (lead-follow-up-writer / lead-follow-up-buckets).
 * Real leads + lead-activities routers, auth/permission middleware and PostgreSQL — no mocks.
 * Same pattern as lead-activities-assignee-filter.test.ts.
 */
import 'dotenv/config';
import { PrismaClient, UserStatus, ScopeType, LeadStage, LeadActivityType, LeadActivityState } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';

import { createLeadsRouter } from '../../src/routes/leads.router';
import { createGlobalLeadActivitiesRouter } from '../../src/routes/global-lead-activities.router';
import { AppException } from '../../src/types/exceptions';

export const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';
export const uid = () => crypto.randomUUID();

export const FU_TYPES = [
  LeadActivityType.FOLLOW_UP_SCHEDULED,
  LeadActivityType.CALLBACK_SCHEDULED,
  LeadActivityType.CALL_NOT_RECEIVED_EVENT,
];

let server: http.Server;
let baseUrl: string;
const tenants: string[] = [];
const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
const testIp = () => { const n = ipSeq.n++ % 65536; return `10.${(n >> 8) & 0xff}.${n & 0xff}.7`; };

export async function startApp() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1/leads', createLeadsRouter(prisma));
  app.use('/api/v1/lead-activities', createGlobalLeadActivitiesRouter(prisma));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppException) { res.status(err.httpStatus).json({ code: err.code, message: err.message }); return; }
    // Surface unexpected errors so a 500 cell shows why.
    res.status(500).json({ code: 'INTERNAL_ERROR', message: String((err as Error)?.message ?? err) });
  });
  server = http.createServer(app);
  await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

export async function stopApp() {
  await new Promise<void>(res => server.close(() => res()));
  for (const tenantId of tenants) {
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadActivity.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadNote.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadPhone.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.contact.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
    await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  }
  await prisma.$disconnect();
}

export async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

const pw = bcryptjs.hashSync('Password1!', 4);
export type Caller = { id: string; token: string };

async function mkCaller(tenantId: string, scopeType: ScopeType): Promise<Caller> {
  // The tenant-wide caller is Organization Admin (the system role): only it keeps the scope model for leads.
  const role = await prisma.role.create({ data: { tenantId, name: `FU-${uid().slice(0, 8)}`, isSystem: scopeType === ScopeType.ORGANIZATION } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: ['lead:view', 'lead:create', 'lead:edit'] } } });
  if (perms.length !== 3) throw new Error('lead permissions not seeded');
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: role.id, permissionId: p.id })) });
  const user = await prisma.user.create({
    data: { id: uid(), tenantId, email: `fu-${uid()}@test.invalid`, password: pw, status: UserStatus.ACTIVE, firstName: 'FU' },
  });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType } });
  const sessionId = uid();
  await prisma.session.create({
    data: {
      id: sessionId, userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000),
      ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    },
  });
  return { id: user.id, token: jwt.sign({ sessionId, userId: user.id, tenantId }, JWT_SECRET, { expiresIn: '1h' }) };
}

/** A fresh tenant with an ORGANIZATION-scope caller and an OWN-scope caller. */
export async function mkTenant() {
  const tenantId = uid();
  tenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `fu-${tenantId.slice(0, 8)}` } });
  return { tenantId, org: await mkCaller(tenantId, ScopeType.ORGANIZATION), own: await mkCaller(tenantId, ScopeType.OWN) };
}

/** Seeds a lead directly (bypasses the app — used for legacy / pre-existing states). */
export async function seedLead(tenantId: string, o: { stage?: LeadStage; followUpDate?: Date | null; ownerId?: string | null; email?: string; firstName?: string } = {}) {
  return prisma.lead.create({
    data: {
      tenantId, firstName: o.firstName ?? 'Fu', lastName: `Lead-${uid().slice(0, 6)}`, email: o.email ?? null,
      stage: o.stage ?? LeadStage.FOLLOW_UP, followUpDate: o.followUpDate === undefined ? null : o.followUpDate,
      ownerId: o.ownerId ?? null,
    },
  });
}

/** Seeds one activity directly. Defaults: an open follow-up task. */
export async function seedTask(tenantId: string, leadId: string, scheduledAt: Date | null, o: { type?: LeadActivityType; state?: LeadActivityState; actorUserId?: string } = {}) {
  return prisma.leadActivity.create({
    data: {
      tenantId, leadId, actorUserId: o.actorUserId ?? null,
      type: o.type ?? LeadActivityType.FOLLOW_UP_SCHEDULED,
      state: o.state ?? LeadActivityState.PENDING,
      subject: 'Follow-up', scheduledAt,
      completedAt: o.state === LeadActivityState.COMPLETED ? new Date() : null,
    },
  });
}

export const openFollowUps = (leadId: string) =>
  prisma.leadActivity.findMany({ where: { leadId, state: 'PENDING', type: { in: FU_TYPES }, deletedAt: null } });

export const leadRow = (id: string) => prisma.lead.findUniqueOrThrow({ where: { id } });

/** Independent IST oracle (+05:30 arithmetic, no Intl, no machine TZ): 'YYYY-MM-DD'. */
export const istDay = (d: Date | string) => new Date(new Date(d).getTime() + 330 * 60_000).toISOString().slice(0, 10);
/** Instant of IST midnight that starts `day` ('YYYY-MM-DD'). */
export const istMidnight = (day: string) => new Date(new Date(`${day}T00:00:00.000Z`).getTime() - 330 * 60_000);
export const addDays = (day: string, n: number) => new Date(new Date(`${day}T00:00:00.000Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** Canonical stored instant for an IST calendar day. */
export const canonical = (day: string) => new Date(`${day}T00:00:00.000Z`);
