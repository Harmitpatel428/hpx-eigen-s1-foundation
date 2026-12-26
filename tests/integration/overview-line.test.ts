/**
 * GET /dashboard/line — one mark per client in progress. Must show exactly the clients and overdue
 * follow-ups the caller's own department lists show, never more. Real app, real PostgreSQL.
 */
import 'dotenv/config';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus, Prisma, DocCaseStatus, HandoffState, LeadStage } from '@prisma/client';
import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';
import { businessDay } from '../../src/utils/follow-up.helper';

const prisma = new PrismaClient();
const uid = () => crypto.randomUUID();
/** Stored form of the Indian calendar day `n` days ago. */
const day = (n: number) => new Date(Date.parse(`${businessDay(new Date())}T00:00:00.000Z`) - n * 86_400_000);

let server: http.Server;
let base: string;
const tenants: string[] = [];
type Actor = { id: string; token: string };

const call = async (path: string, token: string, init: RequestInit = {}) => {
  const r = await fetch(`${base}/api/v1${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};
const line = async (a: Actor) => (await call('/dashboard/line', a.token)).body.data;
const marks = (d: any) => d.clients.map((c: any) => [c.name, c.dept, c.stage, c.late]);

async function mkTenant() {
  const id = uid();
  tenants.push(id);
  await prisma.tenant.create({ data: { id, name: `LN-${id.slice(0, 8)}` } });
  return id;
}
async function mkActor(tenantId: string, slugs: string[], isSystem = false): Promise<Actor> {
  const user = await prisma.user.create({ data: { id: uid(), tenantId, email: `ln-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
  const role = await prisma.role.create({ data: { tenantId, name: `LN-${uid().slice(0, 8)}`, isSystem } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } }, select: { id: true } });
  if (perms.length !== new Set(slugs).size) throw new Error('permission not seeded');
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: role.id, permissionId: p.id })) });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  const sid = uid();
  await prisma.session.create({ data: { id: sid, userId: user.id, tenantId, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return { id: user.id, token: jwt.sign({ sessionId: sid, userId: user.id, tenantId }, process.env.JWT_SECRET ?? 'test-jwt-secret', { expiresIn: '1h' }) };
}
const mkLead = (tenantId: string, company: string, d: Partial<Prisma.LeadUncheckedCreateInput> = {}) =>
  prisma.lead.create({ data: { tenantId, firstName: 'L', lastName: 'N', company, ...d } });
const mkCase = (tenantId: string, leadId: string, status: DocCaseStatus, d: Partial<Prisma.DocCaseUncheckedCreateInput> = {}) =>
  prisma.docCase.create({ data: { tenantId, leadId, createdBy: uid(), status, handoffState: HandoffState.ACCEPTED, acceptedAt: day(3), ...d } });

const ALL = ['lead:view', 'lead:edit', 'opportunity:view', 'doc:view', 'doc:case:view-all', 'process:view', 'process:case:view-all'];

let T: string;
let admin: Actor; let sales: Actor; let docs: Actor; let proc: Actor; let procOwn: Actor;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  T = await mkTenant();
  [admin, sales, docs, proc, procOwn] = await Promise.all([
    mkActor(T, ALL, true), mkActor(T, ['lead:view', 'opportunity:view']), mkActor(T, ['doc:view']),
    mkActor(T, ['process:view', 'process:case:view-all']), mkActor(T, ['process:view', 'process:assignable']),
  ]);

  await mkLead(T, 'Qualified', { stage: LeadStage.QUALIFIED, ownerId: sales.id, expectedValue: 250_000.5 });
  await mkLead(T, 'New', { stage: LeadStage.NEW });
  await mkLead(T, 'Late', { stage: LeadStage.FOLLOW_UP, followUpDate: day(10), ownerId: sales.id, expectedValue: 700_000 });
  await mkLead(T, 'Tomorrow', { stage: LeadStage.FOLLOW_UP, followUpDate: day(-1) });
  await mkLead(T, 'Disqualified', { stage: LeadStage.DISQUALIFIED, expectedValue: 9_000_000 });
  await mkLead(T, 'Deleted', { stage: LeadStage.FOLLOW_UP, followUpDate: day(50), deletedAt: new Date() });

  const active = await mkCase(T, (await mkLead(T, 'Collecting', { stage: LeadStage.QUALIFIED, ownerId: docs.id, expectedValue: 5_000_000 })).id, 'ACTIVE');
  await prisma.docActivity.create({ data: { tenantId: T, caseId: active.id, type: 'FOLLOW_UP', state: 'PENDING', subject: 'Collect statement', scheduledAt: day(4) } });
  await mkCase(T, (await mkLead(T, 'Waiting for Process', { stage: LeadStage.QUALIFIED })).id, 'PENDING_PROCESS_REVIEW', { processHandoffState: 'PENDING_REVIEW', transferredAt: day(1) });
  const running = await mkCase(T, (await mkLead(T, 'Running', { stage: LeadStage.QUALIFIED })).id, 'TRANSFERRED_TO_PROCESS', { processHandoffState: 'ACCEPTED', transferredAt: day(2), processAssignedTo: procOwn.id });
  await prisma.processActivity.create({ data: { tenantId: T, caseId: running.id, type: 'FOLLOW_UP', state: 'PENDING', subject: 'Check portal', scheduledAt: new Date(day(2).getTime() + 6 * 3_600_000) } });
  await mkCase(T, (await mkLead(T, 'Finished', { stage: LeadStage.QUALIFIED })).id, 'TRANSFERRED_TO_PROCESS', { processHandoffState: 'COMPLETED', transferredAt: day(9) });
  await mkCase(T, (await mkLead(T, 'Closed', { stage: LeadStage.QUALIFIED })).id, 'CLOSED');
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  for (const tenantId of tenants) {
    await prisma.docCase.deleteMany({ where: { tenantId } });
    await prisma.lead.deleteMany({ where: { tenantId } });
    await prisma.session.deleteMany({ where: { tenantId } });
    await prisma.userRole.deleteMany({ where: { user: { tenantId } } });
    await prisma.role.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
  }
  await prisma.$disconnect();
  await appPrisma.$disconnect();
});

