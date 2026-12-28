/** What the database itself refuses about component deadlines, whatever the code above it does. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { strayDatabaseRules } from '../../src/config/stray-db-rules';
import { prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
type W = Awaited<ReturnType<typeof seedWorld>>;
let a: W, b: W;

beforeAll(async () => { await startServer(); a = await seedWorld(); b = await seedWorld(); }, 60_000);
afterAll(stopServer, 60_000);

const deadline = (over: object = {}) => prisma.componentDeadline.create({
  data: {
    tenantId: a.tenantId, selectionId: a.selA, setBy: a.manager.user.id,
    actualDate: day('2099-01-29'), proposedDate: day('2099-01-21'), source: 'Letter 1, page 2', ...over,
  },
});
const line = (over: object = {}) => prisma.componentDeadlineEvent.create({
  data: { tenantId: a.tenantId, selectionId: a.selA, round: 1, kind: 'GIVEN', actorUserId: a.manager.user.id, payload: {}, ...over },
});

describe('the dates of a component', () => {
  it.each(['2099-01-29', '2099-01-30'])('refuses the Proposed Date %s for the Actual Date 29/01/2099', async (proposed) => {
    await expect(deadline({ proposedDate: day(proposed) })).rejects.toThrow('ComponentDeadline_proposed_before_actual');
  });
  it('refuses an empty source', async () => {
    await expect(deadline({ source: '  ' })).rejects.toThrow('ComponentDeadline_source_given');
  });
  it.each([null, '  '])('refuses no Proposed Date with the reason %j', async (noRoomReason) => {
    await expect(deadline({ proposedDate: null, noRoomReason })).rejects.toThrow('ComponentDeadline_no_room_reason');
  });
  it('takes no Proposed Date with a reason, and without one once the Actual Date has passed', async () => {
    await deadline({ selectionId: a.selB, proposedDate: null, noRoomReason: 'The client came today' });
    await deadline({ selectionId: a.selB, round: 2, proposedDate: null, actualDate: day('2020-01-01'), closedAt: new Date() });
  });
  it('refuses a second open round, and allows one after the first is closed', async () => {
    const first = await deadline();
    await expect(deadline({ round: 2 })).rejects.toMatchObject({ code: 'P2002' });
    await prisma.componentDeadline.update({ where: { id: first.id }, data: { closedAt: new Date() } });
    await expect(deadline({ round: 2 })).resolves.toMatchObject({ round: 2 });
  });
});

describe('two firms', () => {
  it('refuses a deadline on a component of another firm', async () => {
    await expect(deadline({ selectionId: b.selA })).rejects.toMatchObject({ code: 'P2003' });
  });
  it('refuses a deadline set by a person of another firm', async () => {
    await expect(deadline({ round: 3, closedAt: new Date(), setBy: b.manager.user.id })).rejects.toMatchObject({ code: 'P2003' });
  });
  it('refuses a history line on a component, or by a person, of another firm', async () => {
    await expect(line({ selectionId: b.selA })).rejects.toMatchObject({ code: 'P2003' });
    await expect(line({ actorUserId: b.manager.user.id })).rejects.toMatchObject({ code: 'P2003' });
  });
});

describe('the history', () => {
  it('refuses to be edited, deleted or emptied', async () => {
    const { id } = await line();
    const refused = 'The deadline history is only added to';
    await expect(prisma.componentDeadlineEvent.update({ where: { id }, data: { kind: 'DATED' } })).rejects.toThrow(refused);
    await expect(prisma.componentDeadlineEvent.delete({ where: { id } })).rejects.toThrow(refused);
    await expect(prisma.$executeRawUnsafe('TRUNCATE "ComponentDeadlineEvent"')).rejects.toThrow(refused);
    expect(await prisma.componentDeadlineEvent.findUnique({ where: { id } })).toMatchObject({ kind: 'GIVEN' });
  });

  it('its two guards are expected, and one that is off is reported', async () => {
    expect(await strayDatabaseRules(prisma)).toEqual([]);
    await prisma.$executeRawUnsafe('ALTER TABLE "ComponentDeadlineEvent" DISABLE TRIGGER deadline_history_no_change');
    try {
      expect(await strayDatabaseRules(prisma)).toEqual(['missing trigger deadline_history_no_change']);
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "ComponentDeadlineEvent" ENABLE TRIGGER deadline_history_no_change');
    }
  });
});
