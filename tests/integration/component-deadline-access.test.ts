/** Every standard role of two firms tries every door to a component's dates, in its own firm and in the other one. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { suggestProposed } from '../../src/domain/deadline';
import { today as indiaToday } from '../../src/domain/billing';
import { PRESET_ROLES } from '../../src/domain/preset-roles';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { assignUrl, get, mkUser, patch, post, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

type W = Awaited<ReturnType<typeof seedWorld>>;
const CAL = { workingWeekdays: [1, 2, 3, 4, 5], holidays: new Set<string>() };
const datesIn = (n: number) => {
  const actual = addCalendarDays(indiaToday(), n);
  return { actualDate: toKey(actual), proposedDate: toKey(suggestProposed(actual, indiaToday(), CAL)!), source: 'Letter EC/104' };
};
const PERMS: Record<string, string[]> = {
  ...PRESET_ROLES,
  'Documentation Executive': ['lead:view', 'doc:view', 'doc:edit', 'lead:receive:documentation'],
  Administrator: [], // every permission there is, filled in below
};
const ROLES = Object.keys(PERMS);
const MANAGES = ['Process Manager', 'Administrator'];
let mine: W, other: W;
const people: Record<string, { token: string }> = {};

const doors = (w: W, t: string) => ({
  read: () => get(`/cases/${w.caseId}`, t),
  component: () => get(`/components/${w.selA}`, t),
  history: () => get(`/components/${w.selA}/history`, t),
  assign: () => post(assignUrl(w.selB), t, { assigneeUserId: w.execA.user.id, dates: datesIn(60) }),
  several: () => post(`/cases/${w.caseId}/components/bulk-assign`, t, { assigneeUserId: w.execA.user.id, selectionIds: [w.selB], dates: [{ selectionId: w.selB, ...datesIn(60) }] }),
  change: () => patch(`/components/${w.selA}/deadline`, t, { version: 1, reason: 'x', proposedDate: datesIn(40).proposedDate }),
});
const facts = async (w: W) => JSON.stringify([
  await prisma.componentDeadline.findMany({ where: { tenantId: w.tenantId } }),
  await prisma.componentDeadlineEvent.count({ where: { tenantId: w.tenantId } }),
  await prisma.docCasePolicyComponent.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
]);

beforeAll(async () => {
  await startServer();
  [mine, other] = [await seedWorld({ deadlinesSince: indiaToday() }), await seedWorld({ deadlinesSince: indiaToday() })];
  for (const w of [mine, other]) expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id, dates: datesIn(60) })).status).toBe(200);
  PERMS.Administrator = (await prisma.permission.findMany({ select: { slug: true } })).map(p => p.slug);
  for (const r of ROLES) people[r] = await mkUser(mine.tenantId, PERMS[r]);
}, 60_000);
afterAll(stopServer, 60_000);

describe.each(ROLES)('%s', (role) => {
  it('cannot read, assign, change or open the history of another firm', async () => {
    const before = await facts(other);
    for (const [door, knock] of Object.entries(doors(other, people[role].token))) {
      const r = await knock();
      expect([door, [403, 404].includes(r.status), r.body?.data]).toEqual([door, true, undefined]);
    }
    expect(await facts(other)).toBe(before);
  });

  it(`in its own firm ${MANAGES.includes(role) ? 'opens the history' : 'is refused the history and every change'}`, async () => {
    const { history, assign, several, change } = doors(mine, people[role].token);
    if (MANAGES.includes(role)) { expect((await history()).status).toBe(200); return; }
    const before = await facts(mine);
    for (const knock of [history, assign, several, change]) expect((await knock()).status).toBe(403);
    expect(await facts(mine)).toBe(before);
  });
});

it('a person who is not signed in is refused at every door', async () => {
  for (const knock of Object.values(doors(other, 'nobody'))) expect((await knock()).status).toBe(401);
});
