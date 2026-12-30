/** The release before statuses ran for a while: what it did is found, added to the history, and only added. */
import { describe, it, beforeAll, beforeEach, afterAll, expect } from '@jest/globals';
import { repairStatuses } from '../../scripts/repair-component-statuses';
import { extras } from '../../src/services/component-holder.service';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { today } from '../../src/domain/billing';
import { toKey } from '../../src/services/case-planning.dates';
import { assignUrl, post, prisma, seedWorld, sel, startServer, stopServer } from '../helpers/process-world';

const day = (n: number) => toKey(new Date(today().getTime() + n * 86_400_000));
let w: Awaited<ReturnType<typeof seedWorld>>, ids: string[];
beforeAll(startServer, 60_000);
afterAll(async () => { extras.on = true; await stopServer(); }, 60_000);
beforeEach(async () => {
  extras.on = false; w = await seedWorld();
  await prisma.$transaction(tx => ensureDefaultStatusList(tx, w.tenantId));
  ids = (await prisma.componentStatus.findMany({ where: { tenantId: w.tenantId }, orderBy: { displayOrder: 'asc' } })).map(s => s.id);
  await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id, dates: { proposedDate: day(-3), actualDate: day(2) } });
}, 30_000);

const choose = async (n: number, end?: 'NEXT' | 'FINAL') => expect((await post(`/components/${w.selA}/status`, w.execA.token, { statusId: ids[n - 1], leadsTo: ids[(end === 'NEXT' ? 14 : n) - 1], version: (await sel(w.selA)).statusVersion, ...(end && { end }) })).status).toBe(200);
const act = async (a: string) => expect((await post(`/components/${w.selA}/${a}`, w.execA.token)).status).toBe(200);
const lines = async () => (await prisma.componentStatusEvent.findMany({ where: { selectionId: w.selA }, orderBy: [{ version: 'asc' }, { step: 'asc' }] }));
/** What the old release writes: the component and its case event, nothing else. */
const old = async (from: 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED', to: 'IN_PROGRESS' | 'COMPLETED') => {
  await new Promise(r => setTimeout(r, 5));
  await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: to, statusChangedAt: new Date() } });
  await prisma.docCaseEvent.create({ data: { tenantId: w.tenantId, caseId: w.caseId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED', actorUserId: w.execB.user.id, payload: { selectionId: w.selA, from, to } } });
};
const chosenAgain = async (dated: boolean) => {
  await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: 'NOT_STARTED', statusChangedAt: null, assignedTo: null, assignedAt: null, ...(dated && { round: { increment: 1 } }) } });
  await prisma.auditLog.create({ data: { tenantId: w.tenantId, eventType: 'DOC_CASE_POLICY_ASSIGNMENT_UPDATED', entityType: 'DocCase', entityId: w.caseId, actorUserId: w.manager.user.id, operation: 'UPDATE', payload: {}, currentHash: `${Date.now()}`.padStart(64, '0') } });
};

