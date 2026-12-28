/** Component deadlines over HTTP: who may set and change the two dates, and what is kept. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { suggestProposed } from '../../src/domain/deadline';
import { today as indiaToday } from '../../src/domain/billing';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { assignUrl, EXEC_PERMS, get, mkUser, patch, post, prisma, sel, seedWorld, startServer, stopServer } from '../helpers/process-world';

beforeAll(startServer, 30_000);
afterAll(stopServer, 60_000);

const CAL = { workingWeekdays: [1, 2, 3, 4, 5], holidays: new Set<string>() };
const today = indiaToday();
const inDays = (n: number) => toKey(addCalendarDays(today, n));
/** Dates as a manager would send them: the Actual Date `n` days from now and our suggestion for it. */
const dates = (n = 60, over: object = {}) => {
  const actual = addCalendarDays(today, n);
  const proposed = suggestProposed(actual, today, CAL);
  return { actualDate: toKey(actual), proposedDate: proposed && toKey(proposed), source: 'Letter EC/104, page 2', ...over };
};
const on = () => seedWorld({ deadlinesSince: today });
type W = Awaited<ReturnType<typeof seedWorld>>;

const rows = (w: W, selectionId = w.selA) => prisma.componentDeadline.findMany({ where: { tenantId: w.tenantId, selectionId } });
const lines = (w: W, selectionId = w.selA) =>
  prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, selectionId }, orderBy: { createdAt: 'asc' } });
const audits = (w: W, eventType: string) => prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType } });
const give = (w: W, over: object = {}, token = w.manager.token) =>
  post(assignUrl(w.selA), token, { assigneeUserId: w.execA.user.id, dates: dates(), ...over });

