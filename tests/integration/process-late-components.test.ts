/** Process > Cases: the most urgent component of each case, and the two filters that work across pages. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { extras } from '../../src/services/component-holder.service';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { today } from '../../src/domain/billing';
import { get, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

const day = (n: number) => new Date(today().getTime() + n * 86_400_000);
let w: Awaited<ReturnType<typeof seedWorld>>, other: typeof w;
type Part = { proposed?: number | null; who?: string | null; done?: boolean; off?: boolean };
/** One more case like the first, with these components. */
async function addCase(company: string, parts: Part[], over: object = {}) {
  const lead = await prisma.lead.create({ data: { tenantId: w.tenantId, firstName: company, lastName: 'x', company } });
  const c = await prisma.docCase.create({ data: { tenantId: w.tenantId, leadId: lead.id, createdBy: w.manager.user.id, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED', processAssignedTo: w.manager.user.id, processHandoffAt: new Date(), ...over } });
  const a = await prisma.docCasePolicyAssignment.create({ data: { tenantId: w.tenantId, caseId: c.id, caseTypeId: w.caseType.id, createdBy: w.manager.user.id } });
  for (const [i, p] of parts.entries()) {
    const comp = await prisma.caseTypeComponent.create({ data: { tenantId: w.tenantId, caseTypeId: w.caseType.id, name: `${company} ${i}` } });
    const s = await prisma.docCasePolicyComponent.create({ data: { tenantId: w.tenantId, caseId: c.id, policyAssignmentId: a.id, componentId: comp.id, assignedTo: p.who === undefined ? w.execA.user.id : p.who, processStatus: p.done ? 'COMPLETED' : 'IN_PROGRESS', deletedAt: p.off ? new Date() : null } });
    if (p.proposed !== undefined) await prisma.componentDeadline.create({ data: { tenantId: w.tenantId, selectionId: s.id, setBy: w.manager.user.id, source: 'x', ...(p.proposed === null ? { proposedDate: null, noRoomReason: 'old', actualDate: day(-1) } : { proposedDate: day(p.proposed), actualDate: day(p.proposed + 5) }) } });
  }
  return c.id;
}
let ids: Record<string, string>;
beforeAll(async () => {
  extras.on = false;
  await startServer();
  w = await seedWorld(); other = await seedWorld();
  await prisma.$transaction(tx => ensureDefaultStatusList(tx, w.tenantId));
  await prisma.docCase.updateMany({ where: { tenantId: w.tenantId }, data: { deletedAt: new Date() } });
  ids = {
    late: await addCase('late', [{ proposed: 10 }, { proposed: -1 }, { proposed: -4 }, {}]),
    onlyActual: await addCase('onlyActual', [{ proposed: null }]),
    dueToday: await addCase('dueToday', [{ proposed: 0 }, { proposed: 1 }]),
    undated: await addCase('undated', [{ proposed: 8 }, {}, {}]),
    nobody: await addCase('nobody', [{ who: null }]),
    doneLate: await addCase('doneLate', [{ proposed: -9, done: true }, { proposed: -9, off: true }]),
    incoming: await addCase('incoming', [{ proposed: -5 }], { status: 'PENDING_PROCESS_REVIEW', processHandoffState: 'PENDING_REVIEW' }),
    closed: await addCase('closed', [{ proposed: -5 }], { processHandoffState: 'COMPLETED' }),
  };
}, 60_000);
afterAll(stopServer, 60_000);

const counts = async (token = w.manager.token) => (await get('/component-counts', token)).body.data;
const list = async (q = '', token = w.manager.token) => (await get(`/cases${q}`, token)).body.data;
type Row = { id: string; components: { open: number; needDates: number; urgent: { componentName: string } } | null };

it('each case shows its most urgent open component, how many are open and how many wait for dates', async () => {
  const d = await list(), at = Object.fromEntries((d.cases as Row[]).map(c => [Object.keys(ids).find(k => ids[k] === c.id), c.components && [c.components.urgent.componentName, c.components.open, c.components.needDates]]));
  expect(at).toEqual({
    late: ['late 2', 4, 1], onlyActual: ['onlyActual 0', 1, 0], dueToday: ['dueToday 0', 2, 0], undated: [expect.stringMatching(/undated [12]/), 3, 2],
    nobody: ['nobody 0', 1, 0], doneLate: null, incoming: null, closed: null,
  });
  expect(d.cases[0].components.urgent).toMatchObject({ claimCycle: 1, status: null, usualNext: 'Registration in Process', deadline: { proposedDate: expect.any(String) } });
});

it('the filters and counts work across all pages; the old counts stay as they were', async () => {
  const d = await list('?pageSize=1');
  expect(await counts()).toEqual({ lateCases: 2, needDates: 2, late: 3 });
  expect(d.counts).toEqual({ incoming: 1, processing: 6, completed: 1, returned: 0, overdue: 0 });
  const names = async (q: string) => [...(await list(`${q}&pageSize=1&page=1`)).cases, ...(await list(`${q}&pageSize=1&page=2`)).cases].map((c: Row) => Object.keys(ids).find(k => ids[k] === c.id));
  expect(await names('?status=late-components')).toEqual(['late', 'onlyActual']);
  expect(await names('?status=needs-dates')).toEqual(['late', 'undated']);
  expect((await list('?status=late-components&search=onlyActual')).cases).toHaveLength(1);
  expect((await get('/cases?status=late', w.manager.token)).status).toBe(400);
});

it('staff count only their own cases; another firm sees none of it', async () => {
  expect(await counts(w.execA.token)).toEqual({ lateCases: 0, needDates: 0, late: 0 });
  await prisma.docCase.update({ where: { id: ids.undated }, data: { processAssignedTo: w.execA.user.id } });
  expect(await counts(w.execA.token)).toEqual({ lateCases: 0, needDates: 1, late: 0 });
  const theirs = await list('', other.manager.token);
  expect(await counts(other.manager.token)).toEqual({ lateCases: 0, needDates: 0, late: 0 });
  expect(theirs.cases.some((c: Row) => Object.values(ids).includes(c.id))).toBe(false);
});

it('the case itself carries the status of every component', async () => {
  const d = (await get(`/cases/${ids.late}`, w.manager.token)).body.data;
  expect(Object.values(d.componentStatuses)).toHaveLength(4);
  expect(Object.values(d.componentStatuses)[0]).toMatchObject({ status: null, canChangeStatus: true, claimCycle: 1 });
});