describe('one mark per client, where the client is now', () => {
  it('orders clients along the line and leaves finished ones off it', async () => {
    const d = await line(admin);
    expect(d.departments).toEqual(['Sales', 'Documentation', 'Process']);
    expect(marks(d)).toEqual([
      ['New', 'Sales', 'NEW', 0], ['Tomorrow', 'Sales', 'FOLLOW_UP', 0], ['Late', 'Sales', 'FOLLOW_UP', 10], ['Qualified', 'Sales', 'QUALIFIED', 0],
      ['Collecting', 'Documentation', 'ACTIVE', 4], ['Waiting for Process', 'Documentation', 'PENDING_PROCESS_REVIEW', 0],
      ['Running', 'Process', 'TRANSFERRED_TO_PROCESS', 2],
    ].sort((a, b) => d.clients.findIndex((c: any) => c.name === a[0]) - d.clients.findIndex((c: any) => c.name === b[0])));
    expect(d.clients.map((c: any) => c.stage)).toEqual(['NEW', 'FOLLOW_UP', 'FOLLOW_UP', 'QUALIFIED', 'ACTIVE', 'PENDING_PROCESS_REVIEW', 'TRANSFERRED_TO_PROCESS']);
    expect([d.total, d.late, d.groups]).toEqual([7, 3, []]);
  });

  it('agrees with the figures next to it', async () => {
    const d = await line(admin);
    const count = (dept: string) => d.clients.filter((c: any) => c.dept === dept).length;
    const [m, k, p] = await Promise.all(['/dashboard/metrics', '/documentation/dashboard', '/process/dashboard'].map(async u => (await call(u, admin.token)).body.data));
    expect(count('Sales')).toBe(m.activeDeals);
    expect(count('Documentation')).toBe(k.activeCases + k.readyCases + k.pendingProcessReview + k.returnedToDocumentation);
    expect(count('Process')).toBe(p.processing);
  });

  it('carries the open deals\' value, adding up to the pipeline value, and says how much is with late clients', async () => {
    const d = await line(admin);
    expect(d.clients.filter((c: any) => c.value).map((c: any) => [c.name, c.value]).sort()).toEqual([['Late', 700_000], ['Qualified', 250_000.5]]);
    expect(d.clients.reduce((n: number, c: any) => n + c.value, 0)).toBe((await call('/dashboard/metrics', admin.token)).body.data.pipelineValue);
    expect(d.valueLate).toBe(700_000);
  });

  it('sends no value to someone who may not see sales figures', async () => {
    const d = await line(await mkActor(T, ['lead:view', 'doc:view', 'doc:case:view-all'], true));
    expect(d.clients.some((c: any) => c.name === 'Late')).toBe(true);
    expect([d.valueLate, ...d.clients.map((c: any) => c.value)].every(v => v === 0)).toBe(true);
  });

  it('says what comes next, or that nothing is planned', async () => {
    const by = Object.fromEntries((await line(admin)).clients.map((c: any) => [c.name, c.next]));
    expect(by.Tomorrow.due.slice(0, 10)).toBe(day(-1).toISOString().slice(0, 10));
    expect(by.Collecting.subject).toBe('Collect statement');
    expect(by.New).toBeNull();
  });
});

