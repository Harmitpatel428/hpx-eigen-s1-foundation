/** What the database itself refuses about filings and requests to stop. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { prisma, seedWorld, startServer, stopServer, uid } from '../helpers/process-world';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
type W = Awaited<ReturnType<typeof seedWorld>>;
let a: W, b: W;

beforeAll(async () => {
  await startServer();
  [a, b] = [await seedWorld(), await seedWorld()];
}, 60_000);
afterAll(stopServer, 60_000);

const other = { code: 'P2003' }, twice = { code: 'P2002' };
const file = (over: object = {}) => prisma.componentFiling.create({
  data: { tenantId: a.tenantId, selectionId: a.selA, round: 1, number: 'GJ-1', numberKey: 'GJ-1', filedOn: day('2027-01-25'), filedBy: a.execA.user.id, uploadId: uid(), storageKey: 'k', originalFilename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1, checksum: 'c', ...over },
});
const ask = (over: object = {}) => prisma.componentStop.create({ data: { tenantId: a.tenantId, selectionId: a.selA, round: 1, reason: 'Withdrew', askedBy: a.execA.user.id, ...over } });
const checked = { checkedBy: '', checkedAt: new Date() };

describe('two firms', () => {
  it('refuses a filing on a component, by a person, or checked by a person of another firm', async () => {
    await expect(file({ selectionId: b.selA })).rejects.toMatchObject(other);
    await expect(file({ filedBy: b.execA.user.id })).rejects.toMatchObject(other);
    await expect(file({ ...checked, checkedBy: b.manager.user.id })).rejects.toMatchObject(other);
  });
  it('refuses a stop on a component, asked by a person, or answered by a person of another firm', async () => {
    await expect(ask({ selectionId: b.selA })).rejects.toMatchObject(other);
    await expect(ask({ askedBy: b.execA.user.id })).rejects.toMatchObject(other);
    await expect(ask({ answeredBy: b.manager.user.id, endedAt: new Date() })).rejects.toMatchObject(other);
  });
});

describe('a filing', () => {
  it('refuses the filer as checker', async () => {
    await expect(file({ ...checked, checkedBy: a.execA.user.id })).rejects.toThrow('ComponentFiling_checker_is_not_filer');
  });
  it('refuses "wrong" without a checker or without words, a checker without a time, an empty number', async () => {
    await expect(file({ wrong: 'No such number' })).rejects.toThrow('ComponentFiling_check_is_whole');
    await expect(file({ ...checked, checkedBy: a.manager.user.id, wrong: '  ' })).rejects.toThrow('ComponentFiling_check_is_whole');
    await expect(file({ checkedBy: a.manager.user.id })).rejects.toThrow('ComponentFiling_check_is_whole');
    await expect(file({ number: '  ' })).rejects.toThrow('ComponentFiling_number_given');
  });
  it('allows one standing filing in a round, one more after it was sent back, and one in the next round', async () => {
    await file({ ...checked, checkedBy: a.manager.user.id, wrong: 'No such number' });
    const standing = await file();
    await expect(file()).rejects.toMatchObject(twice);
    await expect(file({ round: 2 })).resolves.toBeTruthy();
    await prisma.componentFiling.update({ where: { id: standing.id }, data: { checkedBy: a.manager.user.id, checkedAt: new Date() } });
    await expect(file()).rejects.toMatchObject(twice);
  });
});

describe('a request to stop', () => {
  it('refuses who asked as the one who answers, an answer that has no end, a refusal by nobody, an empty reason', async () => {
    await expect(ask({ answeredBy: a.execA.user.id, endedAt: new Date() })).rejects.toThrow('ComponentStop_second_person');
    await expect(ask({ answeredBy: a.manager.user.id })).rejects.toThrow('ComponentStop_answer_is_whole');
    await expect(ask({ endedAt: new Date(), refusal: 'No' })).rejects.toThrow('ComponentStop_answer_is_whole');
    await expect(ask({ reason: ' ' })).rejects.toThrow('ComponentStop_reason_given');
  });
  it('allows one open request, and another once it has ended', async () => {
    const one = await ask();
    await expect(ask()).rejects.toMatchObject(twice);
    await prisma.componentStop.update({ where: { id: one.id }, data: { endedAt: new Date() } });
    await expect(ask()).resolves.toBeTruthy();
  });
});

it('a component starts in round 1 and is not stopped', async () => {
  expect(await prisma.docCasePolicyComponent.findUniqueOrThrow({ where: { id: a.selB } })).toMatchObject({ round: 1, stoppedAt: null });
});
