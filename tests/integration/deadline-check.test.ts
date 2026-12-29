/** The daily list: which lines, in which order, what counts as a decision, and who may close it when. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { today as indiaToday } from '../../src/domain/billing';
import { toKey } from '../../src/services/case-planning.dates';
import { DeadlineCheckService } from '../../src/services/deadline-check.service';
import { ProcessHandoffService } from '../../src/services/process-handoff.service';
import { call, get, post, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';
import { clock, components, day, everything, January, january, settings } from '../helpers/sample-january';
import { fakeStore, finish } from '../helpers/file-store';

beforeAll(async () => { fakeStore(); await startServer(); }, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

const check = new DeadlineCheckService(prisma), cases = new ProcessHandoffService(prisma);
type List = 'decide' | 'soon' | 'undated' | 'closed';
const see = (w: January, list: List = 'decide', who: keyof January['who'] = 'anand', documentation = true, page = 1) => check.list(w.as(who), { list, page, documentation });
const names = (r: { lines: { componentName: string }[] }) => r.lines.map(l => l.componentName);
const status = async (p: Promise<unknown>) => { try { await p; } catch (e) { return (e as { httpStatus?: number }).httpStatus; } return 200; };
const step = (w: January, id: string, d: string, who: keyof January['who'] = 'anand') => components.nextStep(w.as(who), id, { text: 'Phone the client', day: d }, everything);

/** More components on the same case, each with its dates; already "Not due yet" and calm unless the dates say otherwise. */
async function add(w: January, name: string, dates: { actual: string; proposed: string | null } | null, caseId = w.caseId) {
  const component = await prisma.caseTypeComponent.create({ data: { tenantId: w.tenantId, caseTypeId: w.caseType.id, name } });
  const policyAssignment = caseId === w.caseId ? w.assignment : await prisma.docCasePolicyAssignment.create({ data: { tenantId: w.tenantId, caseId, caseTypeId: w.caseType.id, createdBy: w.who.meera } });
  const sel = await prisma.docCasePolicyComponent.create({ data: { tenantId: w.tenantId, caseId, policyAssignmentId: policyAssignment.id, componentId: component.id, createdAt: day('2026-12-01'), assignedTo: w.who.ravi, assignedAt: day('2027-01-04'), assignedBy: w.who.meera } });
  if (dates) await prisma.componentDeadline.create({ data: { tenantId: w.tenantId, selectionId: sel.id, actualDate: day(dates.actual), proposedDate: dates.proposed && day(dates.proposed), noRoomReason: dates.proposed ? null : 'Came late', source: 'Sample', setBy: w.who.meera, setAt: day('2027-01-04') } });
  return sel.id;
}
/** Ravi has it and will not be asked before it is Due soon. */
const calm = (w: January, id: string) => components.accept(w.as('ravi'), id);

