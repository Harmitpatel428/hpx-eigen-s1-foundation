/**
 * Overview figures: every number is a count/sum over leads, defined once in src/utils/deal.helper.ts,
 * and every card's number equals the total of the list it opens. Real app, real PostgreSQL.
 */
import 'dotenv/config';
import * as crypto from 'crypto';
import * as http from 'http';
import * as jwt from 'jsonwebtoken';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient, ScopeType, UserStatus, Prisma, LeadStage, HandoffState } from '@prisma/client';
import app from '../../src/app';
import { prisma as appPrisma } from '../../src/db';
import { PRESET_ROLES } from '../../src/domain/preset-roles';

const prisma = new PrismaClient();
const uid = () => crypto.randomUUID();
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

let server: http.Server;
let base: string;
const tenants: string[] = [];
type Actor = { id: string; token: string };

const get = async (path: string, token: string) => {
  const r = await fetch(`${base}/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};

async function mkTenant() {
  const id = uid();
  tenants.push(id);
  await prisma.tenant.create({ data: { id, name: `OV-${id.slice(0, 8)}` } });
  // What signup creates: one department whose name says nothing about the role.
  const dept = await prisma.department.create({ data: { tenantId: id, name: 'Administration' } });
  return { id, deptId: dept.id };
}

async function mkActor(t: { id: string; deptId: string }, slugs: string[], isSystem = false): Promise<Actor> {
  const user = await prisma.user.create({ data: { id: uid(), tenantId: t.id, departmentId: t.deptId, email: `ov-${uid()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
  const role = await prisma.role.create({ data: { tenantId: t.id, name: `OV-${uid().slice(0, 8)}`, isSystem } });
  const perms = await prisma.permission.findMany({ where: { slug: { in: slugs } }, select: { id: true } });
  if (perms.length !== new Set(slugs).size) throw new Error('permission not seeded');
  await prisma.rolePermission.createMany({ data: perms.map(p => ({ roleId: role.id, permissionId: p.id })) });
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: ScopeType.ORGANIZATION } });
  const sid = uid();
  await prisma.session.create({ data: { id: sid, userId: user.id, tenantId: t.id, status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), ipAddress: '127.0.0.1', refreshTokenHash: crypto.createHash('sha256').update(uid()).digest('hex') } });
  return { id: user.id, token: jwt.sign({ sessionId: sid, userId: user.id, tenantId: t.id }, process.env.JWT_SECRET ?? 'test-jwt-secret', { expiresIn: '1h' }) };
}

const mkLead = (tenantId: string, d: Partial<Prisma.LeadUncheckedCreateInput> = {}) =>
  prisma.lead.create({ data: { tenantId, firstName: 'O', lastName: 'V', ...d } });
const mkHandoff = (tenantId: string, leadId: string, handoffState: HandoffState, acceptedAt: Date | null) =>
  prisma.docCase.create({ data: { tenantId, leadId, createdBy: uid(), handoffState, acceptedAt } });
const movedOn = (tenantId: string, leadId: string, to: LeadStage, at: Date) =>
  prisma.leadActivity.create({ data: { tenantId, leadId, type: 'STAGE_CHANGE', subject: 'Stage changed', metadata: { from: 'NEW', to }, createdAt: at } });
const disqualifiedOn = (tenantId: string, leadId: string, at: Date) => movedOn(tenantId, leadId, LeadStage.DISQUALIFIED, at);

const ADMIN = ['lead:view', 'opportunity:view', 'doc:view', 'doc:case:view-all', 'process:view', 'process:case:view-all'];
const SALES = ['lead:view', 'opportunity:view'];

