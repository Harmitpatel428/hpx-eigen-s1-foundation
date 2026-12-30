/** What the database itself refuses about statuses and their history, whatever the code above it does. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { strayDatabaseRules } from '../../src/config/stray-db-rules';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

type W = Awaited<ReturnType<typeof seedWorld>>;
let a: W, b: W, mine: string, theirs: string, myStatus: string, theirStatus: string;
const firstOf = async (w: W) => { await prisma.$transaction(tx => ensureDefaultStatusList(tx, w.tenantId)); const l = await prisma.componentStatusList.findFirstOrThrow({ where: { tenantId: w.tenantId }, include: { statuses: { orderBy: { displayOrder: 'asc' } } } }); return [l.id, l.statuses[0].id]; };
beforeAll(async () => { await startServer(); a = await seedWorld(); b = await seedWorld(); [mine, myStatus] = await firstOf(a); [theirs, theirStatus] = await firstOf(b); }, 60_000);
afterAll(stopServer, 60_000);

const status = (over: object = {}) => prisma.componentStatus.create({ data: { tenantId: a.tenantId, listId: mine, stage: 'CLAIM', name: `S ${Math.random()}`, displayOrder: 99, ...over } });
let version = 0;
const line = (over: object = {}) => prisma.componentStatusEvent.create({ data: { tenantId: a.tenantId, selectionId: a.selA, version: ++version, step: 0, kind: 'SELECTED', claimCycle: 1, round: 1, actorUserId: a.manager.user.id, ...over } });
const other = { code: 'P2003' };

describe('two firms: no link can cross', () => {
  it('a status in a list of another firm', () => expect(status({ listId: theirs })).rejects.toMatchObject(other));
  it('an automatic move to a status of another firm, or of another list', async () => {
    await expect(status({ autoNextId: theirStatus })).rejects.toMatchObject(other);
    const second = await prisma.componentStatusList.create({ data: { tenantId: a.tenantId, name: 'Second' } });
    await expect(status({ listId: second.id, autoNextId: myStatus })).rejects.toMatchObject(other);
  });
  it('a component that uses a list, or has a status, of another firm', async () => {
    await expect(prisma.caseTypeComponent.update({ where: { id: a.compA.id }, data: { statusListId: theirs } })).rejects.toMatchObject(other);
    await expect(prisma.docCasePolicyComponent.update({ where: { id: a.selA }, data: { statusId: theirStatus } })).rejects.toMatchObject(other);
  });
  it.each<[string, () => object]>([
    ['component', () => ({ selectionId: b.selA })], ['person', () => ({ actorUserId: b.manager.user.id })],
    ['status before', () => ({ fromStatusId: theirStatus })], ['status after', () => ({ toStatusId: theirStatus })],
  ])('a history line with a %s of another firm', (_n, over) => expect(line(over())).rejects.toMatchObject(other));
  it('a reversal of a line of another component', async () => {
    const { id } = await line();
    await expect(line({ selectionId: a.selB, kind: 'CYCLE_REVERSED', reason: 'x', reversesEventId: id })).rejects.toMatchObject(other);
  });
});

describe('what cannot be saved', () => {
  it.each<[string, object, string]>([
    ['finish and move', { finishes: true, autoNextId: 'mine' }, 'ComponentStatus_moves'], ['finish and next cycle', { finishes: true, startsNextCycle: true }, 'ComponentStatus_moves'],
    ['next cycle without a target', { startsNextCycle: true }, 'ComponentStatus_moves'], ['another stage', { stage: 'X' }, 'ComponentStatus_stage'],
    ['81 characters', { name: 'x'.repeat(81) }, 'ComponentStatus_name_length'], ['a blank name', { name: ' ' }, 'ComponentStatus_name_length'],
  ])('a status: %s', (_n, over, rule) => expect(status(JSON.parse(JSON.stringify(over).replace('"mine"', `"${myStatus}"`)))).rejects.toThrow(rule));
  it('the same name twice in a stage, or a second default list', async () => {
    await expect(status({ stage: 'APPLICATION', name: 'registration  IN process' })).rejects.toMatchObject({ code: 'P2002' });
    await expect(prisma.componentStatusList.create({ data: { tenantId: a.tenantId, name: 'Another', isDefault: true } })).rejects.toMatchObject({ code: 'P2002' });
  });
  it.each([null, '', '   ', 'x'.repeat(301)])('a reversal with the reason %j', async (reason) => {
    const { id } = await line();
    await expect(line({ kind: 'CYCLE_REVERSED', reason, reversesEventId: id })).rejects.toThrow('ComponentStatusEvent_reversal');
  });
  it('a second reversal of the same line', async () => {
    const { id } = await line(), undo = () => line({ kind: 'CYCLE_REVERSED', reason: 'Wrong click', reversesEventId: id });
    await undo();
    await expect(undo()).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('the history', () => {
  it('refuses to be edited, deleted or emptied, and its component, status and person cannot go', async () => {
    const { id } = await line({ toStatusId: myStatus }), words = 'only added to';
    await expect(prisma.componentStatusEvent.update({ where: { id }, data: { kind: 'RESET' } })).rejects.toThrow(words);
    await expect(prisma.componentStatusEvent.delete({ where: { id } })).rejects.toThrow(words);
    await expect(prisma.$executeRawUnsafe('TRUNCATE "ComponentStatusEvent"')).rejects.toThrow(words);
    await expect(prisma.docCasePolicyComponent.delete({ where: { id: a.selA } })).rejects.toMatchObject(other);
    await expect(prisma.componentStatus.delete({ where: { id: myStatus } })).rejects.toMatchObject(other);
    await expect(prisma.user.delete({ where: { id: a.manager.user.id } })).rejects.toBeDefined();
    expect(await strayDatabaseRules(prisma)).toEqual([]);
  });
});

describe('the default list', () => {
  it('is made once, also when asked twice at the same time, and leaves an edited list alone', async () => {
    const w = await seedWorld(), ask = () => prisma.$transaction(tx => ensureDefaultStatusList(tx, w.tenantId));
    expect((await Promise.all([ask(), ask()])).sort()).toEqual([false, true]);
    await prisma.componentStatusList.updateMany({ where: { tenantId: w.tenantId }, data: { name: 'Ours' } });
    expect(await ask()).toBe(false);
    expect(await prisma.componentStatusList.findMany({ where: { tenantId: w.tenantId }, select: { name: true } })).toEqual([{ name: 'Ours' }]);
  });
});