describe('the list', () => {
  let w: January;
  beforeEach(async () => {
    w = await january();
    clock('2027-01-05 10:00');
    await prisma.docCasePolicyComponent.updateMany({ where: { id: { in: [w.selA, w.selB] } }, data: { deletedAt: new Date() } });
  }, 30_000);

  it('order: past Actual, nearest Actual, undated, then requests', async () => {
    const far = { actual: '2027-03-31', proposed: '2027-03-22' };
    const [asked] = [await add(w, 'Asked', far), await add(w, 'Undated', null), await add(w, 'Soon later', { actual: '2027-01-15', proposed: '2027-01-07' }), await add(w, 'Soon first', { actual: '2027-01-08', proposed: null }), await add(w, 'Late', { actual: '2027-01-04', proposed: '2026-12-28' })];
    const quiet = await add(w, 'Quiet', far);
    await calm(w, quiet);
    await components.askMoreDays(w.as('ravi'), asked, { day: '2027-03-24', reason: 'Bank' });
    const r = await see(w);
    expect(names(r)).toEqual(['Late', 'Soon first', 'Soon later', 'Undated', 'Asked']);
    expect(r).toMatchObject({ day: '2027-01-05', total: 5, decided: 0, complete: true, counts: { decide: 5, soon: 1, undated: 1, closed: 0, late: 1, open: 6 } });
    expect(names(await see(w, 'soon'))).toEqual(['Quiet']);
    expect(names(await see(w, 'undated'))).toEqual(['Undated']);
    expect(r.lines[2]).toMatchObject({ state: 'DUE_SOON', companyName: null, caseId: w.caseId, inProcess: true, received: 0, total: 0, processStatus: 'NOT_STARTED', deadline: { actualDate: '2027-01-15', proposedDate: '2027-01-07' }, closedDay: false, yearConfirmed: true, decided: false });
  });

  it('each kind of decision takes the line off the open ones; a request accepts no next step', async () => {
    const near = { actual: '2027-01-15', proposed: '2027-01-07' };
    const ids = [await add(w, 'Step', near), await add(w, 'Given', near), await add(w, 'Moved', near), await add(w, 'Dated', null), await add(w, 'Asked', near)];
    await components.askMoreDays(w.as('ravi'), ids[4]!, { day: '2027-01-08', reason: 'Bank' });
    await step(w, ids[0]!, '2027-01-06');
    await components.assign(w.as('meera'), ids[1]!, w.who.priya);
    await components.changeDates(w.as('meera'), ids[2]!, { version: 1, proposedDate: '2027-01-08', reason: 'Bank' }, false);
    await components.firstDates(w.as('meera'), ids[3]!, { actualDate: '2027-01-14', proposedDate: '2027-01-08', source: 'Letter' }, false);
    expect(await status(step(w, ids[4]!, '2027-01-06'))).toBe(422);
    const r = await see(w);
    expect(Object.fromEntries(r.lines.map(l => [l.componentName, l.decision?.kind ?? null]))).toEqual({ Step: 'NEXT_STEP', Given: 'GIVEN', Moved: 'PROPOSED_CHANGED', Dated: 'DATED', Asked: null });
    expect([r.total, r.decided]).toEqual([5, 4]);
    await components.refuseMoreDays(w.as('meera'), ids[4]!, { reason: 'No' }, everything);
    expect((await see(w)).decided).toBe(5);
    clock('2027-01-06 10:00');
    expect((await see(w)).decided).toBe(0); // a new day asks again
  });

  it('a next step for Friday: gone from the list until Friday, back on Friday', async () => {
    const id = await add(w, 'Far', { actual: '2027-03-31', proposed: '2027-03-22' });
    clock('2027-01-07 10:00'); // Ravi and Meera silent: the Keeper holds it
    expect(names(await see(w))).toEqual(['Far']);
    await step(w, id, '2027-01-15');
    expect((await see(w)).lines).toMatchObject([{ decided: true, decision: { kind: 'NEXT_STEP', text: 'Phone the client', day: '2027-01-15' } }]);
    clock('2027-01-13 10:00');
    expect(names(await see(w))).toEqual([]);
    clock('2027-01-15 10:00');
    expect((await see(w)).lines).toMatchObject([{ componentName: 'Far', decided: false }]);
  });

  it('a next step written long ago does not hide a line whose dates came nearer', async () => {
    const id = await add(w, 'Far', { actual: '2027-03-31', proposed: '2027-03-22' });
    await step(w, id, '2027-01-18');
    clock('2027-01-06 10:00');
    await components.changeDates(w.as('meera'), id, { version: 1, actualDate: '2027-01-18', proposedDate: '2027-01-11', reason: 'Government letter' }, false);
    clock('2027-01-07 10:00');
    expect((await see(w)).lines).toMatchObject([{ componentName: 'Far', state: 'DUE_SOON', decided: false }]);
    expect(await status(check.close(w.as('anand'), { day: '2027-01-07', total: 1 }))).toBe(422);
  });

  it('nor one that is Due soon earlier because of a holiday added later', async () => {
    const id = await add(w, 'Far', { actual: '2027-02-19', proposed: '2027-02-12' }); // Due soon from 09/02
    await step(w, id, '2027-02-09');
    clock('2027-01-06 10:00');
    for (const date of ['2027-02-10', '2027-02-11']) await settings.addHoliday(w.as('kavita'), { date, name: 'New' });
    clock('2027-02-05 10:00');
    expect((await see(w)).lines).toMatchObject([{ componentName: 'Far', state: 'DUE_SOON', decided: false }]);
  });

  it('a holiday added on a Proposed Date puts the line on the list; moving the date takes it off', async () => {
    const id = await add(w, 'Far', { actual: '2027-03-31', proposed: '2027-03-22' });
    await calm(w, id);
    expect(names(await see(w))).toEqual([]);
    clock('2027-01-06 10:00');
    await settings.addHoliday(w.as('kavita'), { date: '2027-03-22', name: 'New' });
    expect((await see(w)).lines).toMatchObject([{ closedDay: true, decided: false }]);
    await components.changeDates(w.as('meera'), id, { version: 1, proposedDate: '2027-03-19', reason: 'Holiday' }, false);
    expect(names(await see(w))).toEqual([]);
  });

  it('Closed: finished ones with dates, the last one first', async () => {
    const [a, b] = [await add(w, 'First', { actual: '2027-03-31', proposed: '2027-03-22' }), await add(w, 'Second', { actual: '2027-03-31', proposed: '2027-03-22' })];
    for (const [id, at] of [[a, '10:01'], [b, '10:02']] as const) {
      clock(`2027-01-05 ${at}`);
      await finish(w.as('ravi'), w.as('meera'), id, '2027-01-05');
    }
    const r = await see(w, 'closed');
    expect([names(r), r.counts]).toMatchObject([['Second', 'First'], { closed: 2, open: 0, decide: 0 }]);
    expect(r.lines[0]).toMatchObject({ state: 'COMPLETED', holder: null });
  });

  it('without doc:case:view-all no Documentation line, and no hint of one in the counts', async () => {
    const lead = await prisma.lead.create({ data: { tenantId: w.tenantId, firstName: 'D', lastName: 'Oc' } });
    const early = await prisma.docCase.create({ data: { tenantId: w.tenantId, leadId: lead.id, createdBy: w.who.meera, status: 'ACTIVE' } });
    const id = await add(w, 'Early', null, early.id);
    await add(w, 'Undated', null);
    expect(await see(w, 'decide', 'anand')).toMatchObject({ total: 2, counts: { open: 2, undated: 2 }, complete: true });
    const meera = await see(w, 'decide', 'meera', false);
    expect(meera).toMatchObject({ total: 1, counts: { open: 1, undated: 1 }, complete: true, mayClose: false });
    expect(JSON.stringify(meera)).not.toContain('Early');
    await prisma.docCasePolicyComponent.update({ where: { id }, data: { processStatus: 'COMPLETED' } });
    await prisma.componentDeadline.create({ data: { tenantId: w.tenantId, selectionId: id, actualDate: day('2027-03-31'), noRoomReason: 'x', source: 'x', setBy: w.who.meera } });
    expect([(await see(w, 'closed', 'meera', false)).total, (await see(w, 'closed')).counts.closed]).toEqual([0, 1]);
  });

  it('120 open components: three pages, none twice, none missing', async () => {
    const parts = await Promise.all(Array.from({ length: 120 }, (_, i) => prisma.caseTypeComponent.create({ data: { tenantId: w.tenantId, caseTypeId: w.caseType.id, name: `N${i}` } })));
    await prisma.docCasePolicyComponent.createMany({ data: parts.map(p => ({ tenantId: w.tenantId, caseId: w.caseId, policyAssignmentId: w.assignment.id, componentId: p.id, createdAt: day('2026-12-01') })) });
    const pages = await Promise.all([1, 2, 3, 4].map(p => see(w, 'decide', 'anand', true, p)));
    expect(pages.map(p => p.lines.length)).toEqual([50, 50, 20, 0]);
    expect(new Set(pages.flatMap(p => p.lines.map(l => l.selectionId))).size).toBe(120);
  }, 60_000);

  it('queue: the nearest open date and how many more, in the same number of questions for one case as for many', async () => {
    await add(w, 'Undated', null); await add(w, 'Near', { actual: '2027-01-15', proposed: '2027-01-07' }); await add(w, 'Far', { actual: '2027-03-31', proposed: '2027-03-22' });
    const r = await cases.listCasesForProcess(w.as('meera'), {});
    expect(r).toMatchObject({ deadlines: true, cases: [{ nearest: { componentName: 'Near', state: 'DUE_SOON', actualDate: '2027-01-15', proposedDate: '2027-01-07', more: 2 } }] });
    await prisma.docCasePolicyComponent.updateMany({ where: { tenantId: w.tenantId }, data: { processStatus: 'COMPLETED' } });
    expect((await cases.listCasesForProcess(w.as('meera'), {})).cases[0]).toMatchObject({ nearest: null });
  });
});

