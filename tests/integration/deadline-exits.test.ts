/** No way out while a component is open: each exit is refused, names what is open, and changes nothing. Firm off: as before. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { CaseLifecycleService } from '../../src/services/case-lifecycle.service';
import { DocumentationService } from '../../src/services/documentation.service';
import { LeadService } from '../../src/services/lead.service';
import { ProcessHandoffService } from '../../src/services/process-handoff.service';
import { prisma, seedWorld, sel, startServer, stopServer } from '../helpers/process-world';
import { clock, components, DATES, everything, January, january, own } from '../helpers/sample-january';
import { enter, fakeStore, filings, finish } from '../helpers/file-store';

beforeAll(async () => { fakeStore(); await startServer(); }, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

type World = Pick<Awaited<ReturnType<typeof seedWorld>>, 'tenantId' | 'caseId' | 'caseType' | 'compA' | 'compB' | 'selA' | 'selB' | 'manager'>;
const [cases, docs, leads, life] = [new ProcessHandoffService(prisma), new DocumentationService(prisma), new LeadService(prisma), new CaseLifecycleService(prisma)];
const ctx = (w: World) => ({ tenantId: w.tenantId, userId: w.manager.user.id });
const leadOf = async (w: World) => (await prisma.docCase.findUniqueOrThrow({ where: { id: w.caseId } })).leadId;
const inDocumentation = (w: World) => prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
/** A second policy, so that a whole one can be taken off. */
async function secondPolicy(w: World) {
  const type = await prisma.caseType.create({ data: { tenantId: w.tenantId, key: `x-${w.caseId.slice(0, 8)}`, name: 'Policy Two', status: 'ACTIVE' } });
  const part = await prisma.caseTypeComponent.create({ data: { tenantId: w.tenantId, caseTypeId: type.id, name: 'Comp C' } });
  return { caseTypeId: type.id, componentIds: [part.id] };
}
const choose = (w: World, policies: { caseTypeId: string; componentIds: string[] }[]) => docs.assignPolicies(ctx(w), w.caseId, { policies });
const both = (w: World) => ({ caseTypeId: w.caseType.id, componentIds: [w.compA.id, w.compB.id] });

const exits: [string, (w: World) => Promise<unknown>][] = [
  ['complete the case', w => cases.complete(ctx(w), w.caseId)],
  ['close without documents', async w => { await inDocumentation(w); return life.closeWithoutDocs(ctx(w), w.caseId, 'CLIENT_WITHDREW' as never); }],
  ['untick one component', async w => { await inDocumentation(w); return choose(w, [{ caseTypeId: w.caseType.id, componentIds: [w.compA.id] }]); }],
  ['take off a whole policy', async w => { await inDocumentation(w); return choose(w, [await secondPolicy(w)]); }],
  ['delete the client', async w => leads.deleteLead(ctx(w), await leadOf(w))],
  ['delete many clients', async w => leads.bulkSoftDelete(ctx(w), [await leadOf(w)])],
  ['manager override in Process', w => docs.managerOverride(ctx(w), w.caseId, { reason: 'x' })],
];
type Refusal = { httpStatus?: number; code?: string; message: string; details?: { open?: { selectionId: string; componentName: string; clientName: string; state: string; holderName: string | null }[] } };
const refusal = async (p: Promise<unknown>): Promise<Refusal | 'done'> => { try { await p; return 'done'; } catch (e) { return e as Refusal; } };
/** Everything an exit could change. */
const state = async (w: World) => JSON.stringify(await Promise.all([
  prisma.docCase.findMany({ where: { tenantId: w.tenantId }, select: { status: true, processHandoffState: true, closedAt: true, isReady: true } }), prisma.docCasePolicyComponent.findMany({ where: { tenantId: w.tenantId }, orderBy: { id: 'asc' } }),
  prisma.lead.findMany({ where: { tenantId: w.tenantId, deletedAt: {} }, select: { deletedAt: true } }), prisma.docManagerOverride.count({ where: { tenantId: w.tenantId } }), prisma.auditLog.count({ where: { tenantId: w.tenantId } }),
  prisma.docCaseEvent.count({ where: { tenantId: w.tenantId } }), prisma.componentDeadlineEvent.count({ where: { tenantId: w.tenantId } }),
]));

