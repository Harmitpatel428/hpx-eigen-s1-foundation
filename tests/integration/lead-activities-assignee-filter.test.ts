/**
 * GET /api/v1/lead-activities — Role/Assignee filter parity with Leads (HTTP integration).
 * Real Express routers + auth/permission middleware + PostgreSQL, no mocks.
 * Covers the Sales Activities-tab bug fix: ownerId/roleId must narrow Activities the same
 * way they narrow the Leads list (buildAssigneeConjuncts), targeting lead.ownerId — never
 * actorUserId (that's MINE's job) — and composing with (never widening) the caller's ABAC
 * scope or leaking across tenants.
 */

import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, UserStatus, ScopeType } from '@prisma/client';
import * as crypto from 'crypto';
import * as http from 'http';
import * as bcryptjs from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import express, { Request, Response, NextFunction } from 'express';

import { createLeadsRouter } from '../../src/routes/leads.router';
import { createGlobalLeadActivitiesRouter } from '../../src/routes/global-lead-activities.router';
import { AppException } from '../../src/types/exceptions';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET ?? 'test-jwt-secret';

let server: http.Server;
let baseUrl: string;
const trackedTenants: string[] = [];

function uid() { return crypto.randomUUID(); }

const ipSeq = { n: crypto.randomBytes(2).readUInt16BE(0) };
function testIp(): string {
  const n = ipSeq.n++ % 65536;
  return `10.${(n >> 8) & 0xff}.${n & 0xff}.1`;
}

async function get(path: string, token: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    headers: { 'X-Forwarded-For': testIp(), Authorization: `Bearer ${token}` },
  });
  let body: any;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

async function makeSession(userId: string, tenantId: string): Promise<string> {
  const sessionId = uid();
  await prisma.session.create({
    data: {
      id: sessionId, userId, tenantId, status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 3_600_000),
      ipAddress: '127.0.0.1',
      refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex'),
    },
  });
  return jwt.sign({ sessionId, userId, tenantId }, JWT_SECRET, { expiresIn: '1h' });
}

async function permId(slug: string): Promise<string> {
  const p = await prisma.permission.findFirst({ where: { slug } });
  if (!p) throw new Error(`Permission '${slug}' not seeded.`);
  return p.id;
}

beforeAll(async () => {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1/leads', createLeadsRouter(prisma));
  app.use('/api/v1/lead-activities', createGlobalLeadActivitiesRouter(prisma));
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
    await prisma.session.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.leadActivity.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } }).catch(() => {});
    await prisma.role.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => {});
  }
  await prisma.$disconnect();
}, 60_000);

const pw = bcryptjs.hashSync('Password1!', 4);

async function mkUser(tenantId: string) {
  return prisma.user.create({
    data: { id: uid(), tenantId, email: `u-${uid()}@test.invalid`, password: pw, status: UserStatus.ACTIVE },
  });
}

async function mkCaller(tenantId: string, scopeType: ScopeType, isSystem = false) {
  const role = await prisma.role.create({ data: { tenantId, name: `Role-${uid().slice(0, 8)}`, isSystem } });
  await prisma.rolePermission.create({ data: { roleId: role.id, permissionId: await permId('lead:view') } });
  const user = await mkUser(tenantId);
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType } });
  return { user, token: await makeSession(user.id, tenantId) };
}

// Organization Admin (system role, ORGANIZATION scope: the only tenant-wide lead view) + two lead owners (A, B) + a role that owns A,
// each with one activity — the fixture the assignee-filter assertions share.
async function seed() {
  const tenantId = uid();
  trackedTenants.push(tenantId);
  await prisma.tenant.create({ data: { id: tenantId, name: `act-assignee-${tenantId.slice(0, 8)}` } });

  const admin = await mkCaller(tenantId, ScopeType.ORGANIZATION, true);
  const ownerA = await mkUser(tenantId);
  const ownerB = await mkUser(tenantId);

  const roleA = await prisma.role.create({ data: { tenantId, name: `Sales-${uid().slice(0, 8)}` } });
  await prisma.userRole.create({ data: { userId: ownerA.id, roleId: roleA.id, scopeType: ScopeType.OWN } });

  const leadA = await prisma.lead.create({ data: { tenantId, firstName: 'A', lastName: 'Lead', ownerId: ownerA.id } });
  const leadB = await prisma.lead.create({ data: { tenantId, firstName: 'B', lastName: 'Lead', ownerId: ownerB.id } });
  const leadUnassigned = await prisma.lead.create({ data: { tenantId, firstName: 'U', lastName: 'Lead', ownerId: null } });

  const future = new Date(Date.now() + 86_400_000);
  const actA = await prisma.leadActivity.create({
    data: { tenantId, leadId: leadA.id, actorUserId: admin.user.id, type: 'OTHER', subject: 'A-activity', state: 'PENDING', scheduledAt: future },
  });
  const actB = await prisma.leadActivity.create({
    data: { tenantId, leadId: leadB.id, actorUserId: admin.user.id, type: 'OTHER', subject: 'B-activity', state: 'PENDING', scheduledAt: future },
  });
  const actU = await prisma.leadActivity.create({
    data: { tenantId, leadId: leadUnassigned.id, actorUserId: admin.user.id, type: 'OTHER', subject: 'U-activity', state: 'PENDING', scheduledAt: future },
  });

  return { tenantId, admin, ownerA, ownerB, roleA, leadA, leadB, leadUnassigned, actA, actB, actU };
}

