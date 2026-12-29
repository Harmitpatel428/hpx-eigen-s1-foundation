/** The answers: "I have it", a next step, more days, a no with its reason, and the first dates while still in Documentation. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { today as indiaToday } from '../../src/domain/billing';
import { holdViews } from '../../src/services/component-holder.service';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { assignUrl, MANAGER_PERMS, mkUser, patch, post, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';
import { clock, components, DATES, everything, January, january, own, savedHolders } from '../helpers/sample-january';

beforeAll(startServer, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

const view = async (w: January, reader: keyof January['who'] = 'anand') => (await holdViews(prisma, w.tenantId, [w.selA], { userId: w.who[reader], viewAll: reader !== 'ravi' && reader !== 'priya' }))[w.selA]!;
const kinds = async (w: { tenantId: string }) => (await prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, kind: { not: 'HOLDER_CHANGED' } }, orderBy: { createdAt: 'asc' } })).map(e => e.kind);
const holder = async (w: January) => w.nameOf((await prisma.componentHold.findFirstOrThrow({ where: { tenantId: w.tenantId, selectionId: w.selA } })).holderId);
const fields = (e: unknown) => (e as { details?: { fields?: Record<string, string> } }).details?.fields;
const refused = async (p: Promise<unknown>) => { try { await p; } catch (e) { return fields(e) ?? (e as { httpStatus?: number }).httpStatus; } return 'saved'; };

describe('in January', () => {
  let w: January;
  beforeEach(async () => { w = await january(); clock('2027-01-04 10:00'); await components.assign(w.as('meera'), w.selA, w.who.ravi, DATES); }, 30_000);

  it('"I have it" ends the ask; twice is harmless', async () => {
    clock('2027-01-05 11:00');
    expect(await components.accept(w.as('ravi'), w.selA)).toMatchObject({ holding: true, accepted: true, answerBy: null });
    expect(await components.accept(w.as('ravi'), w.selA)).toMatchObject({ holding: true, accepted: true });
    expect((await kinds(w)).filter(k => k === 'ACCEPTED')).toHaveLength(1);
    clock('2027-01-08 11:00');
    expect((await view(w, 'ravi')).holding).toBe(true);
  });
  it('pressed late, it brings the person back', async () => {
    clock('2027-01-07 11:00');
    expect((await view(w)).holderName).not.toBeNull();
    expect(await components.accept(w.as('ravi'), w.selA)).toMatchObject({ holding: true });
    expect((await savedHolders(w)).at(-1)).toBe('2027-01-07 11:00 ravi');
  });
  it('is 404 for anyone but the present assignee', async () => {
    for (const p of ['priya', 'meera', 'anand'] as const) expect(await refused(components.accept(w.as(p), w.selA))).toBe(404);
    clock('2027-01-05 11:00');
    await components.assign(w.as('meera'), w.selA, w.who.priya);
    expect(await refused(components.accept(w.as('ravi'), w.selA))).toBe(404); // an old window still open
    expect(await kinds(w)).not.toContain('ACCEPTED');
  });
  it('given to yourself counts as "I have it"', async () => {
    await components.assign(w.as('meera'), w.selB, w.who.meera, DATES);
    expect((await prisma.componentHold.findFirstOrThrow({ where: { selectionId: w.selB } }))).toMatchObject({ holderId: w.who.meera, answerBy: null, acceptedAt: expect.any(Date) });
  });

  it('a next step keeps its Holder until its day, then asks again', async () => {
    clock('2027-01-06 11:00');
    expect(await components.nextStep(w.as('meera'), w.selA, { text: ' Phone the client ', day: '2027-01-12' }, everything)).toMatchObject({ holding: true, answerBy: null, step: { text: 'Phone the client', day: '2027-01-12' } });
    clock('2027-01-11 11:00');
    expect((await view(w, 'meera'))).toMatchObject({ holding: true, answerBy: null });
    clock('2027-01-12 11:00');
    expect((await view(w, 'meera'))).toMatchObject({ holding: true, answerBy: '2027-01-12T18:30:00.000Z' });
    clock('2027-01-13 11:00');
    expect((await view(w, 'anand')).holding).toBe(true);
  });
  it('refuses a next step on a wrong day, or without words', async () => {
    clock('2027-01-06 11:00');
    const step = (text: unknown, day: unknown) => refused(components.nextStep(w.as('meera'), w.selA, { text, day }, everything));
    expect(await step('x', '2027-01-19')).toEqual({ day: 'Choose a day up to 18/01/2027, when it becomes Due soon.' });
    expect(await step('x', '2027-01-14')).toEqual({ day: 'The office is closed on 14/01/2027. Choose a working day.' });
    expect(await step('x', '2027-01-05')).toEqual({ day: 'This day is in the past.' });
    expect(await step('x', 'soon')).toEqual({ day: 'This is not a date.' });
    expect(await step('  ', '2027-01-07')).toEqual({ text: 'Say what happens next.' });
    expect(await step('x'.repeat(201), '2027-01-07')).toEqual({ text: 'At most 200 characters.' });
    expect(await kinds(w)).not.toContain('NEXT_STEP');
  });
  it('staff may give one only for their own component, while they hold it', async () => {
    const step = (p: keyof January['who']) => refused(components.nextStep(w.as(p), w.selA, { text: 'x', day: '2027-01-05' }, own));
    expect([await step('ravi'), await step('priya')]).toEqual(['saved', 404]);
    clock('2027-01-07 11:00');
    expect(await step('ravi')).toBe(404); // Anand holds it now
  });
  it('the third without a new paper goes up one person, and is saved', async () => {
    const step = (d: string) => components.nextStep(w.as('anand'), w.selA, { text: `for ${d}`, day: d }, everything);
    clock('2027-01-27 11:00'); await step('2027-01-28');
    expect(await holder(w)).toBe('anand');
    clock('2027-01-28 11:00'); await step('2027-01-29');
    clock('2027-01-29 10:00'); await step('2027-01-29');
    expect(await holder(w)).toBe('kavita'); // Sunita is next, but let an ask run out on 18/01
    expect(await view(w)).toMatchObject({ step: { text: 'for 2027-01-29' } });
  });
  it('a new paper starts the count again', async () => {
    const step = (d: string) => components.nextStep(w.as('anand'), w.selA, { text: 'x', day: d }, everything);
    clock('2027-01-27 11:00'); await step('2027-01-28');
    clock('2027-01-28 11:00'); await step('2027-01-29');
    await prisma.docCaseDocument.update({ where: { id: w.reqAOnly }, data: { processRequirementStatus: 'RECEIVED_BY_PROCESS' } });
    clock('2027-01-29 10:00'); await step('2027-01-29');
    expect(await holder(w)).toBe('anand');
  });

  it('more days: only a day that would be allowed, after the present one', async () => {
    clock('2027-01-05 11:00');
    const ask = (day: string, reason: unknown = 'The bank gives it on 24/01') => refused(components.askMoreDays(w.as('ravi'), w.selA, { day, reason }));
    expect(await ask('2027-01-27')).toEqual({ day: 'Keep at least 3 safety days. The latest day you can choose is 25/01/2027.' });
    expect(await ask('2027-01-21')).toEqual({ day: 'Choose a day after 21/01/2027, the present Proposed Date.' });
    expect(await ask('2027-01-23')).toEqual({ day: 'The office is closed on 23/01/2027. Choose a working day.' });
    expect(await ask('2027-01-25', ' ')).toEqual({ reason: 'Give the reason.' });
    expect(await ask('2027-01-25')).toBe('saved');
    expect(await ask('2027-01-22')).toBe(409);
    const meera = w.who.meera;
    expect(await view(w, 'meera')).toMatchObject({ ask: { day: '2027-01-25', reason: 'The bank gives it on 24/01', answererName: (await prisma.user.findUniqueOrThrow({ where: { id: meera } })).email.split('@')[0] } });
    expect(await refused(components.askMoreDays(w.as('priya'), w.selA, { day: '2027-01-25', reason: 'x' }))).toBe(404);
  });
  it('a no needs a reason, the assignee reads it, the dates stay, and they may ask again', async () => {
    clock('2027-01-05 11:00');
    await components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-25', reason: 'Bank' });
    expect(await refused(components.refuseMoreDays(w.as('meera'), w.selA, { reason: '' }, everything))).toEqual({ reason: 'Give the reason.' });
    await components.refuseMoreDays(w.as('meera'), w.selA, { reason: 'Visit the bank tomorrow' }, everything);
    expect(await view(w, 'ravi')).toMatchObject({ ask: null, refused: 'Visit the bank tomorrow' });
    expect(await refused(components.refuseMoreDays(w.as('meera'), w.selA, { reason: 'x' }, everything))).toBe(409);
    expect((await prisma.componentDeadline.findFirstOrThrow({ where: { selectionId: w.selA } })).version).toBe(1);
    await components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-22', reason: 'One day' });
    expect(await view(w, 'ravi')).toMatchObject({ ask: { day: '2027-01-22' }, refused: null });
  });
  it('a saved date answers the request; a new person ends it', async () => {
    clock('2027-01-05 11:00');
    await components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-25', reason: 'Bank' });
    await components.changeDates(w.as('meera'), w.selA, { version: 1, proposedDate: '2027-01-25', reason: 'As asked' }, false);
    expect(await view(w, 'ravi')).toMatchObject({ ask: null, refused: null });
    expect(await refused(components.refuseMoreDays(w.as('meera'), w.selA, { reason: 'x' }, everything))).toBe(409);
    await prisma.componentDeadline.updateMany({ where: { selectionId: w.selA }, data: { proposedDate: new Date('2027-01-21') } });
    await components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-22', reason: 'Bank' });
    await components.assign(w.as('meera'), w.selA, w.who.priya);
    expect(await view(w, 'priya')).toMatchObject({ ask: null, accepted: false });
  });
  it('a request waits for its answer: no next step instead', async () => {
    clock('2027-01-05 11:00');
    await components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-25', reason: 'Bank' });
    expect(await refused(components.nextStep(w.as('meera'), w.selA, { text: 'x', day: '2027-01-06' }, everything))).toBe(422);
  });

  it('nothing is taken while the component is finished', async () => {
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: 'COMPLETED' } });
    expect(await refused(components.accept(w.as('ravi'), w.selA))).toBe(422);
    expect(await refused(components.nextStep(w.as('meera'), w.selA, { text: 'x', day: '2027-01-05' }, everything))).toBe(422);
    expect(await refused(components.askMoreDays(w.as('ravi'), w.selA, { day: '2027-01-25', reason: 'x' }))).toBe(422);
    expect(await refused(components.firstDates(w.as('meera'), w.selB, { ...DATES }, true))).toBe('saved');
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'CLOSED' } });
    expect(await refused(components.nextStep(w.as('meera'), w.selB, { text: 'x', day: '2027-01-05' }, everything))).toBe(422);
  });
});

describe('over the addresses, today', () => {
  const today = indiaToday(), inDays = (n: number) => toKey(addCalendarDays(today, n));
  const dates = { actualDate: inDays(2), proposedDate: null, noRoomReason: 'Came today', source: 'Letter' };
  beforeAll(() => { jest.useRealTimers(); });

  it('first dates while the case is in Documentation need process:assign and every Documentation case', async () => {
    const w = await seedWorld({ deadlinesSince: today });
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    const both = await mkUser(w.tenantId, [...MANAGER_PERMS, 'doc:case:view-all']);
    const url = `/components/${w.selA}/deadline`;
    expect((await post(url, w.manager.token, dates)).status).toBe(404);
    expect((await post(url, w.execA.token, dates)).status).toBe(403);
    expect((await post(url, both.token, { ...dates, source: '' })).body.details.fields).toEqual({ source: 'Say where you read the Actual Date.' });
    const r = await post(url, both.token, dates);
    expect([r.status, r.body.data.deadline]).toEqual([200, { actualDate: inDays(2), proposedDate: null, version: 1 }]);
    expect((await post(url, both.token, dates)).status).toBe(409);
    expect((await patch(url, w.manager.token, { version: 1, actualDate: inDays(1), proposedDate: null, reason: 'Moved' })).status).toBe(404);
    expect((await patch(url, both.token, { version: 1, actualDate: inDays(1), proposedDate: null, reason: 'Moved' })).status).toBe(200);
    expect(await kinds(w)).toEqual(['DATED', 'ACTUAL_CHANGED']);
  }, 30_000);

  it('403 without the right, 404 for another firm, 400 for nonsense, 422 while the firm is off', async () => {
    const [w, b, off] = [await seedWorld({ deadlinesSince: today }), await seedWorld({ deadlinesSince: today }), await seedWorld()];
    await post(assignUrl(b.selA), b.manager.token, { assigneeUserId: b.execA.user.id, dates });
    await post(assignUrl(off.selA), off.manager.token, { assigneeUserId: off.execA.user.id });
    const bodies = { accept: {}, 'next-step': { text: 'x', day: inDays(0) }, 'more-days': { day: inDays(1), reason: 'x' }, 'more-days/refuse': { reason: 'x' }, deadline: dates };
    for (const [door, body] of Object.entries(bodies)) {
      expect([door, (await post(`/components/${b.selA}/${door}`, w.administrator.token, body)).status]).toEqual([door, 404]);
      expect([door, (await post(`/components/not-an-id/${door}`, w.administrator.token, body)).status]).toEqual([door, 400]);
      expect([door, (await post(`/components/${b.selA}/${door}`, undefined, body)).status]).toEqual([door, 401]);
      const who = ['accept', 'more-days'].includes(door) ? off.execA : off.manager;
      expect([door, (await post(`/components/${off.selA}/${door}`, who.token, body)).status]).toEqual([door, 422]);
    }
    for (const door of ['more-days/refuse', 'deadline']) expect((await post(`/components/${b.selA}/${door}`, b.execA.token, bodies[door as keyof typeof bodies])).status).toBe(403);
    expect((await post(`/components/${b.selA}/next-step`, b.execB.token, bodies['next-step'])).status).toBe(404);
  }, 30_000);
});