describe('firm on', () => {
  let w: January;
  beforeEach(async () => { w = await january(); clock('2027-01-04 10:00'); await components.assign(w.as('meera'), w.selA, w.who.ravi, DATES); await components.assign(w.as('meera'), w.selB, w.who.priya, DATES); }, 30_000);
  const stop = async (id: string) => filings.answerStop(w.as('anand'), id, { stopId: (await filings.askToStop(w.as('meera'), id, { reason: 'Withdrew' }, everything)).stopId, agree: true }, everything);

  it.each(exits)('%s: refused, names what is open and who holds it, and changes nothing', async (name, exit) => {
    if (/close|untick|policy/.test(name)) await inDocumentation(w);
    const before = await state(w), r = await refusal(exit(w)) as Refusal;
    expect([r.httpStatus, r.code]).toEqual([422, 'COMPONENTS_OPEN']);
    expect(r.details!.open!.map(o => o.componentName).sort()).toEqual(name === 'untick one component' ? ['Comp B'] : ['Comp A', 'Comp B']);
    expect(r.details!.open![0]).toEqual({ selectionId: expect.any(String), componentName: expect.any(String), clientName: expect.stringMatching(/^L /), state: 'NOT_DUE', holderName: /close|untick|policy/.test(name) ? expect.anything() : expect.stringMatching(/^u-/) });
    expect(r.message).toMatch(/^L \w+ still has (1 open component|2 open components): .*Comp B \(held by u-.*\)\. File each one and have it checked, or stop it with a reason\.$/);
    expect(await state(w)).toBe(before);
  });
  it.each(exits)('%s: works once every component is completed or stopped', async (_name, exit) => {
    await finish(w.as('ravi'), w.as('meera'), w.selA, '2027-01-04');
    await stop(w.selB);
    expect(await refusal(exit(w))).toBe('done');
  });
  it('filed but not checked is still open; asked to stop but not agreed is still open', async () => {
    await enter(w.as('ravi'), w.selA, own, 'N', '2027-01-04');
    await filings.askToStop(w.as('meera'), w.selB, { reason: 'x' }, everything);
    const r = await refusal(cases.complete(ctx(w), w.caseId)) as Refusal;
    expect(r.details!.open!.map(o => [o.componentName, o.state]).sort()).toEqual([['Comp A', 'FILED'], ['Comp B', 'NOT_DUE']]);
  });
  it('five clients, one with an open component: none is deleted, and that client is named', async () => {
    const free = await Promise.all(['A', 'B', 'C', 'D'].map(n => prisma.lead.create({ data: { tenantId: w.tenantId, firstName: 'Free', lastName: n } })));
    const r = await refusal(leads.bulkSoftDelete(ctx(w), [...free.map(l => l.id), await leadOf(w)])) as Refusal;
    expect([r.code, r.message]).toEqual(['COMPONENTS_OPEN', expect.stringMatching(/^L /)]);
    expect(await prisma.lead.count({ where: { tenantId: w.tenantId, deletedAt: null } })).toBe(5);
    expect(await refusal(leads.bulkSoftDelete(ctx(w), free.map(l => l.id)))).toBe('done');
  });
  it('two clients with open components are both named, at most three components in the sentence', async () => {
    const lead = await prisma.lead.create({ data: { tenantId: w.tenantId, firstName: 'Second', lastName: 'Client', company: 'Trishul Cables' } });
    const other = await prisma.docCase.create({ data: { tenantId: w.tenantId, leadId: lead.id, createdBy: w.who.meera, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED' } });
    const policy = await prisma.docCasePolicyAssignment.create({ data: { tenantId: w.tenantId, caseId: other.id, caseTypeId: w.caseType.id, createdBy: w.who.meera } });
    for (const c of [w.compA, w.compB]) await prisma.docCasePolicyComponent.create({ data: { tenantId: w.tenantId, caseId: other.id, policyAssignmentId: policy.id, componentId: c.id } });
    const r = await refusal(leads.bulkSoftDelete(ctx(w), [lead.id, await leadOf(w)])) as Refusal;
    expect(r.details!.open).toHaveLength(4);
    expect(r.message).toMatch(/^4 components of 2 clients are still open: .* and 1 more\. File each one/);
    expect(r.message).toContain('Trishul Cables');
  });
  it('what ends nothing still works: another owner, a component more, accept and return, the override in Documentation', async () => {
    expect(await refusal(cases.assign(ctx(w), w.caseId, w.who.meera))).toBe('done');
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'PENDING_PROCESS_REVIEW', processHandoffState: 'PENDING_REVIEW' } });
    expect((await refusal(docs.managerOverride(ctx(w), w.caseId, { reason: 'x' })) as Refusal).code).toBe('COMPONENTS_OPEN');
    expect(await refusal(cases.returnToDocumentation(ctx(w), w.caseId, 'MISSING_DOCUMENT', 'x'))).toBe('done');
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'PENDING_PROCESS_REVIEW', processHandoffState: 'PENDING_REVIEW' } });
    expect(await refusal(cases.accept(ctx(w), w.caseId))).toBe('done');
    await inDocumentation(w);
    expect(await refusal(choose(w, [both(w), await secondPolicy(w)]))).toBe('done');
    expect(await refusal(docs.managerOverride(ctx(w), w.caseId, { reason: 'x' }))).toBe('done');
  });
  it('a client that is not the caller’s to delete is refused as today, with nothing about components', async () => {
    const r = await refusal(leads.bulkSoftDelete(ctx(w), [await leadOf(w)], { ownerId: w.who.ravi } as never)) as Refusal;
    expect([r.httpStatus, r.code]).toEqual([409, 'NOTHING_DELETED']);
    const one = await refusal(leads.deleteLead(ctx(w), await leadOf(w), { ownerId: w.who.ravi } as never)) as Refusal;
    expect(one.httpStatus).toBe(404);
  });
  it('a check saved while the case is being completed: never a completed case with an open component', async () => {
    await stop(w.selB);
    let won = 0;
    for (let i = 0; i < 20; i++) {
      const { filingId } = await enter(w.as('ravi'), w.selA, own, `N${i}`, '2027-01-04');
      const [, done] = await Promise.all([refusal(filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything)), refusal(cases.complete(w.as('anand'), w.caseId))]);
      const { processHandoffState } = await prisma.docCase.findUniqueOrThrow({ where: { id: w.caseId } }), { processStatus } = await sel(w.selA);
      if (processHandoffState === 'COMPLETED') { won++; expect(processStatus).toBe('COMPLETED'); } else expect((done as Refusal).code).toBe('COMPONENTS_OPEN');
      // Back to the start for the next turn.
      await prisma.docCase.update({ where: { id: w.caseId }, data: { processHandoffState: 'ACCEPTED' } });
      await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { processStatus: 'IN_PROGRESS', round: { increment: 1 } } });
    }
    expect(won).toBeGreaterThanOrEqual(0);
  }, 60_000);
});

it.each(exits)('firm off: %s works as today', async (_name, exit) => {
  jest.useRealTimers();
  expect(await refusal(exit(await seedWorld()))).toBe('done');
}, 30_000);
