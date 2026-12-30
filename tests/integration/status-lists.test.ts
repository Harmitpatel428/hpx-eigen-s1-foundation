/** An admin sets up the firm's statuses: what is saved, what is refused, and who may. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { call, mkUser, prisma, seedWorld, startServer, stopServer, uid } from '../helpers/process-world';

const at = '/component-statuses';
async function firm() {
  const w = await seedWorld();
  await prisma.tenantSettings.create({ data: { tenantId: w.tenantId, caseOperationsEngineEnabled: true } });
  await prisma.$transaction(tx => ensureDefaultStatusList(tx, w.tenantId));
  const admin = await mkUser(w.tenantId, ['case-type:view', 'case-type:manage']), reader = await mkUser(w.tenantId, ['case-type:view']);
  const get = async () => (await call('GET', at, admin.token)).body.data;
  const list = (await get()).lists[0];
  const id = (n: number) => list.statuses[n - 1].id as string;
  const patch = (n: number, body: object) => call('PATCH', `${at}/lists/${list.id}/statuses/${id(n)}`, admin.token, body);
  return { ...w, admin, reader, get, list, id, patch };
}
let a: Awaited<ReturnType<typeof firm>>, b: typeof a;
beforeAll(async () => { await startServer(); a = await firm(); b = await firm(); }, 60_000);
afterAll(stopServer, 60_000);

const audits = (tenantId: string) => prisma.auditLog.count({ where: { tenantId, eventType: { startsWith: 'COMPONENT_STATUS' } } });

describe('the setup', () => {
  it('shows the 20 statuses in order, and each component with how many are in work', async () => {
    await prisma.docCasePolicyComponent.update({ where: { id: a.selA }, data: { statusId: a.id(3) } });
    const s = await a.get();
    expect(s.lists).toHaveLength(1);
    expect(s.lists[0].statuses).toHaveLength(20);
    expect(s.lists[0].statuses[8]).toMatchObject({ name: 'Query Replied Submitted', autoNextId: a.id(6) });
    expect(s.components).toEqual([
      { id: a.compA.id, name: 'Comp A', policyName: 'Policy One', listId: null, inWork: 1, withStatus: 1 },
      { id: a.compB.id, name: 'Comp B', policyName: 'Policy One', listId: null, inWork: 1, withStatus: 0 },
    ]);
  });

  it('adds, renames, orders and archives, each with an audit row; a wrong order is refused', async () => {
    const before = await audits(b.tenantId), url = `${at}/lists/${b.list.id}`;
    const added = await call('POST', `${url}/statuses`, b.admin.token, { stage: 'CLAIM', name: '  Money   received ', finishes: true });
    const mine = added.body.data.lists[0].statuses.at(-1);
    expect(mine).toMatchObject({ name: 'Money received', finishes: true, stage: 'CLAIM', archived: false });
    expect((await call('PATCH', `${url}/statuses/${mine.id}`, b.admin.token, { name: 'Paid' })).body.data.lists[0].statuses.at(-1).name).toBe('Paid');
    const ids: string[] = added.body.data.lists[0].statuses.map((s: { id: string }) => s.id);
    const turned = [ids[1], ids[0], ...ids.slice(2)];
    expect((await call('PUT', `${url}/order`, b.admin.token, { ids: turned })).body.data.lists[0].statuses.map((s: { id: string }) => s.id)).toEqual(turned);
    expect((await call('PUT', `${url}/order`, b.admin.token, { ids: ids.slice(1) })).status).toBe(409);
    const gone = await call('PATCH', `${url}/statuses/${mine.id}`, b.admin.token, { archived: true });
    expect(gone.body.data.lists[0].statuses.at(-1)).toMatchObject({ archived: true });
    expect((await call('PATCH', `${url}/statuses/${mine.id}`, b.admin.token, { archived: false })).body.data.lists[0].statuses.at(-1)).toMatchObject({ archived: false, name: 'Paid' });
    expect(await audits(b.tenantId) - before).toBe(5);
  });

  it.each<[string, number, object, number, string]>([
    ['a circle', 6, { autoNextId: 9 }, 400, 'round for ever'], ['finish with next cycle', 20, { finishes: true }, 400, 'not both'],
    ['next cycle without a target', 20, { autoNextId: null }, 400, 'begins with'], ['a used name', 1, { name: 'visit completed' }, 400, 'already has'],
    ['an archived target of a move', 6, { archived: true }, 422, 'moves on to it'], ['81 characters', 1, { name: 'x'.repeat(81) }, 400, 'At most 80'],
    ['a flag that is no flag', 1, { finishes: 'yes' }, 400, 'true or false'], ['a name that is no text', 1, { name: { a: 1 } }, 400, 'must be text'],
  ])('refuses %s and changes nothing', async (_n, n, body: { autoNextId?: number | null }, status, words) => {
    const before = await a.get();
    const r = await a.patch(n, body.autoNextId ? { autoNextId: a.id(body.autoNextId) } : body);
    expect([r.status, r.body.message]).toEqual([status, expect.stringContaining(words)]);
    expect(await a.get()).toEqual(before);
  });

  it('two admins cannot close a circle together', async () => {
    const w = await firm();
    const r = await Promise.all([w.patch(1, { autoNextId: w.id(2) }), w.patch(2, { autoNextId: w.id(1) })]);
    expect(r.map(x => x.status).sort()).toEqual([200, 400]);
  });
});

describe('several lists', () => {
  it('a component gets one; it then cannot be archived, nor can the default; an unused one can', async () => {
    const w = await firm(), post = (p: string, body: object) => call('POST', `${at}${p}`, w.admin.token, body);
    const made = (await post('/lists', { name: 'Loans' })).body.data.lists.find((l: { name: string }) => l.name === 'Loans');
    const use = (listId: string | null) => call('PUT', `${at}/components/${w.compA.id}/list`, w.admin.token, { listId });
    const change = (id: string, body: object) => call('PATCH', `${at}/lists/${id}`, w.admin.token, body);
    expect((await use(made.id)).body.message).toContain('Add a status to this list first');
    expect((await change(made.id, { isDefault: true })).status).toBe(422);
    await post(`/lists/${made.id}/statuses`, { stage: 'APPLICATION', name: 'Asked' });
    expect((await use(made.id)).body.data.components[0].listId).toBe(made.id);
    expect((await change(made.id, { archived: true })).body.message).toContain('Comp A (Policy One)');
    expect((await change(w.list.id, { archived: true })).body.message).toContain('default list');
    expect((await change(made.id, { name: 'STANDARD  list' })).status).toBe(409);
    const flipped = await change(made.id, { isDefault: true });
    expect(flipped.body.data.lists.map((l: { name: string; isDefault: boolean }) => [l.name, l.isDefault])).toEqual([['Loans', true], ['Standard list', false]]);
    expect((await use(null)).body.data.components[0].listId).toBeNull();
    expect((await change(w.list.id, { archived: true })).body.data.lists).toHaveLength(1);
  });
});

describe('who may', () => {
  const writes = (x: typeof a): [Parameters<typeof call>[0], string, object][] => [
    ['POST', '/lists', { name: 'X' }], ['PATCH', `/lists/${x.list.id}`, { name: 'X' }], ['PUT', `/lists/${x.list.id}/order`, { ids: x.list.statuses.map((s: { id: string }) => s.id) }],
    ['POST', `/lists/${x.list.id}/statuses`, { stage: 'CLAIM', name: 'X' }], ['PATCH', `/lists/${x.list.id}/statuses/${x.id(1)}`, { name: 'X' }], ['PUT', `/components/${x.compA.id}/list`, { listId: null }],
  ];
  it('refuses every write to a reader, and everything to Process people and strangers', async () => {
    for (const [m, p, body] of writes(a)) for (const token of [a.reader.token, a.manager.token, a.execA.token, undefined])
      expect([m, p, (await call(m, at + p, token, body)).status]).toEqual([m, p, token ? 403 : 401]);
    expect((await call('GET', at, a.reader.token)).status).toBe(200);
    expect((await call('GET', at, a.execA.token)).status).toBe(403);
  });
  it('another firm finds nothing: not to change, not to link, not to move on to', async () => {
    const before = await a.get();
    for (const [m, p, body] of writes(a).slice(1)) expect([p, (await call(m, at + p, b.admin.token, body)).status]).toEqual([p, 404]);
    expect((await call('PUT', `${at}/components/${b.compA.id}/list`, b.admin.token, { listId: a.list.id })).status).toBe(404);
    expect((await b.patch(1, { autoNextId: a.id(2) })).status).toBe(400);
    expect((await call('PATCH', `${at}/lists/${b.list.id}/statuses/${a.id(1)}`, b.admin.token, { name: 'X' })).status).toBe(404);
    expect((await call('PATCH', `${at}/lists/${uid()}`, b.admin.token, { name: 'X' })).status).toBe(404);
    expect(await a.get()).toEqual(before);
    expect(JSON.stringify(await b.get())).not.toContain(a.tenantId);
  });
});

it('a component that is off, or of an archived case type, is still shown while it has its own list or work', async () => {
  const c = await firm();
  await prisma.caseTypeComponent.update({ where: { id: c.compA.id }, data: { isActive: false } });
  await prisma.docCasePolicyComponent.updateMany({ where: { componentId: c.compB.id }, data: { deletedAt: new Date() } });
  await prisma.caseTypeComponent.update({ where: { id: c.compB.id }, data: { isActive: false } });
  expect((await c.get()).components).toEqual([expect.objectContaining({ id: c.compA.id, off: true, inWork: 1 })]);
  const second = await prisma.componentStatusList.create({ data: { tenantId: c.tenantId, name: 'Own' } });
  await prisma.caseTypeComponent.update({ where: { id: c.compB.id }, data: { statusListId: second.id } });
  expect((await c.get()).components.map((x: { id: string }) => x.id)).toEqual([c.compA.id, c.compB.id]);
});
it('an archived status spoils nothing, and an empty next status is refused in words', async () => {
  const c = await firm();
  expect((await c.patch(20, { archived: true })).status).toBe(200);
  expect((await c.patch(14, { finishes: true, autoNextId: null })).status).toBe(200);
  expect((await c.patch(20, { archived: false })).status).toBe(400); // it would now start a cycle on a status that completes
  expect((await c.patch(1, { autoNextId: '' })).status).toBe(400);
});
