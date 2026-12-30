/** Every address of the component statuses, by every built-in role of three departments, with the records of its own firm and of another one. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { extras } from '../../src/services/component-holder.service';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { PRESET_ROLES } from '../../src/domain/preset-roles';
import { call, mkUser, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

type Firm = Awaited<ReturnType<typeof firm>>;
let ours: Firm, theirs: Firm;
const people: Record<string, string> = {};
const SECRET = 'SECRET-OF-THE-OTHER-FIRM';

async function firm(secret = '') {
  const w = await seedWorld(), tenantId = w.tenantId;
  await prisma.$transaction(tx => ensureDefaultStatusList(tx, tenantId));
  await prisma.tenantSettings.create({ data: { tenantId, caseOperationsEngineEnabled: true } });
  const list = await prisma.componentStatusList.findFirstOrThrow({ where: { tenantId }, include: { statuses: { orderBy: { displayOrder: 'asc' } } } });
  if (secret) await prisma.componentStatusList.update({ where: { id: list.id }, data: { name: secret } });
  if (secret) await prisma.componentStatus.updateMany({ where: { id: list.statuses[13].id }, data: { name: secret } });
  // Component A: in work, its first claim cycle ended, so that there is something to reverse.
  await prisma.docCasePolicyComponent.update({ where: { id: w.selA }, data: { assignedTo: w.execA.user.id, assignedAt: new Date(), processStatus: 'IN_PROGRESS', statusId: list.statuses[13].id, claimCycle: 2, round: 2, statusVersion: 2 } });
  await prisma.componentStatusEvent.createMany({ data: [
    { tenantId, selectionId: w.selA, version: 2, step: 0, kind: 'SELECTED', claimCycle: 1, round: 1, actorUserId: w.execA.user.id, toStatusId: list.statuses[19].id, toName: secret || 'x' },
    { tenantId, selectionId: w.selA, version: 2, step: 1, kind: 'CYCLE_ENDED', claimCycle: 1, round: 1, actorUserId: w.execA.user.id, endedOn: new Date('2026-12-01') },
  ] });
  return { ...w, list: list.id, statuses: list.statuses.map(s => s.id) };
}

beforeAll(async () => {
  extras.on = false; await startServer();
  [ours, theirs] = [await firm(), await firm(SECRET)];
  for (const name of Object.keys(PRESET_ROLES)) people[name] = (await mkUser(ours.tenantId, [...(PRESET_ROLES as Record<string, readonly string[]>)[name]])).token;
  people.admin = (await mkUser(ours.tenantId, (await prisma.permission.findMany({ select: { slug: true } })).map(p => p.slug), true)).token;
  people.assignee = ours.execA.token;
}, 120_000);
afterAll(async () => { extras.on = true; await stopServer(); }, 60_000);

type Try = [method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: (f: Firm) => string, body: (f: Firm) => object];
const READS: Try[] = [
  ['GET', f => `/process/components/${f.selA}`, () => ({})], ['GET', f => `/process/components/${f.selA}/statuses`, () => ({})], ['GET', f => `/process/components/${f.selA}/history`, () => ({})], ['GET', f => `/process/cases/${f.caseId}`, () => ({})],
];
const WORK: Try[] = [
  ['POST', f => `/process/components/${f.selA}/status`, f => ({ statusId: f.statuses[14], leadsTo: f.statuses[14], version: 2 })],
  ['POST', f => `/process/components/${f.selA}/status/reverse`, () => ({ version: 2, reason: 'x' })],
];
const SETUP: Try[] = [
  ['PATCH', f => `/component-statuses/lists/${f.list}`, () => ({ name: 'Taken over' })],
  ['PUT', f => `/component-statuses/lists/${f.list}/order`, f => ({ ids: [...f.statuses].reverse() })],
  ['POST', f => `/component-statuses/lists/${f.list}/statuses`, () => ({ name: 'Taken over', stage: 'CLAIM' })],
  ['PATCH', f => `/component-statuses/lists/${f.list}/statuses/${f.statuses[0]}`, () => ({ name: 'Taken over' })],
  ['PUT', f => `/component-statuses/components/${f.compB.id}/list`, f => ({ listId: f.list })],
];
/** Everything of a firm that these addresses can touch. */
const all = async ({ tenantId }: Firm) => JSON.stringify(await Promise.all([
  prisma.componentStatusList.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.componentStatus.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.componentStatusEvent.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }),
  prisma.docCasePolicyComponent.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.caseTypeComponent.findMany({ where: { tenantId }, orderBy: { id: 'asc' } }), prisma.componentDeadline.findMany({ where: { tenantId } }),
]));