let T: { id: string; deptId: string };
let admin: Actor; let exec: Actor;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  T = await mkTenant();
  admin = await mkActor(T, ADMIN, true);
  exec = await mkActor(T, SALES);

  // Open: 1000 (exec's) + 2500.50 + one without a value.
  await mkLead(T.id, { expectedValue: 1000, ownerId: exec.id });
  await mkLead(T.id, { expectedValue: 2500.5, stage: LeadStage.QUALIFIED });
  await mkLead(T.id, { stage: LeadStage.FOLLOW_UP });
  // Returned to Sales after acceptance: open again, not won.
  const returned = await mkLead(T.id, { expectedValue: 400, createdAt: ago(20) });
  await mkHandoff(T.id, returned.id, 'RETURNED', ago(5));
  // Won in the window: 10 days (exec's) and 20 days. Won 180 days ago: outside it, and no longer open.
  const w1 = await mkLead(T.id, { expectedValue: 9000, stage: LeadStage.QUALIFIED, ownerId: exec.id, createdAt: ago(15) });
  await mkHandoff(T.id, w1.id, 'ACCEPTED', ago(5));
  const w2 = await mkLead(T.id, { expectedValue: 9000, stage: LeadStage.QUALIFIED, createdAt: ago(200) });
  await mkHandoff(T.id, w2.id, 'ACCEPTED', ago(180));
  const w3 = await mkLead(T.id, { stage: LeadStage.QUALIFIED, createdAt: ago(30) });
  await mkHandoff(T.id, w3.id, 'ACCEPTED', ago(10));
  // Lost: old lead disqualified recently; imported as Disqualified recently (no activity).
  const l1 = await mkLead(T.id, { stage: LeadStage.DISQUALIFIED, createdAt: ago(300), expectedValue: 7 });
  await disqualifiedOn(T.id, l1.id, ago(3));
  await mkLead(T.id, { stage: LeadStage.DISQUALIFIED, createdAt: ago(2) });
  // Lost outside the window: disqualified long ago; imported long ago without an activity.
  const l3 = await mkLead(T.id, { stage: LeadStage.DISQUALIFIED, createdAt: ago(300) });
  await disqualifiedOn(T.id, l3.id, ago(120));
  await mkLead(T.id, { stage: LeadStage.DISQUALIFIED, createdAt: ago(300) });
  // Never counted: deleted.
  await mkLead(T.id, { expectedValue: 50_000, deletedAt: new Date() });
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

describe('GET /dashboard/metrics', () => {
  it('computes each figure from the organisation\'s leads', async () => {
    const r = await get('/dashboard/metrics', admin.token);
    expect(r.status).toBe(200);
    const { pipelineByStage, ...d } = r.body.data;
    expect(d).toEqual({
      pipelineValue: 3900.5, activeDeals: 4, dealsWithoutValue: 1,
      wonCount: 2, wonValue: 9000, wonWithoutValue: 1, lostCount: 2, winRate: 50, avgVelocityDays: 15, currency: 'INR',
    });
    expect(Object.fromEntries(pipelineByStage.map((s: any) => [s.stage, [s.count, s.value]])))
      .toEqual({ NEW: [2, 1400], QUALIFIED: [1, 2500.5], FOLLOW_UP: [1, 0] });
  });

  it('gives a Sales Executive only their own leads', async () => {
    const d = (await get('/dashboard/metrics', exec.token)).body.data;
    expect([d.activeDeals, d.pipelineValue, d.dealsWithoutValue, d.wonCount, d.wonValue, d.wonWithoutValue, d.lostCount, d.winRate, d.avgVelocityDays])
      .toEqual([1, 1000, 0, 1, 9000, 0, 0, 100, 10]);
  });

  it('says "unknown" (null), not 0, when nothing has closed', async () => {
    const t = await mkTenant();
    const d = (await get('/dashboard/metrics', (await mkActor(t, SALES, true)).token)).body.data;
    expect(d).toEqual({
      pipelineValue: 0, activeDeals: 0, dealsWithoutValue: 0, wonCount: 0, wonValue: 0, wonWithoutValue: 0, lostCount: 0,
      winRate: null, avgVelocityDays: null, currency: 'INR', pipelineByStage: [],
    });
  });

  it('reports 0%, not unknown, when every closed deal was lost', async () => {
    const t = await mkTenant();
    await mkLead(t.id, { stage: LeadStage.DISQUALIFIED });
    const d = (await get('/dashboard/metrics', (await mkActor(t, SALES, true)).token)).body.data;
    expect([d.winRate, d.avgVelocityDays]).toEqual([0, null]);
  });

  it('never mixes two organisations', async () => {
    const t = await mkTenant();
    const other = await mkActor(t, ADMIN, true);
    await mkLead(t.id, { expectedValue: 77 });
    await mkHandoff(t.id, (await mkLead(t.id, { expectedValue: 55 })).id, 'ACCEPTED', ago(1));
    const d = (await get('/dashboard/metrics', other.token)).body.data;
    expect([d.pipelineValue, d.activeDeals, d.wonValue]).toEqual([77, 1, 55]);
    const mine = (await get('/dashboard/metrics', admin.token)).body.data;
    expect([mine.pipelineValue, mine.wonValue]).toEqual([3900.5, 9000]);
  });

  it('counts days in stage from the last move into it, or from creation when the lead never moved', async () => {
    const t = await mkTenant();
    const boss = await mkActor(t, SALES, true);
    const own = await mkActor(t, SALES);
    const moved = await mkLead(t.id, { stage: LeadStage.FOLLOW_UP, createdAt: ago(30) });
    await movedOn(t.id, moved.id, LeadStage.QUALIFIED, ago(20));
    await movedOn(t.id, moved.id, LeadStage.FOLLOW_UP, ago(4));
    await mkLead(t.id, { stage: LeadStage.FOLLOW_UP, createdAt: ago(10), ownerId: own.id });
    // Won: no longer waiting in a stage.
    await mkHandoff(t.id, (await mkLead(t.id, { stage: LeadStage.FOLLOW_UP, createdAt: ago(80) })).id, 'ACCEPTED', ago(1));

    const days = async (a: Actor) => (await get('/dashboard/metrics', a.token)).body.data.pipelineByStage.map((s: any) => [s.stage, s.count, s.avgDaysInStage]);
    expect(await days(boss)).toEqual([['FOLLOW_UP', 2, 7]]);
    expect(await days(own)).toEqual([['FOLLOW_UP', 1, 10]]);
  });
});