describe('overdue follow-ups', () => {
  it('are the departments\' own Overdue lists, oldest first', async () => {
    const d = await line(admin);
    expect(d.overdue.total).toBe(3);
    expect(d.overdue.items.map((i: any) => [d.clients.find((c: any) => c.id === i.clientId).name, i.dept, i.daysLate])).toEqual([['Late', 'Sales', 10], ['Collecting', 'Documentation', 4], ['Running', 'Process', 2]]);
    const lists = await Promise.all(['/lead-activities', '/documentation/activities', '/process/activities'].map(async u => (await call(`${u}?filter=OVERDUE`, admin.token)).body));
    expect(d.overdue.total).toBe(lists[0].total + lists[1].total + lists[2].data.total);
  });

  it('a Sales follow-up asks for a next date, because completing it alone leaves the client overdue', async () => {
    const t = await mkTenant();
    const a = await mkActor(t, ALL, true);
    const l = await mkLead(t, 'Acme', { stage: LeadStage.FOLLOW_UP, followUpDate: day(6) });
    const task = await prisma.leadActivity.create({ data: { tenantId: t, leadId: l.id, type: 'FOLLOW_UP_SCHEDULED', state: 'PENDING', subject: 'Follow-up', scheduledAt: day(6) } });
    const item = (await line(a)).overdue.items[0];
    expect([item.id, item.needsDate]).toEqual([task.id, true]);
    await call(`/lead-activities/${task.id}/complete`, a.token, { method: 'PATCH', body: JSON.stringify({ nextFollowUp: day(-7).toISOString() }) });
    const after = await line(a);
    expect([after.overdue.total, after.late, after.clients[0].late]).toEqual([0, 0, 0]);
    expect(after.nextUp.name).toBe('Acme'); // nothing overdue: the next planned client leads the page
  });

  it('a follow-up with no open task has no activity id to complete', async () => {
    const late = (await line(admin)).overdue.items.find((i: any) => i.dept === 'Sales');
    expect([late.id, late.needsDate]).toEqual([null, true]);
  });

  it('keeps an overdue client on the line even after it left the pipeline', async () => {
    const t = await mkTenant();
    const a = await mkActor(t, ALL, true);
    const l = await mkLead(t, 'Lost but owed a call', { stage: LeadStage.DISQUALIFIED });
    await prisma.leadActivity.create({ data: { tenantId: t, leadId: l.id, type: 'MEETING_SCHEDULED', state: 'PENDING', subject: 'Meet', scheduledAt: day(5) } });
    const d = await line(a);
    expect(marks(d)).toEqual([['Lost but owed a call', 'Sales', 'DISQUALIFIED', 5]]);
    expect(d.overdue.items[0].needsDate).toBe(false);
  });
});