describe('assign one component, firm switched on', () => {
  it('saves the person, both dates, the history and the audit row', async () => {
    const w = await on();
    const d = dates();
    const r = await give(w, { dates: d });
    expect([r.status, r.body.data]).toEqual([200, { selectionId: w.selA, assignedTo: w.execA.user.id, processStatus: 'NOT_STARTED' }]);

    const [row, ...more] = await rows(w);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ source: d.source, setBy: w.manager.user.id, version: 1, round: 1, closedAt: null, noRoomReason: null });
    expect([toKey(row.actualDate), toKey(row.proposedDate!)]).toEqual([d.actualDate, d.proposedDate]);
    expect(await lines(w)).toMatchObject([{ kind: 'GIVEN', actorUserId: w.manager.user.id, payload: { to: w.execA.user.id, from: null, ...d } }]);
    expect(await audits(w, 'COMPONENT_DEADLINE_SET')).toHaveLength(1);
  });

  it('refuses to assign without dates, naming the field', async () => {
    const w = await on();
    const r = await give(w, { dates: undefined });
    expect([r.status, r.body.details]).toEqual([400, { fields: { actualDate: 'Type the Actual Date.' } }]);
    expect((await sel(w.selA)).assignedTo).toBeNull();
  });

  it('a new person later needs no dates; the dates stay and the history says who had it', async () => {
    const w = await on();
    await give(w);
    expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execB.user.id })).status).toBe(200);
    expect(await rows(w)).toHaveLength(1);
    expect((await lines(w))[1]).toMatchObject({ kind: 'GIVEN', payload: { to: w.execB.user.id, from: w.execA.user.id } });
  });

  it('refuses dates for a component that has them already', async () => {
    const w = await on();
    await give(w);
    const r = await give(w, { assigneeUserId: w.execB.user.id, dates: dates(90) });
    expect(r.status).toBe(409);
    expect((await sel(w.selA)).assignedTo).toBe(w.execA.user.id);
    expect(toKey((await rows(w))[0].actualDate)).toBe(inDays(60));
  });

  it('dates a component whose person was chosen before the firm switched on, without giving it again', async () => {
    const w = await seedWorld();
    await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    const { assignedAt } = await sel(w.selA);
    await prisma.tenantSettings.create({ data: { tenantId: w.tenantId, deadlinesSince: today } });
    expect((await give(w)).status).toBe(200);
    expect((await sel(w.selA)).assignedAt).toEqual(assignedAt);
    expect(await lines(w)).toMatchObject([{ kind: 'DATED' }]);
    expect(await prisma.notification.count({ where: { tenantId: w.tenantId } })).toBe(1);
  });

  it('saves an Actual Date that has passed, but not with a Proposed Date', async () => {
    const w = await on();
    const passed = { actualDate: inDays(-5), source: 'Portal' };
    expect((await give(w, { dates: { ...passed, proposedDate: inDays(-9) } })).status).toBe(400);
    expect((await give(w, { dates: { ...passed, proposedDate: null } })).status).toBe(200);
    expect((await rows(w))[0].proposedDate).toBeNull();
  });

  it('no room: needs the reason, and takes no Proposed Date', async () => {
    const w = await on();
    const near = { actualDate: inDays(1), proposedDate: null, source: 'Portal' };
    const r = await give(w, { dates: near });
    expect([r.status, r.body.details.fields]).toEqual([400, { noRoomReason: 'Say why there is no room for a Proposed Date.' }]);
    expect((await give(w, { dates: { ...near, proposedDate: toKey(today) } })).status).toBe(400);
    expect((await give(w, { dates: { ...near, noRoomReason: 'The client came today' } })).status).toBe(200);
    expect((await rows(w))[0].noRoomReason).toBe('The client came today');
  });

  it.each([
    ['no Proposed Date although one fits', { proposedDate: null }, 'proposedDate'],
    ['a Proposed Date in the past', { proposedDate: inDays(-1) }, 'proposedDate'],
    ['a Proposed Date after the Actual Date', { proposedDate: inDays(61) }, 'proposedDate'],
    ['no source', { source: '  ' }, 'source'],
    ['a source of 301 characters', { source: 'x'.repeat(301) }, 'source'],
    ['the year 0202', { actualDate: '0202-01-29' }, 'actualDate'],
    ['the year 9999', { actualDate: '9999-01-29' }, 'actualDate'],
    ['a day that does not exist', { actualDate: '2027-02-30' }, 'actualDate'],
    ['a number for a date', { actualDate: 20270129 }, 'actualDate'],
    ['a list for a source', { source: ['x'] }, 'source'],
  ])('refuses %s and saves nothing', async (_what, over, field) => {
    const w = await on();
    const started = Date.now();
    const r = await give(w, { dates: dates(60, over) });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.details.fields)).toEqual([field]);
    expect((await sel(w.selA)).assignedTo).toBeNull();
    expect(await rows(w)).toEqual([]);
  });

  it('two managers date it at once: one is saved, the other is told to refresh', async () => {
    const w = await on();
    const both = await Promise.all([give(w), give(w, { assigneeUserId: w.execB.user.id, dates: dates(90) })]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await rows(w)).toHaveLength(1);
    expect(await lines(w)).toHaveLength(1);
  });

  it('saves everything or nothing: without its history line, neither person nor dates', async () => {
    const w = await on();
    await prisma.$executeRawUnsafe(`ALTER TABLE "ComponentDeadlineEvent" ADD CONSTRAINT probe_refuse CHECK ("tenantId" <> '${w.tenantId}') NOT VALID`);
    try {
      expect((await give(w)).status).toBe(500);
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "ComponentDeadlineEvent" DROP CONSTRAINT probe_refuse');
    }
    expect((await sel(w.selA)).assignedTo).toBeNull();
    expect(await rows(w)).toEqual([]);
  });

  it('refuses staff and another firm', async () => {
    const [w, other] = [await on(), await on()];
    expect((await give(w, {}, w.execA.token)).status).toBe(403);
    expect((await give(w, {}, other.manager.token)).status).toBe(404);
    expect((await give(w, { assigneeUserId: other.execA.user.id })).status).toBe(400);
    expect(await rows(w)).toEqual([]);
  });
});

