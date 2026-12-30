/** Changing a component's status: automatic moves, claim cycles, finishing, reopening, reversing, and who may. */
import { describe, it, beforeAll, beforeEach, afterAll, expect } from '@jest/globals';
import { extras } from '../../src/services/component-holder.service';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { DocumentationService } from '../../src/services/documentation.service';
import { today } from '../../src/domain/billing';
import { toKey } from '../../src/services/case-planning.dates';
import { assignUrl, call, get, mkUser, post, prisma, seedWorld, sel, startServer, stopServer, uid } from '../helpers/process-world';

const day = (n: number) => toKey(new Date(today().getTime() + n * 86_400_000));
async function world() {
  const w = await seedWorld();
  await prisma.$transaction(tx => ensureDefaultStatusList(tx, w.tenantId));
  await prisma.tenantSettings.create({ data: { tenantId: w.tenantId, caseOperationsEngineEnabled: true } });
  const list = await prisma.componentStatusList.findFirstOrThrow({ where: { tenantId: w.tenantId }, include: { statuses: { orderBy: { displayOrder: 'asc' } } } });
  const id = (n: number) => list.statuses[n - 1].id, no = (sid: string | null) => (sid ? list.statuses.findIndex(s => s.id === sid) + 1 : null);
  const give = (proposed: number | null, who = w.execA.user.id, token = w.manager.token) =>
    post(assignUrl(w.selA), token, { assigneeUserId: who, ...(proposed !== null && { dates: { proposedDate: day(proposed), actualDate: day(proposed + 5) } }) });
  const choose = async (n: number, over: Record<string, unknown> = {}, token = w.execA.token) => {
    const goes: Record<number, number> = { 9: 6, 19: 16, 20: 14 };
    return post(`/components/${w.selA}/status`, token, { statusId: id(n), leadsTo: id(over.end === 'FINAL' ? n : goes[n] ?? n), version: (await sel(w.selA)).statusVersion, ...over });
  };
  const act = (a: string, token = w.execA.token, body?: object) => post(`/components/${w.selA}/${a}`, token, body);
  const reverse = async (reason: unknown = 'Wrong click', token = w.manager.token) => act('status/reverse', token, { version: (await sel(w.selA)).statusVersion, reason });
  const now = async () => { const s = await sel(w.selA); return { st: no(s.statusId), cycle: s.claimCycle, round: s.round, work: s.processStatus }; };
  const events = async () => (await prisma.componentStatusEvent.findMany({ where: { selectionId: w.selA }, orderBy: [{ version: 'asc' }, { step: 'asc' }] })).map(e => [e.kind, no(e.fromStatusId), no(e.toStatusId), e.claimCycle, e.daysLate]);
  const dates = async () => { const d = await prisma.componentDeadline.findFirst({ where: { selectionId: w.selA, closedAt: null } }); return d && [toKey(d.proposedDate!), d.round]; };
  return { ...w, list, id, give, choose, act, reverse, now, events, dates };
}
type W = Awaited<ReturnType<typeof world>>;
let w: W;
beforeAll(startServer, 60_000);
beforeEach(async () => { extras.on = false; w = await world(); await w.give(-3); }, 30_000);
afterAll(async () => { extras.on = true; await stopServer(); }, 60_000);

const nothingChanges = async (x: W, act: () => Promise<{ status: number }>, status: number) => {
  const before = [await sel(x.selA), await x.events(), await x.dates()];
  expect((await act()).status).toBe(status);
  expect([await sel(x.selA), await x.events(), await x.dates()]).toEqual(before);
};