const cases: [string, () => Promise<void>, string[], { statusId: number | null; cycle: number }][] = [
  ['completed', async () => { await choose(3); await old('IN_PROGRESS', 'COMPLETED'); }, ['COMPLETED'], { statusId: 3, cycle: 1 }],
  ['reopened after Mark complete: the status stays', async () => { await choose(3); await act('complete'); await old('COMPLETED', 'IN_PROGRESS'); }, ['REOPENED'], { statusId: 3, cycle: 1 }],
  ['reopened after a final claim: the status before it returns', async () => { await choose(17); await choose(20, 'FINAL'); await old('COMPLETED', 'IN_PROGRESS'); }, ['REOPENED'], { statusId: 17, cycle: 1 }],
  ['reopened and completed again: the new result counts', async () => { await choose(3); await act('complete'); await old('COMPLETED', 'IN_PROGRESS'); await old('IN_PROGRESS', 'COMPLETED'); }, ['REOPENED', 'COMPLETED'], { statusId: 3, cycle: 1 }],
  ['chosen again, with dates: round went up', async () => { await choose(20, 'NEXT'); await chosenAgain(true); }, ['RESET'], { statusId: null, cycle: 1 }],
  ['chosen again without dates: Not started although the history shows a status', async () => { await choose(3); await chosenAgain(false); }, ['RESET'], { statusId: null, cycle: 1 }],
  ['chosen again and started', async () => { await choose(3); await chosenAgain(false); await old('NOT_STARTED', 'IN_PROGRESS'); }, ['RESET'], { statusId: null, cycle: 1 }],
  ['chosen again, started and completed', async () => { await choose(3); await chosenAgain(true); await old('NOT_STARTED', 'IN_PROGRESS'); await old('IN_PROGRESS', 'COMPLETED'); }, ['RESET', 'COMPLETED'], { statusId: null, cycle: 1 }],
];
describe('done by the old release', () => {
  it.each(cases)('%s', async (_n, by, kinds, then) => {
    await by();
    const was = await lines(), row = await sel(w.selA);
    const looked = await repairStatuses(prisma, false, w.tenantId);
    expect(looked).toEqual([{ selectionId: w.selA, caseId: w.caseId, does: kinds }]);
    expect([await lines(), await sel(w.selA)]).toEqual([was, row]); // looking changes nothing
    expect(await repairStatuses(prisma, true, w.tenantId)).toEqual(looked);
    const now = await lines(), after = await sel(w.selA), added = now.slice(was.length);
    expect(now.slice(0, was.length)).toEqual(was);
    expect(await prisma.auditLog.count({ where: { entityId: w.selA, eventType: 'COMPONENT_STATUS_HISTORY_REPAIRED' } })).toBe(1);
    expect(added.map(l => l.kind)).toEqual(kinds);
    expect(added.every(l => l.recordedLater)).toBe(true);
    expect([after.statusId, after.claimCycle, after.statusVersion]).toEqual([then.statusId && ids[then.statusId - 1], then.cycle, row.statusVersion + 1]);
    if (kinds.includes('COMPLETED')) expect(added.at(-1)).toMatchObject({ endedOn: today(), createdAt: row.statusChangedAt, actorUserId: w.execB.user.id, daysLate: 3 });
    expect(await repairStatuses(prisma, true, w.tenantId)).toEqual([]); // a second run finds nothing
  });
});

it('nothing is found after ordinary work of the present release', async () => {
  for (const step of [() => choose(9 - 6), () => act('complete'), () => act('reopen'), () => choose(20, 'NEXT')]) { await step(); expect(await repairStatuses(prisma, false, w.tenantId)).toEqual([]); }
  expect((await post(`/components/${w.selA}/status/reverse`, w.manager.token, { version: (await sel(w.selA)).statusVersion, reason: 'Wrong click' })).status).toBe(200);
  expect(await repairStatuses(prisma, false, w.tenantId)).toEqual([]);
  await choose(17); await choose(20, 'FINAL'); await act('reopen');
  expect(await repairStatuses(prisma, false, w.tenantId)).toEqual([]);
});

it('dates changed after the completion do not change how late it was', async () => {
  await choose(3); await old('IN_PROGRESS', 'COMPLETED'); await new Promise(r => setTimeout(r, 5));
  expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id, dates: { proposedDate: day(8), actualDate: day(9) } })).status).toBe(200);
  await repairStatuses(prisma, true, w.tenantId);
  expect((await lines()).at(-1)).toMatchObject({ kind: 'COMPLETED', daysLate: 3, recordedLater: true });
});

it('what it cannot explain goes to a person, and is left alone', async () => {
  await choose(3); await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { claimCycle: 4 } });
  const row = await sel(w.selA);
  expect(await repairStatuses(prisma, true, w.tenantId)).toEqual([{ selectionId: w.selA, caseId: w.caseId, person: 'It says claim cycle 4, its history 1.' }]);
  expect(await sel(w.selA)).toEqual(row);
});