describe('each role sees only its own clients', () => {
  const names = async (a: Actor) => (await line(a)).clients.map((c: any) => `${c.dept}:${c.name}`).sort();

  it('Sales Executive: own leads only', async () => {
    expect(await names(sales)).toEqual(['Sales:Late', 'Sales:Qualified']);
    expect((await line(sales)).departments).toEqual(['Sales']);
  });
  it('Documentation Executive: own cases only', async () => { expect(await names(docs)).toEqual(['Documentation:Collecting']); });
  it('Process Manager: the Process queue, incoming included, and no Sales client', async () => { expect(await names(proc)).toEqual(['Process:Running', 'Process:Waiting for Process']); });
  it('Process Executive: assigned cases only', async () => { expect(await names(procOwn)).toEqual(['Process:Running']); });
  it('nobody else: 403, and no other organisation', async () => {
    const t = await mkTenant();
    expect((await call('/dashboard/line', (await mkActor(t, ['invoice:view'])).token)).status).toBe(403);
    const d = await line(await mkActor(t, ALL, true));
    expect([d.total, d.clients, d.overdue]).toEqual([0, [], { total: 0, items: [] }]);
  });
});

describe('follow-ups in the account menu', () => {
  const due = async (a: Actor) => (await call('/dashboard/follow-ups', a.token)).body?.data;

  it('are the totals of the departments\' own Overdue and Today lists', async () => {
    const t = await mkTenant(), a = await mkActor(t, ALL, true);
    for (const n of [9, 1, 0, -1]) await mkLead(t, `Due ${n}`, { stage: LeadStage.FOLLOW_UP, followUpDate: day(n) });
    const file = await mkCase(t, (await mkLead(t, 'File', { stage: LeadStage.QUALIFIED })).id, 'ACTIVE');
    await prisma.docActivity.createMany({ data: [3, 0, 0].map(n => ({ tenantId: t, caseId: file.id, type: 'FOLLOW_UP' as const, state: 'PENDING' as const, subject: 'Collect', scheduledAt: new Date(new Date().setUTCHours(0, 0, 0, 0) - n * 86_400_000) })) }); // this list goes by the UTC day
    expect(await due(a)).toEqual([{ department: 'Sales', late: 2, today: 1 }, { department: 'Documentation', late: 1, today: 2 }, { department: 'Process', late: 0, today: 0 }]);
    for (const [i, u] of ['/lead-activities', '/documentation/activities', '/process/activities'].entries()) {
      for (const [filter, key] of [['OVERDUE', 'late'], ['DUE_TODAY', 'today']]) {
        const { body } = await call(`${u}?filter=${filter}`, admin.token);
        expect([u, filter, (await due(admin))[i][key!]]).toEqual([u, filter, body.total ?? body.data.total]);
      }
    }
  });

  it('count only what the person may see, in the departments they may see', async () => {
    expect(await due(sales)).toEqual([{ department: 'Sales', late: 1, today: 0 }]);
    expect(await due(docs)).toEqual([{ department: 'Documentation', late: 1, today: 0 }]);
    expect(await due(await mkActor(T, ['lead:view']))).toEqual([{ department: 'Sales', late: 0, today: 0 }]);
    expect((await call('/dashboard/follow-ups', (await mkActor(T, ['invoice:view'])).token)).status).toBe(403);
    expect((await call('/dashboard/follow-ups', 'nobody')).status).toBe(401);
  });
});