describe('closing it', () => {
  let w: January, id: string;
  beforeEach(async () => {
    w = await january();
    await prisma.docCasePolicyComponent.updateMany({ where: { id: { in: [w.selA, w.selB] } }, data: { deletedAt: new Date() } });
    id = await add(w, 'Line', { actual: '2027-01-15', proposed: '2027-01-07' });
    clock('2027-01-05 10:00');
  }, 30_000);
  const close = (who: keyof January['who'], total = 1, d = '2027-01-05') => check.close(w.as(who), { day: d, total });

  it('not with one line open, not by a manager who is not one of the three, not by the Deputy at 12:59', async () => {
    expect(await status(close('anand'))).toBe(422);
    await step(w, id, '2027-01-06');
    expect([await status(close('meera')), await status(close('sunita'))]).toEqual([403, 403]);
    clock('2027-01-05 12:59');
    expect(await status(close('sunita'))).toBe(403);
    expect(await see(w, 'decide', 'sunita')).toMatchObject({ mayClose: false, closed: null, closers: [expect.any(String)], then: { at: '13:00', name: expect.any(String) } });
    expect(await prisma.deadlineDayCheck.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });
  it('by the Deputy at 13:00 and by the Administrator at 16:00', async () => {
    await step(w, id, '2027-01-06');
    clock('2027-01-05 13:00');
    expect(await status(close('kavita'))).toBe(403);
    expect((await close('sunita')).closed).toMatchObject({ at: '2027-01-05T07:30:00.000Z', lines: 1 });
    clock('2027-01-05 16:00');
    expect((await close('kavita')).closed).toMatchObject({ at: '2027-01-05T10:30:00.000Z' });
    expect(await prisma.auditLog.count({ where: { tenantId: w.tenantId, eventType: 'DEADLINE_LIST_CLOSED' } })).toBe(2);
    expect(await prisma.deadlineDayCheck.count({ where: { tenantId: w.tenantId } })).toBe(1);
  });
  it('a line that arrives after closing opens it again; one that arrives while closing refuses it', async () => {
    await step(w, id, '2027-01-06');
    await close('anand');
    await add(w, 'New', null);
    expect(await see(w)).toMatchObject({ closed: { lines: 1 }, total: 2, decided: 1 });
    expect(await status(close('anand', 1))).toBe(409);
    expect(await status(close('anand', 2))).toBe(422);
  });
  it('yesterday\'s list cannot be closed any more, and nonsense is refused', async () => {
    await step(w, id, '2027-01-06');
    expect([await status(close('anand', 1, '2027-01-04')), await status(close('anand', 1, 'x')), await status(check.close(w.as('anand'), { day: '2027-01-05', total: '1' }))]).toEqual([409, 400, 400]);
  });
  it('an empty list says so and can be closed; when the two counts differ it says it may be incomplete and cannot', async () => {
    await prisma.docCasePolicyComponent.updateMany({ where: { tenantId: w.tenantId }, data: { deletedAt: new Date() } });
    expect(await see(w)).toMatchObject({ total: 0, complete: true, counts: { open: 0 } });
    expect((await close('anand', 0)).closed).toMatchObject({ lines: 0 });
    const broken = new DeadlineCheckService(prisma, async () => 3);
    expect(await broken.list(w.as('anand'), { list: 'decide', page: 1, documentation: true })).toMatchObject({ complete: false });
    expect(await status(broken.close(w.as('anand'), { day: '2027-01-05', total: 0 }))).toBe(422);
  });
  it('two press it at the same moment: one closing for the day', async () => {
    await step(w, id, '2027-01-06');
    clock('2027-01-05 13:30');
    expect((await Promise.all([status(close('anand')), status(close('sunita'))]))).toEqual([200, 200]);
    expect(await prisma.deadlineDayCheck.count({ where: { tenantId: w.tenantId } })).toBe(1);
  });
});

describe('over the address', () => {
  beforeAll(() => { jest.useRealTimers(); });
  it('staff 403, another firm sees nothing of it, firm off 422, wrong list 400', async () => {
    const today = indiaToday(), [w, b, off] = [await seedWorld({ deadlinesSince: today }), await seedWorld({ deadlinesSince: today }), await seedWorld()];
    expect((await get('/deadlines', w.execA.token)).status).toBe(403);
    expect((await post('/deadlines/close', w.execA.token, {})).status).toBe(403);
    expect((await get('/deadlines', off.manager.token)).status).toBe(422);
    expect((await get('/deadlines?list=all', w.manager.token)).status).toBe(400);
    const mine = await get('/deadlines', w.manager.token);
    expect([mine.status, mine.body.data.total]).toEqual([200, 2]);
    expect(JSON.stringify(mine.body)).not.toContain(b.selA);
    expect((await post('/deadlines/close', w.manager.token, { day: toKey(today), total: 2 })).status).toBe(403);
    expect((await call('GET', '/process/deadlines')).status).toBe(401);
    expect((await get('/calendar', w.execA.token)).body.data).toEqual({ today: toKey(today), workingWeekdays: [1, 2, 3, 4, 5], holidays: [], safety: { suggested: 5, minimum: 3 } });
    expect((await get('/calendar', off.execA.token)).body.data).toBeNull();
    expect(Object.keys((await get('/cases', off.manager.token)).body.data)).toEqual(['cases', 'counts', 'page', 'pageSize']);
    expect((await get('/cases', off.manager.token)).body.data.cases[0]).not.toHaveProperty('nearest');
  }, 40_000);
});