describe('GET /lead-activities — Role/Assignee filter (ownerId/roleId)', () => {
  it('ownerId narrows to activities on that owner\'s leads (and composes across two different owners)', async () => {
    const s = await seed();
    const onlyA = await get(`/lead-activities?filter=ALL&ownerId=${s.ownerA.id}`, s.admin.token);
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.data.map((a: any) => a.id)).toEqual([s.actA.id]);

    const onlyB = await get(`/lead-activities?filter=ALL&ownerId=${s.ownerB.id}`, s.admin.token);
    expect(onlyB.body.data.map((a: any) => a.id)).toEqual([s.actB.id]);
  });

  it('roleId expands to the role\'s member userIds, same as Leads', async () => {
    const s = await seed();
    const res = await get(`/lead-activities?filter=ALL&roleId=${s.roleA.id}`, s.admin.token);
    expect(res.status).toBe(200);
    expect(res.body.data.map((a: any) => a.id)).toEqual([s.actA.id]);
  });

  it('ownerId=UNASSIGNED matches activities on ownerless leads, exactly like Leads', async () => {
    const s = await seed();
    const res = await get('/lead-activities?filter=ALL&ownerId=UNASSIGNED', s.admin.token);
    expect(res.body.data.map((a: any) => a.id)).toEqual([s.actU.id]);
  });

  it('no assignee filter: Organization Admin still sees every activity (unchanged default)', async () => {
    const s = await seed();
    const res = await get('/lead-activities?filter=ALL', s.admin.token);
    const ids = res.body.data.map((a: any) => a.id);
    expect(ids).toEqual(expect.arrayContaining([s.actA.id, s.actB.id, s.actU.id]));
    expect(ids).toHaveLength(3);
  });

  it('a roleId from another tenant matches nothing here — never leaks foreign-tenant data', async () => {
    const s = await seed();
    const other = await seed();
    const res = await get(`/lead-activities?filter=ALL&roleId=${other.roleA.id}`, s.admin.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });

  it('an ownerId belonging to another tenant matches nothing here — never leaks foreign-tenant data', async () => {
    const s = await seed();
    const other = await seed();
    const res = await get(`/lead-activities?filter=ALL&ownerId=${other.ownerA.id}`, s.admin.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });

  it('composes with MINE (actorUserId) via AND, not OR — MINE semantics stay actor-based', async () => {
    const s = await seed();
    // admin is the actor on every seeded activity, and also owns none of the leads.
    // MINE already narrows to actorUserId = caller; adding ownerId=ownerA must further
    // narrow to just that lead's activity, not fall back to an OR of the two.
    const res = await get(`/lead-activities?filter=MINE&ownerId=${s.ownerA.id}`, s.admin.token);
    expect(res.body.data.map((a: any) => a.id)).toEqual([s.actA.id]);
  });

  it('search + ownerId compose (both AND onto the lead relation)', async () => {
    const s = await seed();
    const hit = await get(`/lead-activities?filter=ALL&ownerId=${s.ownerA.id}&search=A`, s.admin.token);
    expect(hit.body.data.map((a: any) => a.id)).toEqual([s.actA.id]);
    const miss = await get(`/lead-activities?filter=ALL&ownerId=${s.ownerA.id}&search=NoSuchLead`, s.admin.token);
    expect(miss.body.data).toHaveLength(0);
  });

  it('regression: GET /leads ownerId/roleId filtering is unchanged after the shared-helper extraction', async () => {
    const s = await seed();
    const byOwner = await get(`/leads?ownerId=${s.ownerA.id}`, s.admin.token);
    expect(byOwner.body.data.map((l: any) => l.id)).toEqual([s.leadA.id]);
    const byRole = await get(`/leads?roleId=${s.roleA.id}`, s.admin.token);
    expect(byRole.body.data.map((l: any) => l.id)).toEqual([s.leadA.id]);
    const unassigned = await get('/leads?ownerId=UNASSIGNED', s.admin.token);
    expect(unassigned.body.data.map((l: any) => l.id)).toEqual([s.leadUnassigned.id]);
  });
});