describe('assign, firm switched off', () => {
  it('works as before and keeps no deadline history', async () => {
    const w = await seedWorld();
    expect((await give(w, { dates: undefined })).status).toBe(200);
    expect(await lines(w)).toEqual([]);
  });
  it('refuses dates', async () => {
    const w = await seedWorld();
    const r = await give(w);
    expect([r.status, r.body.message]).toEqual([422, 'Deadlines are not switched on for this firm.']);
    expect((await sel(w.selA)).assignedTo).toBeNull();
  });
});

describe('assign several, firm switched on', () => {
  const several = (w: W, list: object[] | undefined, ids = [w.selA, w.selB], token = w.manager.token) =>
    post(`/cases/${w.caseId}/components/bulk-assign`, token, { selectionIds: ids, assigneeUserId: w.execA.user.id, dates: list });

  it('each keeps its own dates; one that has dates needs none', async () => {
    const w = await on();
    await give(w, { assigneeUserId: w.execB.user.id });
    const r = await several(w, [{ selectionId: w.selB, ...dates(90) }]);
    expect([r.status, r.body.data]).toEqual([200, { caseId: w.caseId, assignedTo: w.execA.user.id, changed: 2, unchanged: 0 }]);
    expect(toKey((await rows(w))[0].actualDate)).toBe(inDays(60));
    expect(toKey((await rows(w, w.selB))[0].actualDate)).toBe(inDays(90));
    expect(await lines(w, w.selB)).toMatchObject([{ kind: 'GIVEN', payload: { to: w.execA.user.id, from: null } }]);
    expect(await lines(w)).toHaveLength(2);
  });

  it('dates one whose person stays the same', async () => {
    const w = await seedWorld();
    await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id });
    await prisma.tenantSettings.create({ data: { tenantId: w.tenantId, deadlinesSince: today } });
    const r = await several(w, [{ selectionId: w.selA, ...dates() }], [w.selA]);
    expect([r.status, r.body.data.changed]).toEqual([200, 0]);
    expect(await lines(w)).toMatchObject([{ kind: 'DATED' }]);
  });

  it('names every component that still needs a date, and saves none', async () => {
    const w = await on();
    const r = await several(w, [{ selectionId: w.selA, ...dates() }]);
    expect([r.status, r.body.details]).toEqual([400, { fields: { [w.selB]: 'Type the Actual Date.' } }]);
    expect(await rows(w)).toEqual([]);
    expect((await sel(w.selA)).assignedTo).toBeNull();
  });

  it.each([['has no room', 1], ['has passed', -5]])('one whose date %s must be assigned by itself', async (_what, n) => {
    const w = await on();
    const near = { selectionId: w.selB, actualDate: inDays(n as number), proposedDate: null, source: 'x', noRoomReason: 'y' };
    const r = await several(w, [{ selectionId: w.selA, ...dates() }, near]);
    expect([r.status, r.body.details]).toEqual([400, { fields: { [w.selB]: 'No room for a Proposed Date. Assign this one by itself.' } }]);
    expect(await rows(w)).toEqual([]);
  });

  it('refuses dates for a component outside the list, twice for one, or not in a list', async () => {
    const [w, other] = [await on(), await on()];
    const mine = { selectionId: w.selA, ...dates() };
    expect((await several(w, [mine, { selectionId: other.selA, ...dates() }], [w.selA])).status).toBe(400);
    expect((await several(w, [mine, mine], [w.selA])).status).toBe(400);
    expect((await several(w, 'soon' as never, [w.selA])).status).toBe(400);
    expect((await several(w, [null] as never, [w.selA])).status).toBe(400);
    expect(await rows(w)).toEqual([]);
  });

  it('refuses a list that holds a component of another firm', async () => {
    const [w, other] = [await on(), await on()];
    const r = await several(w, [{ selectionId: w.selA, ...dates() }, { selectionId: other.selA, ...dates() }], [w.selA, other.selA]);
    expect([r.status, r.body.details]).toEqual([422, { items: [{ selectionId: other.selA, reason: 'NOT_ON_CASE' }] }]);
    expect(await rows(w)).toEqual([]);
    expect(await rows(other)).toEqual([]);
  });
});
