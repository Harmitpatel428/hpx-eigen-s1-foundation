/** A new government date on a finished component starts the next round; the old one stays in the history as it was. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { loadBoard } from '../../src/services/component-holder.service';
import { caseFacts } from '../../src/services/client-facts';
import { caseMoves } from '../../src/services/client-journeys.service';
import { DocumentationService } from '../../src/services/documentation.service';
import { ProcessHandoffService } from '../../src/services/process-handoff.service';
import { post, prisma, seedWorld, sel, startServer, stopServer } from '../helpers/process-world';
import { clock, components, DATES, everything, January, january, own, savedHolders } from '../helpers/sample-january';
import { enter, fakeStore, filings, finish } from '../helpers/file-store';

beforeAll(async () => { fakeStore(); await startServer(); }, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

const cases = new ProcessHandoffService(prisma), docs = new DocumentationService(prisma);
const refused = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { const x = e as { httpStatus?: number; message: string; details?: { fields?: Record<string, string> } }; return x.details?.fields ?? [x.httpStatus, x.message]; }
  return 'saved';
};
const NEXT = { actualDate: '2027-03-31', proposedDate: '2027-03-19', source: 'Letter 2' };
const processOnly = { viewAll: true, documentation: false };

describe('in January', () => {
  let w: January;
  beforeEach(async () => { w = await january(); clock('2027-01-04 10:00'); await components.assign(w.as('meera'), w.selA, w.who.ravi, DATES); clock('2027-01-05 11:00'); }, 30_000);
  const again = (over: object = {}, id = w.selA, may = everything, who: keyof January['who'] = 'meera') => filings.newRound(w.as(who), id, { ...NEXT, round: 1, ...over }, may);
  const stop = async (id: string) => filings.answerStop(w.as('anand'), id, { stopId: (await filings.askToStop(w.as('meera'), id, { reason: 'Withdrew' }, everything)).stopId, agree: true }, everything);
  const shown = async (id = w.selA) => { const b = (await loadBoard(prisma, w.tenantId, [id], { userId: w.who.ravi, viewAll: false }))!; return { dates: b.dates[id], holder: b.holders[id], closing: b.closing[id] ?? null }; };
  const old = async () => JSON.stringify(await Promise.all([
    prisma.componentDeadline.findMany({ where: { selectionId: w.selA, round: 1 } }).then(l => l.map(d => ({ ...d, closedAt: null }))), prisma.componentFiling.findMany({ where: { selectionId: w.selA, round: 1 } }), prisma.componentDeadlineEvent.findMany({ where: { selectionId: w.selA, round: 1 }, orderBy: { id: 'asc' } }),
  ]));

  it('starts round 2: not started, the same person asked anew, and the first round as it was', async () => {
    const { filingId } = await enter(w.as('ravi'), w.selA, own, 'FIRST', '2027-01-05');
    clock('2027-01-05 12:00');
    await filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything);
    const before = await old();
    clock('2027-01-06 10:00');
    await again();
    expect(await sel(w.selA)).toMatchObject({ round: 2, processStatus: 'NOT_STARTED', stoppedAt: null, assignedTo: w.who.ravi });
    expect(await shown()).toEqual({ dates: { actualDate: '2027-03-31', proposedDate: '2027-03-19', version: 1 }, holder: expect.objectContaining({ holding: true, accepted: false, answerBy: '2027-01-07T18:30:00.000Z' }), closing: null });
    expect((await savedHolders(w)).at(-1)).toBe('2027-01-06 10:00 ravi');
    expect(await old()).toBe(before);
    expect(await prisma.componentDeadline.count({ where: { selectionId: w.selA, closedAt: null } })).toBe(1);
    const history = await components.history(w.as('anand'), w.selA, true);
    expect(history.map(l => [l.kind, l.round]).filter(([k]) => k !== 'HOLDER_CHANGED')).toEqual([['NEW_ROUND', 2], ['CHECKED', 1], ['FILED', 1], ['GIVEN', 1]]);
    expect(history.find(l => l.kind === 'NEW_ROUND')).toMatchObject({ actualDate: '2027-03-31', proposedDate: '2027-03-19', source: 'Letter 2' });
  });
  it('a completed case is being processed again; the other component stays; the first completion is in the case history', async () => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    await stop(w.selB);
    await cases.complete(w.as('meera'), w.caseId);
    const { processCompletedAt } = await prisma.docCase.findUniqueOrThrow({ where: { id: w.caseId } });
    clock('2027-01-06 10:00');
    await again({}, w.selA, processOnly);
    expect(await prisma.docCase.findUniqueOrThrow({ where: { id: w.caseId } })).toMatchObject({ status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED', processCompletedAt: null, processCompletedBy: null });
    expect((await sel(w.selB)).stoppedAt).not.toBeNull();
    const event = await prisma.docCaseEvent.findFirstOrThrow({ where: { caseId: w.caseId, eventType: 'PROCESS_CASE_REOPENED' } });
    expect(event.payload).toEqual({ selectionId: w.selA, completedAt: processCompletedAt!.toISOString() });
    expect(await prisma.auditLog.count({ where: { tenantId: w.tenantId, eventType: 'PROCESS_CASE_REOPENED' } })).toBe(1);
    const [facts] = await caseFacts(prisma, w.tenantId, { cases: [w.caseId], leads: [] });
    expect(caseMoves(facts!.case, facts!.events).at(-1)).toMatchObject({ to: 'TRANSFERRED_TO_PROCESS' }); // the Overview counts it as in Process again
    expect(await refused(cases.complete(w.as('meera'), w.caseId))).toEqual([422, expect.stringContaining('still has 1 open component')]);
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-06');
    expect(await refused(cases.complete(w.as('meera'), w.caseId))).toBe('saved');
  });
  it('refused on an open component, on a closed case, with dates that do not fit, and to who may not see it', async () => {
    expect(await refused(again())).toEqual([422, 'This component is still open. Change its dates instead.']);
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    expect(await refused(again({ actualDate: '' }))).toEqual({ actualDate: 'Type the Actual Date.' });
    expect(await refused(again({ proposedDate: '2027-03-31' }))).toEqual({ proposedDate: 'The Proposed Date must be before the Actual Date.' });
    expect(await refused(again({ source: ' ' }))).toEqual({ source: 'Say where you read the Actual Date.' });
    expect(await refused(again({ round: undefined }))).toEqual([400, expect.any(String)]);
    expect(await refused(again({ round: 2 }))).toEqual([409, expect.any(String)]);
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'CLOSED', closedAt: new Date() } });
    expect(await refused(again())).toEqual([422, 'Open the case again first.']);
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE', closedAt: null } });
    expect(await refused(again({}, w.selA, processOnly))).toEqual([404, expect.any(String)]);
    expect((await sel(w.selA)).round).toBe(1);
  });
  it('not on a client in the Recycle Bin', async () => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    const { leadId } = await prisma.docCase.findUniqueOrThrow({ where: { id: w.caseId } });
    await prisma.lead.update({ where: { id: leadId }, data: { deletedAt: new Date() } });
    expect(await refused(again())).toEqual([422, 'Restore the client first.']);
    expect((await sel(w.selA)).round).toBe(1);
  });
  it('nothing of round 1 shows in round 2, and round 2 is filed and checked by itself', async () => {
    const { filingId } = await enter(w.as('ravi'), w.selA, own, 'WRONG', '2027-01-05');
    await filings.check(w.as('meera'), w.selA, { filingId, right: false, wrong: 'No such number' }, everything);
    await stop(w.selA);
    await again();
    expect((await shown()).closing).toBeNull();
    const next = await enter(w.as('ravi'), w.selA, own, 'RIGHT', '2027-01-05');
    expect(await refused(filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything))).toEqual([409, expect.any(String)]);
    await filings.check(w.as('meera'), w.selA, { filingId: next.filingId, right: true }, everything);
    expect((await shown()).closing).toMatchObject({ filed: { number: 'RIGHT' }, round: 2 });
    expect((await prisma.componentDeadlineEvent.findMany({ where: { selectionId: w.selA, round: 2, kind: { not: 'HOLDER_CHANGED' } }, orderBy: { createdAt: 'asc' } })).map(e => e.kind).sort()).toEqual(['CHECKED', 'FILED', 'NEW_ROUND']);
  });
  it('a stopped component that never had a date can start a round', async () => {
    await stop(w.selB);
    await again({}, w.selB);
    expect(await shown(w.selB)).toMatchObject({ dates: { actualDate: '2027-03-31' }, closing: null });
  });
  it('started by the person who does the work: they have it already', async () => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { assignedTo: w.who.meera } });
    await again();
    expect((await loadBoard(prisma, w.tenantId, [w.selA], { userId: w.who.meera, viewAll: true }))!.holders[w.selA]).toMatchObject({ holding: true, accepted: true, answerBy: null });
  });
  it('taken off after it was finished and chosen again: round 2, without dates', async () => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    const choose = (...ids: string[]) => docs.assignPolicies(w.as('anand'), w.caseId, { policies: [{ caseTypeId: w.caseType.id, componentIds: ids }] });
    await choose(w.compB.id);
    await choose(w.compA.id, w.compB.id);
    expect(await sel(w.selA)).toMatchObject({ round: 2, processStatus: 'NOT_STARTED', deletedAt: null });
    expect(await shown()).toMatchObject({ dates: undefined, closing: null });
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED' } });
    await components.assign(w.as('meera'), w.selA, w.who.ravi, NEXT);
    expect(await prisma.componentDeadline.findFirstOrThrow({ where: { selectionId: w.selA, closedAt: null } })).toMatchObject({ round: 2 });
    expect(await prisma.componentDeadlineEvent.count({ where: { selectionId: w.selA, kind: 'GIVEN', round: 2 } })).toBe(1);
  });
  it('a finished or stopped component is not assigned any more, alone or with others', async () => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    expect(await refused(components.assign(w.as('meera'), w.selA, w.who.priya))).toEqual([422, 'This component is finished.']);
    await stop(w.selB);
    expect(await refused(components.bulkAssign(w.as('meera'), w.caseId, [w.selB], w.who.priya, new Map([[w.selB, NEXT]])))).toEqual([422, 'This component is stopped.']);
  });
  it('two new rounds at the same moment: one wins', async () => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-05');
    const r = await Promise.all([refused(again()), refused(again({}, w.selA, everything, 'anand'))]);
    expect(r.filter(x => x === 'saved')).toHaveLength(1);
    expect(r.find(x => x !== 'saved')).toEqual([409, expect.any(String)]);
    expect((await sel(w.selA)).round).toBe(2);
  });
});

it('over the wire: staff 403, another firm 404, firm off 422; firm off a finished component is assigned as today', async () => {
  jest.useRealTimers();
  const [w, other, off] = [await seedWorld({ deadlinesSince: new Date() }), await seedWorld({ deadlinesSince: new Date() }), await seedWorld()], url = (id: string) => `/components/${id}/round`, body = { ...NEXT, round: 1 };
  expect((await post(url(w.selA), w.execA.token, body)).status).toBe(403);
  expect((await post(url(w.selA), other.manager.token, body)).status).toBe(404);
  expect((await post(url(off.selA), off.manager.token, body)).status).toBe(422);
  await prisma.docCasePolicyComponent.update({ where: { id: off.selA }, data: { processStatus: 'COMPLETED' } });
  expect((await post(`/components/${off.selA}/assign`, off.manager.token, { assigneeUserId: off.execA.user.id })).status).toBe(200);
}, 60_000);
