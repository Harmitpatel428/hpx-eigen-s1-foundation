/**
 * GET /api/v1/lead-activities/counts: the figures in the Sales header. Each one must equal the total of the list
 * it stands for, for the same person and the same assignee filter, and never reach past the caller's own leads.
 */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { LeadActivityType, LeadStage } from '@prisma/client';
import { prisma, startApp, stopApp, call, mkTenant, seedLead, seedTask, istDay, addDays, canonical, uid } from './follow-up.fixture';

type T = Awaited<ReturnType<typeof mkTenant>>;
let a: T, b: T, today: string;
let taskOfOther: string, roleOfOwn: string;

beforeAll(async () => {
  await startApp();
  [a, b] = [await mkTenant(), await mkTenant()];
  today = istDay(new Date());
  const day = (n: number) => canonical(addDays(today, n));
  // Firm A. The OWN caller has: 1 late follow-up, 1 meeting today, 1 upcoming. Somebody else has 2 late and 1 today.
  const mine = (n: number) => seedLead(a.tenantId, { followUpDate: day(n), ownerId: a.own.id });
  const other = (n: number) => seedLead(a.tenantId, { followUpDate: day(n), ownerId: a.org.id });
  await mine(-1); await mine(5);
  const contacted = await seedLead(a.tenantId, { stage: LeadStage.NEW, ownerId: a.own.id });
  await seedTask(a.tenantId, contacted.id, day(0), { type: LeadActivityType.MEETING_SCHEDULED, actorUserId: a.own.id });
  const late = await other(-3); await other(-2); await other(0);
  taskOfOther = (await seedTask(a.tenantId, late.id, day(-3), { actorUserId: a.org.id })).id;
  // Never counted: a deleted lead.
  const gone = await other(-4);
  await prisma.lead.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
  // Firm B: work of its own that firm A must never see.
  for (let i = 0; i < 4; i++) await seedLead(b.tenantId, { followUpDate: day(-1), ownerId: b.own.id });
  roleOfOwn = (await prisma.userRole.findFirstOrThrow({ where: { userId: a.own.id } })).roleId;
}, 60_000);
afterAll(async () => { await stopApp(); }, 60_000);

const counts = async (token: string, q = '') => {
  const r = await call('GET', `/lead-activities/counts${q}`, token);
  expect(r.status).toBe(200);
  return r.body.data;
};
const total = async (token: string, filter: string, q = '') =>
  (await call('GET', `/lead-activities?filter=${filter}&pageSize=200${q}`, token)).body as { total: number; data: { overdue: boolean }[] };

async function sameAsLists(token: string, q = '') {
  const [c, late, due, next, mine] = await Promise.all([
    counts(token, q && `?${q}`), ...['OVERDUE', 'DUE_TODAY', 'UPCOMING', 'MINE'].map(f => total(token, f, q && `&${q}`)),
  ] as const);
  expect(c).toEqual({ overdue: late!.total, dueToday: due!.total, upcoming: next!.total > 0, mine: mine!.total, mineOverdue: mine!.data.some(r => r.overdue) });
  return c;
}

describe('the figures', () => {
  it('equal their lists for the whole firm', async () => {
    expect(await sameAsLists(a.org.token)).toEqual({ overdue: 3, dueToday: 2, upcoming: true, mine: 1, mineOverdue: true });
  });
  it('cover only the caller\'s own leads for everyone else', async () => {
    expect(await sameAsLists(a.own.token)).toEqual({ overdue: 1, dueToday: 1, upcoming: true, mine: 1, mineOverdue: false });
  });
  it('follow the assignee filter, by person, role and "unassigned"', async () => {
    expect((await sameAsLists(a.org.token, `ownerId=${a.own.id}`)).overdue).toBe(1);
    expect((await sameAsLists(a.org.token, `roleId=${roleOfOwn}`)).overdue).toBe(1);
    expect((await sameAsLists(a.org.token, 'ownerId=UNASSIGNED')).overdue).toBe(0);
  });
  it('still equal their lists after a task is completed with a new date', async () => {
    const done = await call('PATCH', `/lead-activities/${taskOfOther}/complete`, a.org.token, { nextFollowUp: addDays(today, 2) });
    expect(done.status).toBe(200);
    expect((await sameAsLists(a.org.token)).overdue).toBe(2);
  });
});

describe('nobody gets past their own', () => {
  it('another firm\'s person, role or address changes nothing', async () => {
    const roleB = (await prisma.userRole.findFirstOrThrow({ where: { userId: b.own.id } })).roleId;
    const none = { overdue: 0, dueToday: 0, upcoming: false, mine: 0, mineOverdue: false };
    expect(await counts(a.org.token, `?ownerId=${b.own.id}`)).toEqual(none);
    expect(await counts(a.org.token, `?roleId=${roleB}`)).toEqual(none);
    expect((await counts(a.org.token, `?tenantId=${b.tenantId}`)).overdue).not.toBe(4);
    expect((await counts(b.org.token)).overdue).toBe(4);
  });
  it('a colleague\'s work stays hidden when asked for by name', async () => {
    expect(await counts(a.own.token, `?ownerId=${a.org.id}`)).toMatchObject({ overdue: 0, dueToday: 0, mine: 0 });
  });
  it('is refused without a sign-in or without lead:view', async () => {
    expect((await call('GET', '/lead-activities/counts', 'nonsense')).status).toBe(401);
    // Documentation staff: a role without lead:view.
    const c = await mkTenant();
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId: c.tenantId }, permission: { slug: 'lead:view' } } });
    expect((await call('GET', '/lead-activities/counts', c.own.token)).status).toBe(403);
  });
  it('answers 400, not 500, to a malformed person or role', async () => {
    for (const q of ['ownerId=x', 'roleId=x', `ownerId=${uid()}&ownerId=${uid()}`]) {
      expect((await call('GET', `/lead-activities/counts?${q}`, a.org.token)).status).toBe(400);
    }
  });
});