describe('a case that Documentation opened itself', () => {
  it('is won from the day it was opened, until it goes back to Sales', async () => {
    const t = await mkTenant();
    const boss = await mkActor(t, SALES, true);
    const opened = async (created: number, day: number, d: Partial<Prisma.LeadUncheckedCreateInput> = {}, c: Partial<Prisma.DocCaseUncheckedCreateInput> = {}) =>
      prisma.docCase.create({ data: { tenantId: t.id, leadId: (await mkLead(t.id, { createdAt: ago(created), ...d })).id, createdBy: uid(), createdAt: ago(day), ...c } });
    await mkLead(t.id, { expectedValue: 50 });
    await opened(12, 2, { expectedValue: 700 });
    await opened(24, 4, { stage: LeadStage.DISQUALIFIED }); // won, so not lost: the same as after an accepted handoff
    await opened(200, 120); // won before the window
    await opened(30, 20, { expectedValue: 5 }, { status: 'RETURNED', handoffState: 'RETURNED', returnedAt: ago(1) });

    const d = (await get('/dashboard/metrics', boss.token)).body.data;
    expect([d.activeDeals, d.pipelineValue, d.wonCount, d.wonValue, d.lostCount, d.avgVelocityDays]).toEqual([2, 55, 2, 700, 0, 15]);
    for (const [deal, n] of [['open', 2], ['won', 2], ['lost', 0], ['closed', 2]]) {
      expect([deal, (await get(`/leads?deal=${deal}`, boss.token)).body.total]).toEqual([deal, n]);
    }
  });
});

describe('a card and the list it opens agree', () => {
  it.each(['admin', 'exec'])('%s: every deal filter totals to its card, in the list and the stage counts', async (who) => {
    const { token } = who === 'admin' ? admin : exec;
    const d = (await get('/dashboard/metrics', token)).body.data;
    const total = async (deal: string) => {
      const list = (await get(`/leads?deal=${deal}`, token)).body.total;
      const counts = (await get(`/leads/stage-counts?deal=${deal}`, token)).body.data as Record<string, number>;
      expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(list);
      return list;
    };
    expect(await total('open')).toBe(d.activeDeals);
    expect(await total('no_value')).toBe(d.dealsWithoutValue);
    expect(await total('won')).toBe(d.wonCount);
    expect(await total('lost')).toBe(d.lostCount);
    expect(await total('closed')).toBe(d.wonCount + d.lostCount);
  });

  it('refuses an unknown deal filter', async () => {
    expect((await get('/leads?deal=nope', admin.token)).status).toBe(400);
    expect((await get('/leads/stage-counts?deal=nope', admin.token)).status).toBe(400);
  });
});

