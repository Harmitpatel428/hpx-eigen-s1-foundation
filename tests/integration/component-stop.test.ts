/** "Will not be filed": one person asks, another agrees. Until then nothing changes. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { countOpen, loadBoard, loadHolds, loadStandIns } from '../../src/services/component-holder.service';
import { DeadlineCheckService } from '../../src/services/deadline-check.service';
import { ProcessHandoffService } from '../../src/services/process-handoff.service';
import { EXEC_PERMS, MANAGER_PERMS, mkUser, post, prisma, seedWorld, sel, startServer, stopServer, uid } from '../helpers/process-world';
import { clock, components, DATES, everything, January, january, own, savedHolders } from '../helpers/sample-january';
import { enter, fakeStore, filings } from '../helpers/file-store';

beforeAll(async () => { fakeStore(); await startServer(); }, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

const refused = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { const x = e as { httpStatus?: number; message: string; details?: { fields?: Record<string, string> } }; return x.details?.fields ?? [x.httpStatus, x.message]; }
  return 'saved';
};
const lines = async (w: { tenantId: string }) => prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, kind: { not: 'HOLDER_CHANGED' } }, orderBy: { createdAt: 'asc' } });
type Who = keyof January['who'];

describe('in January', () => {
  let w: January, names: Record<string, string>;
  beforeEach(async () => {
    w = await january();
    names = Object.fromEntries((await prisma.user.findMany({ where: { tenantId: w.tenantId } })).map(u => [u.id, u.email.split('@')[0]!]));
    clock('2027-01-04 10:00'); await components.assign(w.as('meera'), w.selA, w.who.ravi, DATES); clock('2027-01-05 11:00');
  }, 30_000);
  const ask = (who: Who = 'meera', id = w.selA, reason = 'The client withdrew') => filings.askToStop(w.as(who), id, { reason }, everything);
  const answer = (who: Who, stopId: string, agree: boolean, refusal?: string, id = w.selA) => filings.answerStop(w.as(who), id, { stopId, agree, refusal }, everything);
  const shown = async (who: Who = 'anand', id = w.selA) => {
    const b = (await loadBoard(prisma, w.tenantId, [id], { userId: w.who[who], viewAll: !['ravi', 'priya'].includes(who) }))!;
    return { holder: b.holders[id] ?? null, closing: b.closing[id] ?? null };
  };

  it('asking changes nothing: same state, same Holder, same time to answer', async () => {
    const before = await shown();
    const r = await ask();
    expect(r).toEqual({ stopId: expect.any(String), answererName: names[w.who.anand] });
    const after = await shown();
    expect(after.holder).toEqual(before.holder);
    expect(await sel(w.selA)).toMatchObject({ processStatus: 'NOT_STARTED', stoppedAt: null });
    expect(after.closing).toEqual({ stopAsked: { reason: 'The client withdrew', byName: names[w.who.meera], answererName: names[w.who.anand], myTurn: true } });
    expect((await shown('ravi')).closing).toEqual({ stopAsked: { reason: null, byName: names[w.who.meera], answererName: names[w.who.anand], myTurn: false } }); // a manager's own words are not for staff
    expect((await filings.closing(w.as('anand'), w.selA, undefined, everything)).stop).toEqual({ id: r.stopId, reason: 'The client withdrew', byName: names[w.who.meera], mine: false });
  });
  it('agreed: stopped, nobody holds it, both names and the reason in the history', async () => {
    const { stopId } = await ask();
    clock('2027-01-05 12:00');
    await answer('anand', stopId, true);
    expect((await sel(w.selA)).stoppedAt).toEqual(new Date());
    expect(await shown()).toEqual({ holder: null, closing: { stopped: { reason: 'The client withdrew', agreedByName: names[w.who.anand], late: false }, round: 1 } });
    expect((await shown('ravi')).closing).toEqual({ stopped: { reason: null, agreedByName: names[w.who.anand], late: false }, round: 1 }); // staff never read why
    expect((await savedHolders(w)).at(-1)).toBe('2027-01-05 12:00 null');
    expect((await lines(w)).map(l => [l.kind, w.nameOf(l.actorUserId)]).slice(1)).toEqual([['STOP_ASKED', 'meera'], ['STOP_AGREED', 'anand']]);
    expect((await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: { startsWith: 'COMPONENT_STOP' } }, orderBy: { createdAt: 'asc' } })).map(a => a.eventType)).toEqual(['COMPONENT_STOP_ASKED', 'COMPONENT_STOP_AGREED']);
  });
  it('who asked cannot agree, whoever they are', async () => {
    const { stopId } = await ask('kavita');
    expect(await refused(answer('kavita', stopId, true))).toEqual([403, expect.any(String)]);
    expect(await refused(answer('kavita', stopId, false, 'x'))).toEqual([403, expect.any(String)]);
    expect((await sel(w.selA)).stoppedAt).toBeNull();
  });
  it('a "no" needs a reason, keeps it open, and it can be asked again', async () => {
    const { stopId } = await ask();
    expect(await refused(answer('anand', stopId, false, ' '))).toEqual({ refusal: 'Say why first. The person who asked will read it.' });
    await answer('anand', stopId, false, 'They did not withdraw');
    expect(await shown()).toMatchObject({ holder: { holderName: expect.any(String) }, closing: null });
    expect((await lines(w)).at(-1)).toMatchObject({ kind: 'STOP_REFUSED', payload: { reason: 'They did not withdraw' } });
    expect(await refused(ask())).toBe('saved');
  });
  it('unanswered it goes up one person each office day', async () => {
    await ask('ravi');
    const at = async (when: string) => { clock(when); return (await shown()).closing!.stopAsked!.answererName; };
    clock('2027-01-19 10:00'); // Due soon by then, so silence may go above the Keeper
    await answer('anand', (await prisma.componentStop.findFirstOrThrow({ where: { tenantId: w.tenantId } })).id, false, 'Not yet');
    await ask('ravi');
    expect([await at('2027-01-19 11:00'), await at('2027-01-20 11:00'), await at('2027-01-21 11:00'), await at('2027-01-22 11:00'), await at('2027-01-25 11:00')]).toEqual([w.who.meera, w.who.meera, w.who.anand, w.who.sunita, w.who.kavita].map(id => names[id]));
  });
  it('asking to stop ends a request for more days; a filing ends a request to stop', async () => {
    await components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-22', reason: 'More time' });
    await ask();
    expect((await shown()).holder!.ask).toBeNull();
    await enter(w.as('ravi'), w.selA, own, 'N', '2027-01-05');
    expect((await shown()).closing).not.toHaveProperty('stopAsked');
    expect(await prisma.componentStop.findFirstOrThrow({ where: { tenantId: w.tenantId } })).toMatchObject({ answeredBy: null, endedAt: new Date() });
  });
  it('a second request, an old window, and a component that is filed, completed or stopped', async () => {
    const first = await ask();
    expect(await refused(ask('kavita'))).toEqual([409, expect.any(String)]);
    await answer('anand', first.stopId, false, 'No');
    expect(await refused(answer('sunita', first.stopId, true))).toEqual([409, expect.any(String)]);
    expect(await refused(ask('meera', w.selA, ' '))).toEqual({ reason: 'Say why it will not be filed.' });
    const { filingId } = await enter(w.as('ravi'), w.selA, own, 'N', '2027-01-05');
    expect(await refused(ask())).toEqual([422, 'This component is filed. Check the filing first.']);
    await filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything);
    expect(await refused(ask())).toEqual([422, 'This component is finished.']);
    const { stopId } = await ask('meera', w.selB);
    await answer('anand', stopId, true, undefined, w.selB);
    expect(await refused(ask('meera', w.selB))).toEqual([422, 'This component is stopped.']);
    expect(await refused(enter(w.as('meera'), w.selB, everything, 'N', '2027-01-05'))).toEqual([422, 'This component is stopped.']);
    expect(await refused(components.transition(w.as('meera'), w.selB, 'start', true))).toEqual([422, 'This component is stopped.']);
  });
  it('stopped after its Actual Date it still says so; an undated one can be stopped too', async () => {
    clock('2027-02-01 10:00');
    await answer('anand', (await ask()).stopId, true);
    expect((await shown()).closing!.stopped!.late).toBe(true);
    await answer('anand', (await ask('meera', w.selB)).stopId, true, undefined, w.selB);
    expect((await shown('anand', w.selB)).closing!.stopped!.late).toBe(false);
  });
  it('two answers at the same moment: one wins', async () => {
    const { stopId } = await ask(), r = await Promise.all([refused(answer('anand', stopId, true)), refused(answer('sunita', stopId, false, 'No'))]);
    expect(r.filter(x => x === 'saved')).toHaveLength(1);
    expect(r.find(x => x !== 'saved')).toEqual([409, expect.any(String)]);
    expect((await lines(w)).filter(l => ['STOP_AGREED', 'STOP_REFUSED'].includes(l.kind))).toHaveLength(1);
  });
  it('a stopped component is on no list of open work, and both counts agree', async () => {
    await answer('anand', (await ask()).stopId, true);
    const s = (await loadStandIns(prisma, w.tenantId))!, open = await loadHolds(prisma, w.tenantId, s, 'ALL', new Date());
    expect(open.map(r => r.id)).toEqual([w.selB]);
    expect(await countOpen(prisma, w.tenantId)).toBe(1);
    const list = await new DeadlineCheckService(prisma).list(w.as('anand'), { list: 'decide', page: 1, documentation: true });
    expect(list).toMatchObject({ complete: true, counts: { open: 1 } });
    expect(list.lines.map(l => l.selectionId)).toEqual([w.selB]);
    const queue = await new ProcessHandoffService(prisma).listCasesForProcess(w.as('anand'), { page: 1, pageSize: 10 });
    expect(JSON.stringify(queue)).toContain('Comp B');
    expect(JSON.stringify(queue)).not.toContain('Comp A');
  });
});

describe('over the wire', () => {
  jest.setTimeout(60_000);
  it('without the right 403, another firm 404, firm off 422', async () => {
    jest.useRealTimers();
    const [w, other, off] = [await seedWorld({ deadlinesSince: new Date() }), await seedWorld({ deadlinesSince: new Date() }), await seedWorld()];
    const url = (id: string, p = '') => `/components/${id}/stop${p}`, viewer = await mkUser(w.tenantId, MANAGER_PERMS.filter(p => p !== 'process:case:complete')), narrow = await mkUser(w.tenantId, [...EXEC_PERMS, 'process:case:complete']);
    expect((await post(url(w.selA), w.execA.token, { reason: 'x' })).status).toBe(403);
    expect((await post(url(w.selA), other.manager.token, { reason: 'x' })).status).toBe(404);
    const asked = await post(url(w.selA), w.manager.token, { reason: 'x' }), body = { stopId: asked.body.data.stopId, agree: true };
    expect(asked.status).toBe(200);
    for (const t of [w.execA.token, viewer.token, narrow.token]) expect((await post(url(w.selA, '/answer'), t, body)).status).toBe(403);
    expect((await post(url(w.selA, '/answer'), other.manager.token, body)).status).toBe(404);
    expect((await post(url(w.selB, '/answer'), w.keeper.token, body)).status).toBe(404); // the request of another component
    for (const bad of [{}, { ...body, agree: 'yes' }, { ...body, stopId: 'x' }]) expect((await post(url(w.selA, '/answer'), w.keeper.token, bad)).status).toBe(400);
    expect((await post(url(w.selA, '/answer'), w.keeper.token, body)).status).toBe(200);
    expect((await post(url(off.selA), off.manager.token, { reason: 'x' })).status).toBe(422);
    expect((await post(url(off.selA, '/answer'), off.manager.token, { stopId: uid(), agree: true })).status).toBe(422);
  });
});
