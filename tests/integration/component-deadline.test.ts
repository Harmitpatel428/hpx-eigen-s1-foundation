/** Component deadlines over HTTP: who may set and change the two dates, and what is kept. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { suggestProposed } from '../../src/domain/deadline';
import { today as indiaToday } from '../../src/domain/billing';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { DocumentationService } from '../../src/services/documentation.service';
import { assignUrl, EXEC_PERMS, get, mkUser, patch, post, prisma, sel, seedWorld, switchOn, startServer, stopServer } from '../helpers/process-world';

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
  prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, selectionId, kind: { not: 'HOLDER_CHANGED' } }, orderBy: { createdAt: 'asc' } });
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
    await switchOn(w.tenantId, today);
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
    await switchOn(w.tenantId, today);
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

describe('change a date', () => {
  const change = (w: W, body: object, token = w.manager.token, id = w.selA) => patch(`/components/${id}/deadline`, token, body);
  const given = async () => { const w = await on(); expect((await give(w)).status).toBe(200); return w; };

  it('moves the Proposed Date with a reason and keeps the old one in the history', async () => {
    const w = await given();
    const [was, next] = [dates().proposedDate, dates(59).proposedDate];
    const to = was === next ? dates(56).proposedDate : next;
    const r = await change(w, { version: 1, reason: ' One paper is late ', proposedDate: to });
    expect([r.status, r.body.data]).toEqual([200, { actualDate: inDays(60), proposedDate: to, version: 2 }]);
    expect((await lines(w))[1]).toMatchObject({
      kind: 'PROPOSED_CHANGED', actorUserId: w.manager.user.id,
      payload: { actualDate: inDays(60), proposedDate: to, before: { actualDate: inDays(60), proposedDate: was }, reason: 'One paper is late' },
    });
    expect(await audits(w, 'COMPONENT_DEADLINE_CHANGED')).toHaveLength(1);
  });

  it('a new Actual Date is saved with our date in one go, and the reason becomes its source', async () => {
    const w = await given();
    const d = dates(90);
    const r = await change(w, { version: 1, reason: 'Letter EC/120', actualDate: d.actualDate, proposedDate: d.proposedDate });
    expect([r.status, r.body.data]).toEqual([200, { actualDate: d.actualDate, proposedDate: d.proposedDate, version: 2 }]);
    expect((await lines(w))[1].kind).toBe('ACTUAL_CHANGED');
    expect(await rows(w)).toMatchObject([{ source: 'Letter EC/120', noRoomReason: null }]);
  });

  it('a nearer Actual Date needs a Proposed Date that still fits', async () => {
    const w = await given();
    const r = await change(w, { version: 1, reason: 'x', actualDate: dates().proposedDate, proposedDate: dates().proposedDate });
    expect([r.status, Object.keys(r.body.details.fields)]).toEqual([400, ['proposedDate']]);
    expect((await rows(w))[0].version).toBe(1);
  });

  it('an Actual Date without room, or one that has passed, is saved without a Proposed Date', async () => {
    const w = await given();
    const near = await change(w, { version: 1, reason: 'Moved to tomorrow', actualDate: inDays(1), proposedDate: null });
    expect([near.status, near.body.data.proposedDate, (await rows(w))[0].noRoomReason]).toEqual([200, null, 'Moved to tomorrow']);
    const passed = await change(w, { version: 2, reason: 'It was last week', actualDate: inDays(-7), proposedDate: null });
    expect([passed.status, passed.body.data.actualDate, (await rows(w))[0].noRoomReason]).toEqual([200, inDays(-7), null]);
  });

  it.each([
    ['no reason', { reason: ' ' }, 400], ['the same Proposed Date', { proposedDate: dates().proposedDate }, 400],
    ['the same Actual Date', { actualDate: inDays(60) }, 400], ['no Proposed Date', { proposedDate: null }, 400],
    ['an old version', { version: 0 }, 409], ['a version in words', { version: '1' }, 400], ['the year 9999', { actualDate: '9999-01-01' }, 400],
  ])('refuses %s and changes nothing', async (_what, over, status) => {
    const w = await given();
    expect((await change(w, { version: 1, reason: 'x', proposedDate: dates(50).proposedDate, ...over })).status).toBe(status);
    expect((await rows(w))[0]).toMatchObject({ version: 1 });
    expect(await lines(w)).toHaveLength(1);
  });

  it('two managers change it at once: one is saved, the other is told to refresh', async () => {
    const w = await given();
    const both = await Promise.all([50, 40].map(n => change(w, { version: 1, reason: 'x', proposedDate: dates(n).proposedDate })));
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await lines(w)).toHaveLength(2);
  });

  it('only while Process works on the case, only a dated component, only a firm switched on', async () => {
    const w = await given();
    const body = { version: 1, reason: 'x', proposedDate: dates(50).proposedDate };
    expect((await change(w, body, w.manager.token, w.selB)).status).toBe(422);
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'COMPLETED' } });
    expect((await change(w, body)).status).toBe(422);
    expect((await change(await seedWorld(), body, w.manager.token)).status).toBe(404);
    const off = await seedWorld();
    expect((await change(off, body)).status).toBe(422);
  });

  it('refuses staff and another firm', async () => {
    const [w, other] = [await given(), await on()];
    const body = { version: 1, reason: 'x', proposedDate: dates(50).proposedDate };
    expect((await change(w, body, w.execA.token)).status).toBe(403);
    expect((await change(w, body, other.manager.token)).status).toBe(404);
    expect((await change(w, body, 'nobody')).status).toBe(401);
    expect((await rows(w))[0].version).toBe(1);
  });
});

describe('the history', () => {
  const history = (w: W, token = w.manager.token, id = w.selA) => get(`/components/${id}/history`, token);

  it('tells managers everything, newest first, with names', async () => {
    const w = await on();
    await prisma.user.update({ where: { id: w.execA.user.id }, data: { firstName: 'Ravi', lastName: 'Kumar' } });
    await prisma.user.update({ where: { id: w.manager.user.id }, data: { firstName: 'Meera', lastName: 'Shah' } });
    await give(w);
    await patch(`/components/${w.selA}/deadline`, w.manager.token, { version: 1, reason: 'late', proposedDate: dates(50).proposedDate });
    const r = await history(w);
    expect(r.status).toBe(200);
    expect(r.body.data.filter((l: { kind: string }) => l.kind === 'HOLDER_CHANGED')[0]).toMatchObject({ toName: 'Ravi Kumar', fromName: 'Meera Shah', who: 'Meera Shah', why: 'GIVEN' });
    expect(r.body.data.filter((l: { kind: string }) => l.kind !== 'HOLDER_CHANGED')).toEqual([
      { id: expect.any(String), at: expect.any(String), kind: 'PROPOSED_CHANGED', who: 'Meera Shah', toName: null, fromName: null, reason: 'late',
        actualDate: inDays(60), proposedDate: dates(50).proposedDate, before: { actualDate: inDays(60), proposedDate: dates().proposedDate } },
      { id: expect.any(String), at: expect.any(String), kind: 'GIVEN', who: 'Meera Shah', toName: 'Ravi Kumar', fromName: null, ...dates() },
    ]);
  });

  it('refuses staff, also for their own component, and another firm', async () => {
    const [w, other] = [await on(), await on()];
    await give(w);
    expect((await history(w, w.execA.token)).status).toBe(403);
    expect((await history(w, w.execB.token)).status).toBe(403);
    expect((await history(w, other.manager.token)).status).toBe(404);
  });

  it('refuses a person who sees every case but not Process', async () => {
    const w = await on();
    const odd = await mkUser(w.tenantId, ['process:case:view-all']);
    expect((await history(w, odd.token)).status).toBe(403);
  });

  it('is not there before Documentation hands the case over', async () => {
    const w = await on();
    await give(w);
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    expect((await history(w)).status).toBe(404);
  });
});

describe('the case as Process sees it', () => {
  it('brings the dates, today and the calendar with holiday names', async () => {
    const w = await on();
    await give(w);
    const calendar = await prisma.workingCalendar.create({ data: { tenantId: w.tenantId, workingWeekdays: [1, 2, 3, 4, 5, 6] } });
    await prisma.calendarHoliday.create({ data: { tenantId: w.tenantId, calendarId: calendar.id, date: new Date('2030-01-26T00:00:00Z'), label: 'Republic Day' } });
    const { deadlines } = (await get(`/cases/${w.caseId}`, w.manager.token)).body.data;
    expect(deadlines).toEqual({
      safety: { suggested: 5, minimum: 3 }, today: toKey(today), workingWeekdays: [1, 2, 3, 4, 5, 6], holidays: [{ date: '2030-01-26', name: 'Republic Day' }],
      bySelection: { [w.selA]: { actualDate: inDays(60), proposedDate: dates().proposedDate, version: 1 } },
      holders: { [w.selA]: expect.objectContaining({ holding: false, accepted: false }), [w.selB]: expect.objectContaining({ holding: true }) },
      closing: {},
    });
  });

  it('never carries the reasons a manager typed: a case owner without the full view gets this answer too', async () => {
    const w = await on();
    await give(w);
    await patch(`/components/${w.selA}/deadline`, w.manager.token, { version: 1, reason: 'Ravi was slow', actualDate: inDays(1), proposedDate: null });
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processAssignedTo: w.execA.user.id } });
    const r = await get(`/cases/${w.caseId}`, w.execA.token);
    expect([r.status, r.body.data.deadlines.bySelection[w.selA]]).toEqual([200, { actualDate: inDays(1), proposedDate: null, version: 2 }]);
    expect(JSON.stringify(r.body)).not.toContain('Ravi was slow');
  });

  it('a firm that is off gets null and everything else as before', async () => {
    const w = await seedWorld();
    const { deadlines, ...rest } = (await get(`/cases/${w.caseId}`, w.manager.token)).body.data;
    expect(deadlines).toBeNull();
    expect(rest.policyAssignments[0].components).toHaveLength(2);
  });

  it('counts with the calendar of the firm: a holiday refuses a Proposed Date', async () => {
    const w = await on();
    const calendar = await prisma.workingCalendar.create({ data: { tenantId: w.tenantId } });
    const d = dates();
    await prisma.calendarHoliday.create({ data: { tenantId: w.tenantId, calendarId: calendar.id, date: new Date(`${d.proposedDate}T00:00:00Z`), label: 'Closed' } });
    const r = await give(w, { dates: d });
    expect([r.status, r.body.message]).toEqual([400, `The office is closed on ${d.proposedDate!.split('-').reverse().join('/')}. Choose a working day.`]);
  });
});

describe('the old dates on the policy form', () => {
  const doc = new DocumentationService(prisma);
  const save = (w: W, over: object = {}, componentIds = [w.compA.id, w.compB.id]) =>
    doc.assignPolicies({ tenantId: w.tenantId, userId: w.manager.user.id }, w.caseId, { policies: [{ caseTypeId: w.caseType.id, componentIds, ...over }] });
  const inDocumentation = async (w: W) => {
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    await prisma.docCasePolicyAssignment.update({ where: { id: w.assignment.id }, data: { proposalDate: new Date('2026-11-20T00:00:00Z') } });
    return w;
  };
  const stored = async (w: W) => { const p = await prisma.docCasePolicyAssignment.findUniqueOrThrow({ where: { id: w.assignment.id } }); return [p.proposalDate, p.actualDate].map(d => d && toKey(d)); };

  it('cannot be changed, typed or emptied once the firm is on; sending the stored ones back is fine', async () => {
    const w = await inDocumentation(await on());
    for (const over of [{ proposalDate: '2026-11-21' }, { proposalDate: null }, { actualDate: '2026-12-15' }]) {
      await expect(save(w, over)).rejects.toMatchObject({ httpStatus: 422, message: 'The dates are now set on each component, in Process.' });
    }
    await save(w, { proposalDate: '2026-11-20', actualDate: null });
    await save(w);
    expect(await stored(w)).toEqual(['2026-11-20', null]);
  });

  it('work as before while the firm is off', async () => {
    const w = await inDocumentation(await seedWorld());
    await save(w, { proposalDate: null, actualDate: '2026-12-15' });
    expect(await stored(w)).toEqual([null, '2026-12-15']);
  });

  it('a component taken off the case and put back keeps its dates and history', async () => {
    const w = await on();
    await give(w);
    await inDocumentation(w);
    await save(w, {}, [w.compB.id]);
    await save(w);
    expect((await rows(w))[0]).toMatchObject({ version: 1, closedAt: null });
    expect(await lines(w)).toHaveLength(1);
  });
});