describe('metrics take the Leads filters', () => {
  it('every filter narrows each figure to exactly what the filtered list shows, and never beyond the caller\'s own leads', async () => {
    const t = await mkTenant();
    const boss = await mkActor(t, SALES, true);
    const a = await mkActor(t, SALES);
    const b = await mkActor(t, SALES);
    const roleA = (await prisma.userRole.findFirstOrThrow({ where: { userId: a.id } })).roleId;
    await mkLead(t.id, { expectedValue: 100, source: 'REFERRAL', priority: 'HIGH', ownerId: a.id });
    await mkLead(t.id, { expectedValue: 200, source: 'REFERRAL', priority: 'LOW', ownerId: b.id, stage: LeadStage.QUALIFIED });
    await mkLead(t.id, { source: 'WEBSITE', priority: 'HIGH' });
    await mkHandoff(t.id, (await mkLead(t.id, { expectedValue: 900, source: 'REFERRAL', priority: 'HIGH', ownerId: a.id })).id, 'ACCEPTED', ago(1));
    await mkLead(t.id, { source: 'WEBSITE', priority: 'LOW', ownerId: b.id, stage: LeadStage.DISQUALIFIED });

    const figures = async (q: string, who: Actor) => {
      const d = (await get(`/dashboard/metrics?${q}`, who.token)).body.data;
      for (const [deal, n] of [['open', d.activeDeals], ['no_value', d.dealsWithoutValue], ['won', d.wonCount], ['lost', d.lostCount]]) {
        expect([q, deal, (await get(`/leads?deal=${deal}&${q}`, who.token)).body.total]).toEqual([q, deal, n]);
      }
      expect(d.pipelineByStage.reduce((n: number, s: any) => n + s.count, 0)).toBe(d.activeDeals);
      return [d.activeDeals, d.pipelineValue, d.wonValue, d.lostCount];
    };
    expect(await figures('', boss)).toEqual([3, 300, 900, 1]);
    expect(await figures('source=REFERRAL', boss)).toEqual([2, 300, 900, 0]);
    expect(await figures('priority=HIGH', boss)).toEqual([2, 100, 900, 0]);
    expect(await figures('source=REFERRAL&priority=LOW', boss)).toEqual([1, 200, 0, 0]);
    expect(await figures(`ownerId=${b.id}`, boss)).toEqual([1, 200, 0, 1]);
    expect(await figures('ownerId=UNASSIGNED', boss)).toEqual([1, 0, 0, 0]);
    expect(await figures(`roleId=${roleA}`, boss)).toEqual([1, 100, 900, 0]);
    expect(await figures(`ownerId=${b.id}`, a)).toEqual([0, 0, 0, 0]);
  });

  it.each(['source=NOPE', 'priority=NOPE', 'ownerId=nope', 'roleId=nope', 'ownerId=a&ownerId=b'])('refuses %s', async (q) => {
    expect((await get(`/dashboard/metrics?${q}`, admin.token)).status).toBe(400);
  });
});

describe('every role can load its Overview, whatever its department is called', () => {
  const DOC_EXEC = ['doc:view', 'doc:create', 'doc:edit', 'lead:receive:documentation'];
  const roles: Record<string, string[]> = { ...PRESET_ROLES, 'Documentation Executive': DOC_EXEC };
  const SECTIONS: Record<string, string> = {
    'opportunity:view': '/dashboard/metrics', 'doc:view': '/documentation/dashboard', 'process:view': '/process/dashboard',
  };

  it.each(Object.keys(roles))('%s', async (name) => {
    const a = await mkActor(T, roles[name]);
    for (const [slug, path] of Object.entries(SECTIONS)) {
      expect([path, (await get(path, a.token)).status]).toEqual([path, roles[name].includes(slug) ? 200 : 403]);
    }
    expect(Object.keys(SECTIONS).some(s => roles[name].includes(s))).toBe(true);
  });
});