describe('above 150 clients', () => {
  it('sends the overdue marks and counts the rest by stage, losing no client and no weight', async () => {
    const t = await mkTenant();
    const a = await mkActor(t, ALL, true);
    await prisma.lead.createMany({ data: Array.from({ length: 200 }, (_, i) => ({ tenantId: t, firstName: 'N', lastName: String(i), stage: i < 170 ? LeadStage.FOLLOW_UP : LeadStage.NEW, followUpDate: i < 170 ? day(i + 1) : null, expectedValue: 1000 })) });
    const d = await line(a);
    expect([d.total, d.late, d.overdue.total, d.clients.length]).toEqual([200, 170, 170, 150]);
    expect(Math.min(...d.clients.map((c: any) => c.late))).toBe(21); // the 150 longest waits
    expect(d.groups.map((g: any) => [g.stage, g.at, g.count, g.late])).toEqual([['NEW', 0, 30, 0], ['FOLLOW_UP', 150, 20, 20]]);
    const weight = Array.from({ length: 20 }, (_, i) => Math.log(2 + i)).reduce((x, y) => x + y, 0);
    expect(d.groups[1].weight).toBeCloseTo(weight, 1);
    expect([d.groups.map((g: any) => g.value), d.valueLate]).toEqual([[30_000, 20_000], 170_000]);
  });

  it('with nothing overdue names only the client planned first, in the department holding it', async () => {
    const t = await mkTenant();
    const a = await mkActor(t, ALL, true);
    await prisma.lead.createMany({ data: Array.from({ length: 160 }, (_, i) => ({ tenantId: t, firstName: 'N', lastName: String(i), stage: LeadStage.NEW })) });
    expect((await line(a)).nextUp).toBeNull(); // nobody has a next step
    await mkLead(t, 'In nine days', { stage: LeadStage.FOLLOW_UP, followUpDate: day(-9) });
    const called = await mkLead(t, 'In four days', { stage: LeadStage.FOLLOW_UP, followUpDate: day(-8) });
    await prisma.leadActivity.create({ data: { tenantId: t, leadId: called.id, type: 'MEETING_SCHEDULED', state: 'PENDING', subject: 'Meet', scheduledAt: day(-4) } });
    // Handed over, not accepted: the client is still with Sales, so what Documentation plans for it does not lead the page.
    const incoming = await mkCase(t, (await mkLead(t, 'Still in Sales', { stage: LeadStage.QUALIFIED })).id, 'INCOMING', { handoffState: HandoffState.HANDED_OFF, acceptedAt: null });
    await prisma.docActivity.create({ data: { tenantId: t, caseId: incoming.id, type: 'FOLLOW_UP', state: 'PENDING', subject: 'Too early', scheduledAt: day(-1) } });
    const sales = await line(a);
    expect([sales.total, sales.clients, sales.groups.reduce((n: number, g: any) => n + g.count, 0)]).toEqual([163, [], 163]);
    expect([sales.nextUp.name, sales.nextUp.dept, sales.nextUp.next.subject]).toEqual(['In four days', 'Sales', 'Meet']);
    const active = await mkCase(t, (await mkLead(t, 'In two days', { stage: LeadStage.QUALIFIED })).id, 'ACTIVE');
    await prisma.docActivity.create({ data: { tenantId: t, caseId: active.id, type: 'FOLLOW_UP', state: 'PENDING', subject: 'Collect statement', scheduledAt: day(-2) } });
    const docs = (await line(a)).nextUp;
    expect([docs.name, docs.dept, docs.caseId, docs.next.subject]).toEqual(['In two days', 'Documentation', active.id, 'Collect statement']);
  });

  it('says what every mark waits for, also behind a client with hundreds of older tasks', async () => {
    const t = await mkTenant();
    const a = await mkActor(t, ALL, true);
    const busy = await mkLead(t, 'Busy', { stage: LeadStage.NEW });
    await prisma.leadActivity.createMany({ data: Array.from({ length: 320 }, () => ({ tenantId: t, leadId: busy.id, type: 'MEETING_SCHEDULED' as const, state: 'PENDING' as const, subject: 'Old', scheduledAt: day(40) })) });
    await prisma.lead.createMany({ data: Array.from({ length: 160 }, (_, i) => ({ tenantId: t, firstName: 'N', lastName: String(i), stage: LeadStage.FOLLOW_UP, followUpDate: day(1 + (i % 9)) })) });
    const d = await line(a);
    expect([d.clients.length, d.overdue.total, d.overdue.items.length]).toEqual([150, 480, 150]);
    expect(d.clients.every((c: any) => c.next && c.late > 0)).toBe(true);
    expect(d.clients.find((c: any) => c.name === 'Busy').next.subject).toBe('Old');
  });
});