it('with the ids of another firm: refused for every role, nothing told, nothing changed', async () => {
  const before = await all(theirs), let_in: string[] = [];
  for (const [who, token] of Object.entries(people)) for (const [method, path, body] of [...READS, ...WORK, ...SETUP]) {
    const r = await call(method, path(theirs), token, body(theirs)), text = JSON.stringify(r.body);
    if (![403, 404].includes(r.status) || text.includes(SECRET)) let_in.push(`${who} ${method} ${path(theirs)}: ${r.status}`);
  }
  expect(let_in).toEqual([]);
  expect(await all(theirs)).toBe(before);
}, 60_000);

it('own records, but links into another firm: refused', async () => {
  const before = await all(ours), { admin } = people;
  const tries = [
    await call('POST', `/process/components/${ours.selA}/status`, admin, { statusId: theirs.statuses[14], leadsTo: theirs.statuses[14], version: 2 }),
    await call('PATCH', `/component-statuses/lists/${ours.list}/statuses/${ours.statuses[0]}`, admin, { autoNextId: theirs.statuses[1] }),
    await call('PATCH', `/component-statuses/lists/${ours.list}/statuses/${theirs.statuses[0]}`, admin, { name: 'x' }),
    await call('PUT', `/component-statuses/components/${ours.compB.id}/list`, admin, { listId: theirs.list }),
    await call('PUT', `/component-statuses/lists/${ours.list}/order`, admin, { ids: [theirs.statuses[0], ...ours.statuses.slice(1)] }),
  ];
  expect(tries.filter(t => t.status < 400).length).toBe(0);
  expect(tries.map(t => JSON.stringify(t.body)).join()).not.toContain(SECRET);
  expect(await all(ours)).toBe(before);
});

it('lists, searches and counts show only the own firm', async () => {
  for (const [who, token] of Object.entries(people)) for (const path of ['/component-statuses', '/process/cases', '/process/cases?status=late-components', '/process/cases?status=needs-dates', `/process/cases?search=${SECRET}`, '/process/component-counts', '/process/components/mine']) {
    const r = await call('GET', path, token);
    expect([who, path, [200, 403].includes(r.status), JSON.stringify(r.body).includes(SECRET)]).toEqual([who, path, true, false]);
  }
});

it('own firm: only its assignee and Process managers work on it, only managers see the history and reverse, only admins set up', async () => {
  const may = async (tries: Try[]) => {
    const out: Record<string, number[]> = {};
    for (const [who, token] of Object.entries(people)) { out[who] = []; for (const [m, p, b] of tries) out[who].push((await call(m, p(ours), token, { ...b(ours), version: -1, reason: '', ids: [] })).status); }
    return out;
  };
  // Broken on purpose where it writes: 400, 409 or 422 means "you may, but not like this", so nothing is changed.
  const reads = await may(READS), work = await may(WORK);
  for (const who of Object.keys(people)) {
    const manager = ['admin', 'Process Manager'].includes(who), assignee = who === 'assignee';
    expect([who, reads[who][0] < 400, reads[who][1] < 400, reads[who][2] < 400]).toEqual([who, manager || assignee, manager || assignee, manager]);
    expect([who, ![403, 404].includes(work[who][0]), ![403, 404].includes(work[who][1])]).toEqual([who, manager || assignee, manager]);
    const setup = (await call('POST', '/component-statuses/lists', people[who], { name: '' })).status;
    expect([who, setup]).toEqual([who, who === 'admin' ? 400 : 403]);
  }
}, 60_000);
