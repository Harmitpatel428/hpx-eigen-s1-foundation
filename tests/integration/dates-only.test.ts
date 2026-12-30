/** The firm's dates without the extra rules (29/12: the owner wants only the Actual Date and the Proposed Date). */
import { describe, it, beforeAll, afterAll, beforeEach, expect } from '@jest/globals';
import { extras } from '../../src/services/component-holder.service';
import { addCalendarDays, toKey } from '../../src/services/case-planning.dates';
import { today as indiaToday } from '../../src/domain/billing';
import { assignUrl, call, post, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

const day = (n: number) => toKey(addCalendarDays(indiaToday(), n));
const two = { actualDate: day(20), proposedDate: day(19) };
const world = () => seedWorld({ deadlinesSince: indiaToday() });
type W = Awaited<ReturnType<typeof world>>;
const give = (w: W, dates?: object, to = w.execA) => post(assignUrl(w.selA), w.manager.token, { assigneeUserId: to.user.id, ...(dates ? { dates } : {}) });
const shown = async (w: W) => (await call('GET', `/process/cases/${w.caseId}`, w.manager.token)).body.data;
const open = (w: W) => prisma.componentDeadline.findFirstOrThrow({ where: { tenantId: w.tenantId, selectionId: w.selA, closedAt: null } });

beforeAll(startServer, 60_000);
afterAll(stopServer, 60_000);
beforeEach(() => { extras.on = false; });

describe('assigning asks the two dates and nothing else', () => {
  it('refused without them, saved with them; the case shows the dates and no holder', async () => {
    const w = await world();
    expect((await give(w)).status).toBe(400);
    expect((await give(w, two)).status).toBe(200);
    const d = await shown(w);
    expect(d.componentDates[w.selA]).toMatchObject(two);
    expect(d.deadlines).toBeNull();
    expect(await prisma.componentHold.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });
  it('asked of every firm, also one that never switched deadlines on', async () => {
    const w = await seedWorld();
    expect((await give(w)).status).toBe(400);
    expect((await give(w, two)).status).toBe(200);
    expect((await shown(w)).componentDates[w.selA]).toMatchObject(two);
  });
  it('the Proposed Date must be before the Actual Date', async () => {
    const w = await world(), r = await give(w, { actualDate: day(20), proposedDate: day(20) });
    expect([r.status, r.body.message]).toEqual([400, 'The Proposed Date must be before the Actual Date.']);
    expect(await prisma.componentDeadline.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });
  it('assigning again with other dates moves them; the old ones stay in the history', async () => {
    const w = await world();
    await give(w, two);
    expect((await give(w, { actualDate: day(30), proposedDate: day(25) }, w.execB)).status).toBe(200);
    expect(await open(w)).toMatchObject({ version: 2, actualDate: addCalendarDays(indiaToday(), 30) });
    const lines = await prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, selectionId: w.selA } });
    expect(lines.map(l => (l.payload as { actualDate?: string }).actualDate).filter(Boolean).sort()).toEqual([day(20), day(30)]);
  });
  it('one click completes it, as before: no filing is asked for', async () => {
    const w = await world();
    await give(w, two);
    for (const action of ['start', 'complete']) expect((await post(`/components/${w.selA}/${action}`, w.manager.token)).status).toBe(200);
  });
});

describe('what staff are sent: the two dates, and nothing that makes a page show the old rules', () => {
  it.each([['never switched deadlines on', {}], ['switched them on', { deadlinesSince: indiaToday() }]])('a firm that %s', async (_n, opts) => {
    const w = await seedWorld(opts);
    await give(w, two);
    const [mine] = (await call('GET', '/process/components/mine', w.execA.token)).body.data;
    const one = (await call('GET', `/process/components/${w.selA}`, w.execA.token)).body.data;
    for (const sent of [mine, one]) {
      expect(sent).toMatchObject({ selectionId: w.selA, deadline: two });
      for (const old of ['holder', 'closing', 'calendar']) expect(sent).not.toHaveProperty(old);
    }
  });
});