describe('choosing', () => {
  it('the first choice does what Start does; a later one leaves the day work began', async () => {
    const r = await w.choose(1);
    expect([r.status, r.body.data]).toEqual([200, expect.objectContaining({ status: { name: 'Registration in Process', stage: 'APPLICATION' }, usualNext: 'Common incentive in process', canChangeStatus: true })]);
    const first = await sel(w.selA);
    expect(first.processStatus).toBe('IN_PROGRESS');
    expect(await prisma.auditLog.count({ where: { entityId: w.selA, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' } })).toBe(1);
    expect(await prisma.docCaseEvent.findMany({ where: { caseId: w.caseId, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' }, select: { payload: true }, orderBy: { createdAt: 'asc' } }))
      .toEqual(expect.arrayContaining([{ payload: { selectionId: w.selA, from: 'NOT_STARTED', to: 'IN_PROGRESS', action: 'start' } }]));
    await w.choose(3);
    expect((await sel(w.selA)).statusChangedAt).toEqual(first.statusChangedAt);
    // the Start button of an old tab leaves the same
    await post(assignUrl(w.selB), w.manager.token, { assigneeUserId: w.execA.user.id, dates: { proposedDate: day(1), actualDate: day(2) } });
    expect((await post(`/components/${w.selB}/start`, w.execA.token)).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { entityId: w.selB, eventType: 'PROCESS_COMPONENT_STATUS_CHANGED' } })).toBe(1);
  });

  it.each([[9, 6, 1, 1], [19, 16, 1, 1]])('%i moves on to %i by itself, both steps written', async (from, to, cycle, round) => {
    await w.choose(from);
    expect(await w.now()).toEqual({ st: to, cycle, round, work: 'IN_PROGRESS' });
    expect(await w.events()).toEqual([['SELECTED', null, from, 1, null], ['AUTOMATIC', from, to, 1, null]]);
  });

  it('refuses the same status, another firm’s, an archived one, one of an old list, and one that now leads elsewhere', async () => {
    await w.choose(3);
    const other = await world();
    await nothingChanges(w, () => w.choose(3), 422);
    await nothingChanges(w, () => w.choose(1, { statusId: other.id(1), leadsTo: other.id(1) }), 404);
    await nothingChanges(w, () => w.choose(1, { statusId: 'x' }), 400);
    await nothingChanges(w, () => w.choose(1, { version: '1' }), 400);
    await nothingChanges(w, () => w.choose(9, { leadsTo: w.id(9) }), 409);
    await prisma.componentStatus.update({ where: { id: w.id(2) }, data: { archivedAt: new Date() } });
    await nothingChanges(w, () => w.choose(2), 409);
    const second = await prisma.componentStatusList.create({ data: { tenantId: w.tenantId, name: 'New', statuses: { create: { stage: 'CLAIM', name: 'Paid', displayOrder: 1 } } }, include: { statuses: true } });
    await prisma.caseTypeComponent.update({ where: { id: w.compA.id }, data: { statusListId: second.id } });
    await nothingChanges(w, () => w.choose(5), 409);
    const seen = (await get(`/components/${w.selA}`, w.execA.token)).body.data;
    expect([seen.status, seen.usualNext]).toEqual([{ name: 'Application in process', stage: 'APPLICATION', oldList: true }, 'Paid']);
    expect((await w.choose(1, { statusId: second.statuses[0].id, leadsTo: second.statuses[0].id })).body.data.status).toEqual({ name: 'Paid', stage: 'CLAIM' });
  });

  it('two saves at once, or a double click: one wins, one history', async () => {
    const version = (await sel(w.selA)).statusVersion, r = await Promise.all([w.choose(1, { version }), w.choose(2, { version }), w.choose(1, { version })]);
    expect(r.map(x => x.status).sort()).toEqual([200, 409, 409]);
    expect(await w.events()).toHaveLength(1);
  });

  it.each<[string, (x: W) => Promise<{ status: number }>]>([
    ['Mark complete', async x => { await x.act('complete'); return x.act('reopen'); }], ['reassigning', x => x.give(null, x.execB.user.id)], ['new dates', x => x.give(4)],
    ['bulk assigning', x => post(`/cases/${x.caseId}/components/bulk-assign`, x.manager.token, { selectionIds: [x.selA], assigneeUserId: x.execB.user.id })],
    ['another status', x => x.choose(2)],
  ])('after %s an old window cannot save', async (_n, change) => {
    await w.choose(1);
    const version = (await sel(w.selA)).statusVersion;
    expect((await change(w)).status).toBe(200);
    await nothingChanges(w, () => w.choose(5, { version }, w.manager.token), 409);
  });
});

describe('claim cycles', () => {
  it('needs the confirmation; then writes the result, closes the dates and waits for new ones', async () => {
    await w.choose(17);
    await nothingChanges(w, () => w.choose(20), 422);
    await nothingChanges(w, () => w.choose(18, { end: 'NEXT' }), 409);
    expect((await w.choose(20, { end: 'NEXT' })).status).toBe(200);
    expect(await w.now()).toEqual({ st: 14, cycle: 2, round: 2, work: 'IN_PROGRESS' });
    expect(await w.events()).toEqual([['SELECTED', null, 17, 1, null], ['SELECTED', 17, 20, 1, null], ['CYCLE_ENDED', null, 20, 1, 3], ['AUTOMATIC', 20, 14, 2, null]]);
    expect(await w.dates()).toBeNull();
    // new dates later do not touch the written result
    expect((await w.give(9)).status).toBe(200);
    expect(await w.dates()).toEqual([day(9), 2]);
    expect((await w.events())[2]).toEqual(['CYCLE_ENDED', null, 20, 1, 3]);
  });

  it.each([[0, 0], [2, 0], [null, null]])('Proposed Date in %j days: written as %j days late', async (left, late) => {
    if (left === null) await prisma.componentDeadline.updateMany({ where: { selectionId: w.selA }, data: { closedAt: new Date() } }); else await w.give(left);
    await w.choose(20, { end: 'NEXT' });
    expect((await w.events()).find(e => e[0] === 'CYCLE_ENDED')![4]).toBe(late);
  });

  it('the final claim completes it on that status; Reopen goes back to the status before', async () => {
    await w.choose(17);
    await w.choose(20, { end: 'FINAL' });
    expect(await w.now()).toEqual({ st: 20, cycle: 1, round: 1, work: 'COMPLETED' });
    expect((await w.events()).slice(1)).toEqual([['SELECTED', 17, 20, 1, null], ['COMPLETED', null, 20, 1, 3]]);
    // the result stays, whatever is typed later
    await w.give(30);
    const result = { on: day(0), proposedDate: day(-3), actualDate: day(2), daysLate: 3 };
    expect((await get(`/components/${w.selA}`, w.execA.token)).body.data).toMatchObject({ result, status: { name: 'Subsidy Claim Approved' } });
    expect((await get('/components/mine', w.execA.token)).body.data[0]).toMatchObject({ result });
    await nothingChanges(w, () => w.choose(1), 422);
    await nothingChanges(w, () => w.reverse(), 422);
    expect((await w.act('reopen')).status).toBe(200);
    expect(await w.now()).toEqual({ st: 17, cycle: 1, round: 1, work: 'IN_PROGRESS' });
  });
});

describe('reversing a cycle start', () => {
  it('brings back cycle, status and dates; keeps every old line; once each; and it can start again', async () => {
    await w.choose(17); await w.choose(20, { end: 'NEXT' }); await w.give(20); await w.choose(15);
    const before = await w.events(), shown = (await get(`/components/${w.selA}/statuses`, w.manager.token)).body.data;
    expect(shown.reverse).toEqual({ claimCycle: 1, status: 'Claim Query Raised By Department', proposedDate: day(-3), actualDate: day(2), since: ['Claim Submitted'] });
    for (const reason of [undefined, '', '   ', 'x'.repeat(301), 7]) await nothingChanges(w, () => w.reverse(reason === undefined ? null : reason), 400);
    await nothingChanges(w, () => w.reverse('No', w.execA.token), 403);
    const r = await w.reverse();
    expect([r.status, r.body.data.claimCycle ?? 1]).toEqual([200, 1]);
    expect(await w.now()).toEqual({ st: 17, cycle: 1, round: 3, work: 'IN_PROGRESS' });
    expect(await w.dates()).toEqual([day(-3), 3]);
    expect(await w.events()).toEqual([...before, ['CYCLE_REVERSED', 15, 17, 1, null]]);
    await nothingChanges(w, () => w.reverse(), 422);
    await w.choose(20, { end: 'NEXT' });
    expect(await w.now()).toEqual({ st: 14, cycle: 2, round: 4, work: 'IN_PROGRESS' });
    expect((await w.give(8)).status).toBe(200);
    const h = (await get(`/components/${w.selA}/history`, w.manager.token)).body.data as { kind: string; reversed?: boolean; reason?: string; claimCycle: number }[];
    expect(h.filter(l => l.reversed).map(l => l.kind)).toEqual(['STATUS_AUTOMATIC', 'STATUS_CYCLE_ENDED', 'STATUS_SELECTED']);
    expect(h.find(l => l.kind === 'STATUS_CYCLE_REVERSED')!.reason).toBe('Wrong click');
  });
  it('another firm, staff and a manager without view-all cannot', async () => {
    await w.choose(20, { end: 'NEXT' });
    const other = await world(), half = await mkUser(w.tenantId, ['process:view', 'process:assign', 'process:assignable']);
    await nothingChanges(w, () => w.reverse('x', other.manager.token), 404);
    await nothingChanges(w, () => w.reverse('x', half.token), 403);
    expect((await get(`/components/${w.selA}/statuses`, w.execA.token)).body.data.reverse).toBeUndefined();
  });
});

describe('completing and reopening', () => {
  it('Mark complete keeps the status and writes the result; Reopen keeps it too', async () => {
    await w.choose(5); await w.act('complete'); await w.act('reopen');
    expect(await w.now()).toEqual({ st: 5, cycle: 1, round: 1, work: 'IN_PROGRESS' });
    expect((await w.events()).slice(1)).toEqual([['COMPLETED', null, 5, 1, 3], ['REOPENED', 5, 5, 1, null]]);
  });
  it('an automatic move into a finishing status completes; Reopen goes back before the choice, also to Not set', async () => {
    await prisma.componentStatus.update({ where: { id: w.id(13) }, data: { finishes: true } });
    await prisma.componentStatus.update({ where: { id: w.id(12) }, data: { autoNextId: w.id(13) } });
    await w.choose(12, { leadsTo: w.id(13), completes: true });
    expect(await w.now()).toEqual({ st: 13, cycle: 1, round: 1, work: 'COMPLETED' });
    await w.act('reopen');
    expect(await w.now()).toEqual({ st: null, cycle: 1, round: 1, work: 'IN_PROGRESS' });
  });
  it('a blocked document stops nothing', async () => {
    await prisma.docCaseDocument.update({ where: { id: w.reqAOnly }, data: { processRequirementStatus: 'BLOCKED' } });
    expect((await get(`/components/${w.selA}/statuses`, w.execA.token)).body.data.missing).toBe(2);
    expect((await w.choose(1)).status).toBe(200);
    expect((await w.act('complete')).status).toBe(200);
  });
  it('completed before there was a history: worked out from the day it was completed', async () => {
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: 'COMPLETED', statusChangedAt: new Date(Date.now() - 86_400_000) } });
    expect((await get(`/components/${w.selA}`, w.execA.token)).body.data.result).toMatchObject({ on: day(-1), daysLate: 2 });
  });
});

describe('taken off the case and chosen again', () => {
  const choosePolicy = (ids: string[]) => new DocumentationService(prisma).assignPolicies({ tenantId: w.tenantId, userId: w.manager.user.id }, w.caseId, { policies: [{ caseTypeId: w.caseType.id, componentIds: ids }] });
  it('keeps the status while off; chosen again it starts from nothing, with a line; reassigning never does', async () => {
    await w.choose(17); await w.choose(20, { end: 'NEXT' });
    await w.give(3, w.execB.user.id);
    expect((await w.now()).st).toBe(14);
    const back = (status: 'RETURNED_TO_DOCUMENTATION' | 'TRANSFERRED_TO_PROCESS') => prisma.docCase.update({ where: { id: w.caseId }, data: { status } });
    await back('RETURNED_TO_DOCUMENTATION'); // policies are only chosen in Documentation
    await choosePolicy([w.compB.id]);
    expect((await sel(w.selA)).statusId).toBe(w.id(14));
    await choosePolicy([w.compA.id, w.compB.id]);
    await back('TRANSFERRED_TO_PROCESS');
    expect(await w.now()).toEqual({ st: null, cycle: 1, round: 3, work: 'NOT_STARTED' });
    expect((await w.events()).at(-1)).toEqual(['RESET', 14, null, 2, null]);
    await w.give(5);
    await nothingChanges(w, () => w.reverse(), 422); // what came before the reset is over
    expect((await w.choose(1)).status).toBe(200);
  });
});

describe('who may, and when', () => {
  const urls = (x: W) => [`/components/${x.selA}/statuses`, `/components/${x.selA}/history`];
  it('its assignee and managers; nobody else, no other firm, no other department', async () => {
    const other = await world(), docs = await mkUser(w.tenantId, ['doc:view', 'doc:edit', 'doc:case:view-all']);
    for (const [token, status] of [[w.execB.token, 404], [other.manager.token, 404], [other.execA.token, 404], [docs.token, 403], ['', 401]] as const) {
      await nothingChanges(w, () => w.choose(1, {}, token as string), status);
      expect((await get(urls(w)[0], token)).status).toBe(status);
      expect((await get(urls(w)[1], token)).status).toBe(status === 404 && token !== other.manager.token ? 403 : status);
    }
    expect((await get(urls(w)[1], w.execA.token)).status).toBe(403);
    expect((await w.choose(1, {}, w.manager.token)).status).toBe(200);
    expect((await post(`/components/${uid()}/status`, w.manager.token, { statusId: w.id(1), leadsTo: w.id(1), version: 1 })).status).toBe(404);
  });
  it('not on a finished case, not while the old deadline rules are on, not without a list', async () => {
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'COMPLETED' } });
    await nothingChanges(w, () => w.choose(1), 422);
    expect((await get(`/components/${w.selA}`, w.execA.token)).body.data.canChangeStatus).toBeUndefined();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'ACCEPTED' } });
    extras.on = true;
    await nothingChanges(w, () => w.choose(1), 422);
    expect((await get(`/components/${w.selA}`, w.execA.token)).body.data.canChangeStatus).toBeUndefined();
    extras.on = false;
    const bare = await seedWorld();
    await post(assignUrl(bare.selA), bare.manager.token, { assigneeUserId: bare.execA.user.id, dates: { proposedDate: day(1), actualDate: day(2) } });
    expect((await get('/components/mine', bare.execA.token)).body.data[0]).toMatchObject({ status: null });
    expect((await post(`/components/${bare.selA}/start`, bare.execA.token)).status).toBe(200);
  });
  it('an admin who changes the list at the same moment never leaves a half-saved status', async () => {
    const admin = await mkUser(w.tenantId, ['case-type:view', 'case-type:manage']);
    await Promise.all([w.choose(1), call('PATCH', `/component-statuses/lists/${w.list.id}/statuses/${w.id(1)}`, admin.token, { archived: true })]);
    const s = await w.now(), e = await w.events();
    expect(s.st === 1 ? e : [null, ...e]).toHaveLength(1);
  });
});

