/** What the database itself refuses about the Holder, the three people, leave and the daily check. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { prisma, seedWorld, startServer, stopServer, uid } from '../helpers/process-world';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
type W = Awaited<ReturnType<typeof seedWorld>>;
let a: W, b: W;

beforeAll(async () => {
  await startServer();
  [a, b] = [await seedWorld({ deadlinesSince: day('2027-01-04') }), await seedWorld({ deadlinesSince: day('2027-01-04') })];
}, 60_000);
afterAll(stopServer, 60_000);

const other = { code: 'P2003' };
const now = new Date();
const hold = (over: object = {}) => prisma.componentHold.create({ data: { tenantId: a.tenantId, selectionId: a.selA, since: now, settledTo: now, ...over } });
const settings = (data: object, tenantId = a.tenantId) => prisma.tenantSettings.update({ where: { tenantId }, data });

describe('two firms', () => {
  it('refuses a hold on a component of another firm, and a Holder or a person who asked from another firm', async () => {
    await expect(hold({ selectionId: b.selA })).rejects.toMatchObject(other);
    await expect(hold({ holderId: b.manager.user.id })).rejects.toMatchObject(other);
    await expect(hold({ askBy: b.manager.user.id })).rejects.toMatchObject(other);
    await expect(hold({ holderId: a.manager.user.id })).resolves.toMatchObject({ idle: 0, papers: 0 });
  });
  it('refuses a passed-over person of another firm', async () => {
    const row = (selectionId: string, userId: string) => prisma.componentPassedOver.create({ data: { tenantId: a.tenantId, selectionId, userId } });
    await expect(row(a.selA, b.manager.user.id)).rejects.toMatchObject(other);
    await expect(row(b.selA, a.manager.user.id)).rejects.toMatchObject(other);
  });
  it('refuses leave, a confirmed year and a day check of another firm’s person', async () => {
    const [mine, theirs] = [a.manager.user.id, b.manager.user.id], leave = { tenantId: a.tenantId, from: day('2027-02-01'), to: day('2027-02-02') };
    await expect(prisma.userAway.create({ data: { ...leave, userId: theirs, setBy: mine } })).rejects.toMatchObject(other);
    await expect(prisma.userAway.create({ data: { ...leave, userId: mine, setBy: theirs } })).rejects.toMatchObject(other);
    await expect(prisma.holidayYear.create({ data: { tenantId: a.tenantId, year: 2099, confirmedBy: theirs } })).rejects.toMatchObject(other);
    await expect(prisma.deadlineDayCheck.create({ data: { tenantId: a.tenantId, day: day('2027-02-01'), closedBy: theirs, lines: 0 } })).rejects.toMatchObject(other);
  });
  it.each(['keeperId', 'deputyId', 'administratorId'])('refuses %s of another firm', async (place) => {
    await expect(settings({ [place]: b.manager.user.id })).rejects.toMatchObject(other);
  });
  it('refuses a component or a case assigned to a person of another firm, or to nobody known', async () => {
    for (const id of [b.execA.user.id, uid()]) {
      await expect(prisma.docCasePolicyComponent.update({ where: { id: a.selB }, data: { assignedTo: id } })).rejects.toMatchObject(other);
      await expect(prisma.docCase.update({ where: { id: a.caseId }, data: { processAssignedTo: id } })).rejects.toMatchObject(other);
    }
  });
});

describe('the settings of a firm', () => {
  it('refuses to be switched on without the three people', async () => {
    const off = await seedWorld();
    await expect(prisma.tenantSettings.create({ data: { tenantId: off.tenantId, deadlinesSince: now } })).rejects.toThrow('TenantSettings_deadlines_need_three');
    await expect(settings({ deputyId: null })).rejects.toThrow('TenantSettings_deadlines_need_three');
  });
  it('refuses one person in two places', async () => {
    await expect(settings({ deputyId: a.keeper.user.id })).rejects.toThrow('TenantSettings_three_different');
  });
  it.each([[5, 2], [3, 4], [31, 3]])('refuses to suggest %i safety days with at least %i', async (suggestedSafetyDays, minimumSafetyDays) => {
    await expect(settings({ suggestedSafetyDays, minimumSafetyDays })).rejects.toThrow('TenantSettings_safety_days');
  });
});

it('refuses a leave that ends before it starts', async () => {
  const who = a.manager.user.id;
  await expect(prisma.userAway.create({ data: { tenantId: a.tenantId, userId: who, setBy: who, from: day('2027-02-02'), to: day('2027-02-01') } })).rejects.toThrow('UserAway_from_to');
});
it('keeps one check for each day', async () => {
  const check = { tenantId: a.tenantId, day: day('2027-02-01'), closedBy: a.keeper.user.id, lines: 3 };
  await prisma.deadlineDayCheck.create({ data: check });
  await expect(prisma.deadlineDayCheck.create({ data: check })).rejects.toMatchObject({ code: 'P2002' });
});
