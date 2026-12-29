/** Who holds a component, over the days: worked out live, written into the history by the next save. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { CaseLifecycleService } from '../../src/services/case-lifecycle.service';
import { DocumentationService } from '../../src/services/documentation.service';
import { LeadService } from '../../src/services/lead.service';
import { ProcessHandoffService } from '../../src/services/process-handoff.service';
import { holdViews } from '../../src/services/component-holder.service';
import { prisma, seedWorld, STAND_IN_PERMS, mkUser, startServer, stopServer, get, post, patch, assignUrl } from '../helpers/process-world';
import { clock, components, DATES, day, everything, January, january, savedHolders, settings, shownHolders } from '../helpers/sample-january';

beforeAll(startServer, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

const cases = new ProcessHandoffService(prisma);
const holderNow = async (w: January, id = w.selA) => (await holdViews(prisma, w.tenantId, [id], { userId: w.who.anand, viewAll: true }))[id];
const kinds = async (w: January, id = w.selA) => (await prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, selectionId: id }, orderBy: { createdAt: 'asc' } })).map(e => e.kind);
const emailName = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).email.split('@')[0];
const giveRavi = async (w: January) => { clock('2027-01-04 10:00'); await components.assign(w.as('meera'), w.selA, w.who.ravi, DATES); };
const state = (w: January) => Promise.all([
  prisma.componentDeadlineEvent.count({ where: { tenantId: w.tenantId } }), prisma.componentHold.findMany({ where: { tenantId: w.tenantId }, orderBy: { selectionId: 'asc' } }),
  prisma.componentPassedOver.count({ where: { tenantId: w.tenantId } }), prisma.auditLog.count({ where: { tenantId: w.tenantId } }),
]);

describe('the sample of section 9', () => {
  let w: January;
  beforeEach(async () => { w = await january(); }, 30_000);

  it('assigning makes the assignee the Holder, in the same save', async () => {
    await giveRavi(w);
    // Undated until then: Ravi was not there yet, so the case owner had to find the date.
    expect(await savedHolders(w)).toEqual(['2027-01-04 09:00 meera', '2027-01-04 10:00 ravi'].map((x, i) => (i ? x : expect.stringMatching(/^2027-01-04 0\d:\d\d meera$/) as unknown as string)));
    expect(await kinds(w)).toEqual(expect.arrayContaining(['GIVEN', 'HOLDER_CHANGED']));
    expect(await holderNow(w)).toMatchObject({ holderName: await emailName(w.who.ravi), byAssignee: true, accepted: false, answerBy: '2027-01-05T18:30:00.000Z', ask: null, refused: null, step: null });
  });

  it('everyone silent: five people, seen without one save, then written with the real moments', async () => {
    await giveRavi(w);
    clock('2027-01-20 11:00');
    const before = await state(w), expected = ['2027-01-04 10:00 ravi', '2027-01-06 00:00 meera', '2027-01-07 00:00 anand', '2027-01-18 00:00 sunita', '2027-01-19 00:00 kavita'];
    expect((await shownHolders(w)).slice(1)).toEqual(expected);
    expect((await holderNow(w))!.holderName).toBe(await emailName(w.who.kavita));
    await cases.getCaseForProcess(w.as('anand'), w.caseId);
    expect(await state(w)).toEqual(before); // reading wrote nothing

    await components.transition(w.as('ravi'), w.selA, 'start', false);
    expect((await savedHolders(w)).slice(1)).toEqual([...expected, '2027-01-20 11:00 ravi']);
    const saved = await prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, selectionId: w.selA, kind: 'HOLDER_CHANGED' }, orderBy: { createdAt: 'asc' } });
    expect(saved.map(e => [(e.payload as { why: string }).why, !!e.actorUserId]).slice(1)).toEqual([['GIVEN', true], ['NO_ANSWER', false], ['NO_ANSWER', false], ['NO_ANSWER', false], ['NO_ANSWER', false], ['ACT', true]]);
    expect((saved[2]!.payload as { savedAt: string }).savedAt).toBe('2027-01-20T05:30:00.000Z');
  });

  it('leave typed today does not change who held it last week, nor does a role taken or given', async () => {
    await giveRavi(w);
    clock('2027-01-12 11:00');
    const past = ['2027-01-04 10:00 ravi', '2027-01-06 00:00 meera', '2027-01-07 00:00 anand'];
    await settings.addLeave(w.as('kavita'), { userId: w.who.meera, from: '2027-01-12', to: '2027-01-15' });
    expect((await shownHolders(w)).slice(1)).toEqual(past);
    const { roleId } = await prisma.userRole.findFirstOrThrow({ where: { userId: w.who.ravi } });
    const { keepStandIns } = await import('../../src/services/component-holder.service');
    await prisma.$transaction(tx => keepStandIns(tx, w.tenantId, () => tx.userRole.deleteMany({ where: { roleId } })));
    clock('2027-01-13 11:00');
    expect((await shownHolders(w)).slice(1)).toEqual(past);
  });

  it('the Keeper replaced: the new one holds at once, and the save says how many moved', async () => {
    await giveRavi(w);
    clock('2027-01-12 11:00');
    const next = await mkUser(w.tenantId, STAND_IN_PERMS);
    const r = await settings.people(w.as('kavita'), { keeperId: next.user.id, deputyId: w.who.sunita, administratorId: w.who.kavita });
    expect([r.moved, r.people.keeperId]).toMatchObject([2, { id: next.user.id, holds: 2 }]); // undated component B has come to the Keeper too
    expect((await holderNow(w))!.holderName).toBe(await emailName(next.user.id));
  });

  it('two saves at the same moment write each change once', async () => {
    await giveRavi(w);
    clock('2027-01-20 11:00');
    const done = await Promise.allSettled([components.transition(w.as('anand'), w.selA, 'start', true), components.changeDates(w.as('anand'), w.selA, { version: 1, proposedDate: '2027-01-25', reason: 'Bank' }, false), settings.addLeave(w.as('kavita'), { userId: w.who.priya, from: '2027-01-21', to: '2027-01-22' })]);
    expect(done.map(d => d.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    const all = await savedHolders(w);
    expect(all.filter(x => x.endsWith('00:00 kavita'))).toEqual(['2027-01-19 00:00 kavita']);
    expect(new Set(all).size).toBe(all.length);
  });

  it('finished: nobody holds it; taken up again: held again', async () => {
    await giveRavi(w);
    await components.transition(w.as('ravi'), w.selA, 'start', false);
    clock('2027-01-05 10:00');
    await components.transition(w.as('ravi'), w.selA, 'complete', false);
    expect(await holderNow(w)).toBeUndefined();
    expect((await savedHolders(w)).at(-1)).toBe('2027-01-05 10:00 null');
    clock('2027-01-15 10:00');
    expect(await holderNow(w)).toBeUndefined();
    await components.transition(w.as('ravi'), w.selA, 'reopen', false);
    expect(await holderNow(w)).toMatchObject({ holderName: await emailName(w.who.ravi), accepted: true, answerBy: null });
  });

  it('a component taken off, or a case that is over, is held by nobody', async () => {
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'COMPLETED' } });
    expect(await holderNow(w)).toBeUndefined();
    await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'ACCEPTED' } });
    await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { deletedAt: new Date() } });
    expect(await holderNow(w)).toBeUndefined();
  });

  it('a case Process has not accepted: the documentation person, never the case owner', async () => {
    const neha = await mkUser(w.tenantId, ['doc:view']);
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    await prisma.lead.updateMany({ where: { tenantId: w.tenantId }, data: { ownerId: neha.user.id } });
    expect((await holderNow(w))!.holderName).toBe(await emailName(w.who.anand)); // no date yet, and Neha may not type one
    await prisma.componentDeadline.create({ data: { tenantId: w.tenantId, selectionId: w.selA, actualDate: day('2027-02-26'), proposedDate: day('2027-02-19'), source: 'x', setBy: w.who.anand, setAt: new Date() } });
    expect((await holderNow(w))!.holderName).toBe(await emailName(neha.user.id));
  });

  describe('nobody is blamed for days on which there was nothing to work on', () => {
    const leads = new LeadService(prisma);
    const lead = () => prisma.lead.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    beforeEach(async () => { await giveRavi(w); clock('2027-01-05 10:00'); await components.accept(w.as('ravi'), w.selA); clock('2027-01-06 10:00'); });

    // Back after the Actual Date: straight to the Administrator.
    it('the client deleted and restored', async () => {
      const { id } = await lead();
      await leads.deleteLead(w.as('meera'), id);
      clock('2027-02-08 10:00');
      await leads.restoreLead(w.as('meera'), id);
      expect((await shownHolders(w)).slice(-2)).toEqual(['2027-01-06 10:00 null', '2027-02-08 10:00 kavita']);
    });

    it('many clients deleted and restored', async () => {
      const { id } = await lead();
      await leads.bulkSoftDelete(w.as('meera'), [id]);
      clock('2027-02-08 10:00');
      await leads.bulkRestore(w.as('meera'), [id]);
      expect((await shownHolders(w)).slice(-2)).toEqual(['2027-01-06 10:00 null', '2027-02-08 10:00 kavita']);
    });

    it('a case closed without papers and opened again', async () => {
      const neha = await mkUser(w.tenantId, ['doc:view']), life = new CaseLifecycleService(prisma);
      await prisma.lead.updateMany({ where: { tenantId: w.tenantId }, data: { ownerId: neha.user.id } });
      await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
      await life.closeWithoutDocs(w.as('meera'), w.caseId, 'CLIENT_UNRESPONSIVE' as never);
      const then = await savedHolders(w);
      expect(then.at(-1)).toBe('2027-01-06 10:00 null');
      clock('2027-02-08 10:00');
      await life.reopenCase(w.as('meera'), w.caseId);
      const now = await savedHolders(w);
      expect(now.slice(0, then.length)).toEqual(then);
      expect(now.slice(then.length)).toHaveLength(1);
      expect(now.at(-1)).toMatch(/^2027-02-08 10:00/);
    });

    it('a manager sends the case back to Documentation: the days before stay as they were', async () => {
      clock('2027-01-18 10:00');
      const before = await shownHolders(w);
      await new DocumentationService(prisma).managerOverride(w.as('meera'), w.caseId, { reason: 'x' });
      expect((await shownHolders(w)).slice(0, before.length)).toEqual(before);
    });

    it('a component taken off and chosen again', async () => {
      const docs = new DocumentationService(prisma);
      await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
      const parts = await prisma.docCasePolicyComponent.findMany({ where: { id: { in: [w.selA, w.selB] } } }), of = (id: string) => parts.find(p => p.id === id)!.componentId;
      const choose = (...ids: string[]) => docs.assignPolicies(w.as('meera'), w.caseId, { policies: [{ caseTypeId: w.caseType.id, componentIds: ids.map(of) }] });
      await choose(w.selB);
      const then = await savedHolders(w);
      expect(then.at(-1)).toBe('2027-01-06 10:00 null');
      clock('2027-02-08 10:00');
      await choose(w.selA, w.selB);
      const now = await savedHolders(w);
      expect(now.slice(0, then.length)).toEqual(then);
      expect(now.slice(then.length)).toHaveLength(1);
      expect(now.at(-1)).toMatch(/^2027-02-08 10:00/);
    });
  });

  it('another case owner: the new one holds what waited for the old one', async () => {
    const lena = await mkUser(w.tenantId, ['process:view', 'process:case:view-all', 'process:assign', 'process:assignable']);
    await giveRavi(w);
    clock('2027-01-06 11:00');
    await cases.assign(w.as('kavita'), w.caseId, lena.user.id);
    expect((await shownHolders(w)).slice(1, 3)).toEqual(['2027-01-04 10:00 ravi', '2027-01-06 00:00 meera']);
    expect((await holderNow(w))!.holderName).toBe(await emailName(lena.user.id));
  });

  it('a changed requirement answers for each component it belongs to', async () => {
    await giveRavi(w);
    clock('2027-01-05 11:00');
    await cases.annotateRequirement(w.as('ravi'), w.caseId, w.reqShared, 'RECEIVED_BY_PROCESS', w.who.ravi);
    clock('2027-01-06 11:00');
    expect((await holderNow(w))!.holderName).toBe(await emailName(w.who.ravi));
  });
});

describe('what each reader gets', () => {
  it('the case and My components carry the Holder; staff get no word a manager wrote', async () => {
    const w = await january();
    await giveRavi(w);
    clock('2027-01-06 11:00');
    await components.nextStep(w.as('meera'), w.selA, { text: 'Phone the client', day: '2027-01-18' }, everything);
    const whole = await cases.getCaseForProcess(w.as('meera'), w.caseId);
    expect(whole.deadlines!.holders[w.selA]).toMatchObject({ holding: true, step: { text: 'Phone the client', day: '2027-01-18' } });
    const mine = await components.listMine(w.as('ravi'));
    expect(mine[0]).toMatchObject({ selectionId: w.selA, deadline: { actualDate: '2027-01-29' }, holder: { holding: false, holderName: await emailName(w.who.meera), answerBy: null } });
    const one = await components.getComponent(w.as('ravi'), w.selA, false);
    expect(one).toMatchObject({ deadline: { proposedDate: '2027-01-21' }, holder: { holding: false } });
    expect(JSON.stringify([mine, one])).not.toMatch(/Phone the client|Sample letter|"step"/);
  }, 30_000);

  it('firm off: the same answers as before, key by key', async () => {
    jest.useRealTimers();
    const w = await seedWorld();
    expect((await post(assignUrl(w.selA), w.manager.token, { assigneeUserId: w.execA.user.id })).status).toBe(200);
    expect((await patch(`/cases/${w.caseId}/requirements/${w.reqAOnly}`, w.execA.token, { processRequirementStatus: 'BLOCKED' })).status).toBe(200);
    expect((await post(`/components/${w.selA}/start`, w.execA.token)).status).toBe(200);
    expect(Object.keys((await get('/components/mine', w.execA.token)).body.data[0]).sort()).toEqual(['case', 'componentName', 'isMandatory', 'policyName', 'processStatus', 'requirementStatuses', 'selectionId']);
    expect(Object.keys((await get(`/components/${w.selA}`, w.execA.token)).body.data).sort()).toEqual(['assignedAt', 'assignee', 'case', 'componentName', 'isMandatory', 'policyName', 'processStatus', 'requirements', 'selectionId']);
    expect((await get(`/cases/${w.caseId}`, w.manager.token)).body.data.deadlines).toBeNull();
    expect(await prisma.componentHold.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await prisma.componentDeadlineEvent.count({ where: { tenantId: w.tenantId } })).toBe(0);
  }, 30_000);
});