describe('what the page showed is no longer so', () => {
  const shown = async () => { const d = await prisma.componentDeadline.findFirst({ where: { selectionId: w.selA, closedAt: null } }); return { proposedDate: d?.proposedDate ? toKey(d.proposedDate) : null, actualDate: d ? toKey(d.actualDate) : null }; };
  const setDates = (onlyDates: unknown, to: string, n = 1) => post(assignUrl(w.selA), w.manager.token, { assigneeUserId: to, dates: { proposedDate: day(n), actualDate: day(n + 5) }, onlyDates });

  it('dates saved from an old window never give the component back, nor overwrite newer dates', async () => {
    const old = await shown();
    await w.give(-3, w.execB.user.id); // another manager reassigned it
    await nothingChanges(w, () => setDates(old, w.execA.user.id), 409);
    expect((await sel(w.selA)).assignedTo).toBe(w.execB.user.id);
    expect((await setDates(old, w.execB.user.id, 2)).status).toBe(200);
    await nothingChanges(w, () => setDates(old, w.execB.user.id, 9), 409); // somebody typed dates meanwhile
    await nothingChanges(w, () => setDates('x', w.execB.user.id), 400);
  });
  it('dates can be changed while the person may no longer be given components', async () => {
    await prisma.userRole.deleteMany({ where: { userId: w.execA.user.id } });
    expect((await w.give(4)).status).toBeGreaterThanOrEqual(400);
    expect((await setDates(await shown(), w.execA.user.id, 4)).status).toBe(200);
    expect((await sel(w.selA)).assignedTo).toBe(w.execA.user.id);
  });
  it('a status that began to complete the component is refused until the page says so', async () => {
    await prisma.componentStatus.update({ where: { id: w.id(5) }, data: { finishes: true } });
    await nothingChanges(w, () => w.choose(5), 409);
    expect((await w.choose(5, { completes: true })).status).toBe(200);
    expect((await sel(w.selA)).processStatus).toBe('COMPLETED');
  });
  it('Mark complete from an old window is refused; an old tab without a version still works', async () => {
    await w.choose(3); const { statusVersion } = await sel(w.selA); await w.choose(4);
    await nothingChanges(w, () => w.act('complete', w.execA.token, { version: statusVersion }), 409);
    await nothingChanges(w, () => w.act('complete', w.execA.token, { version: 'x' }), 400);
    expect((await w.act('complete')).status).toBe(200);
  });
  it('another list given while the choice waits: the old status is refused', async () => {
    const second = await prisma.componentStatusList.create({ data: { tenantId: w.tenantId, name: 'New', statuses: { create: { stage: 'CLAIM', name: 'Paid', displayOrder: 1 } } } });
    let waiting!: Promise<{ status: number }>;
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "ComponentStatusList" WHERE "tenantId" = ${w.tenantId}::uuid ORDER BY id FOR UPDATE`;
      waiting = w.choose(3); await new Promise(r => setTimeout(r, 700)); // it now waits for the lists
      await tx.caseTypeComponent.update({ where: { id: w.compA.id }, data: { statusListId: second.id } });
    }, { timeout: 10_000 });
    expect((await waiting).status).toBe(409);
    expect((await sel(w.selA)).statusId).toBeNull();
  }, 15_000);
});
