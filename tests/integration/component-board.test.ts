/** Process, one line for each component: the list, its figures, Tracking and a person's own filters. */
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { extras } from '../../src/services/component-holder.service';
import { ensureDefaultStatusList } from '../../src/domain/default-statuses';
import { today } from '../../src/domain/billing';
import { call, EXEC_PERMS, get, mkUser, post, prisma, seedWorld, startServer, stopServer } from '../helpers/process-world';

const day = (n: number) => new Date(today().getTime() + n * 86_400_000);
type W = Awaited<ReturnType<typeof seedWorld>>;
let w: W, other: W, comps: Record<string, string>;
type Part = { of: string; due?: number; who?: string | null; done?: number };
async function addCase(company: string, parts: Part[], over: object = {}, world = w, ids = comps) {
  const { tenantId, manager, execA } = world;
  const lead = await prisma.lead.create({ data: { tenantId, firstName: 'Nisha', lastName: `Mehta ${company}`, company } });
  const c = await prisma.docCase.create({ data: { tenantId, leadId: lead.id, createdBy: manager.user.id, caseNumber: `T-${Math.random().toString(36).slice(2, 12)}`, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED', processAssignedTo: manager.user.id, processHandoffAt: new Date(), ...over } });
  const types = await prisma.caseTypeComponent.findMany({ where: { id: { in: parts.map(p => ids[p.of]) } } }), sels: string[] = [];
  for (const caseTypeId of new Set(types.map(t => t.caseTypeId))) {
    const a = await prisma.docCasePolicyAssignment.create({ data: { tenantId, caseId: c.id, caseTypeId, createdBy: manager.user.id } });
    for (const p of parts.filter(p => types.find(t => t.id === ids[p.of])!.caseTypeId === caseTypeId)) {
      const s = await prisma.docCasePolicyComponent.create({ data: { tenantId, caseId: c.id, policyAssignmentId: a.id, componentId: ids[p.of], assignedTo: p.who === undefined ? execA.user.id : p.who, ...(p.done !== undefined && { processStatus: 'COMPLETED', statusChangedAt: new Date(Date.now() - p.done * 86_400_000) }) } });
      sels.push(s.id);
      if (p.due !== undefined) await prisma.componentDeadline.create({ data: { tenantId, selectionId: s.id, setBy: manager.user.id, source: 'x', proposedDate: day(p.due), actualDate: day(p.due + 7) } });
    }
  }
  return { id: c.id, sels };
}
let mafia: { id: string; sels: string[] };
beforeAll(async () => {
  extras.on = false;
  await startServer();
  w = await seedWorld(); other = await seedWorld();
  const setUp = async (world: W) => {
    await prisma.$transaction(tx => ensureDefaultStatusList(tx, world.tenantId));
    await prisma.tenantSettings.upsert({ where: { tenantId: world.tenantId }, create: { tenantId: world.tenantId, caseOperationsEngineEnabled: true }, update: { caseOperationsEngineEnabled: true } });
    await prisma.docCase.updateMany({ where: { tenantId: world.tenantId }, data: { deletedAt: new Date() } });
    await prisma.user.update({ where: { id: world.execA.user.id }, data: { firstName: 'Ravi', lastName: 'Kumar' } });
    await prisma.user.update({ where: { id: world.execB.user.id }, data: { firstName: 'Priya', lastName: 'Nair' } });
    const ids: Record<string, string> = {}, msme = await prisma.caseType.create({ data: { tenantId: world.tenantId, key: 'm', name: 'MSME  Policy', status: 'ACTIVE' } }), tex = await prisma.caseType.create({ data: { tenantId: world.tenantId, key: 't', name: 'Textile Policy 2024', status: 'ACTIVE' } });
    for (const [name, caseTypeId] of [['Interest', msme.id], ['EDE', msme.id], ['PCC', msme.id], ['Capital  Subsidy', tex.id]]) ids[name] = (await prisma.caseTypeComponent.create({ data: { tenantId: world.tenantId, caseTypeId, name } })).id;
    return ids;
  };
  comps = await setUp(w); const theirs = await setUp(other), B = w.execB.user.id;
  mafia = await addCase('The Mafia Steel', [{ of: 'Interest', due: -4 }, { of: 'EDE', due: 5, who: B }, { of: 'PCC', due: 20 }]);
  await addCase('G. RIDDHANSH PRIVATE LIMITED', [{ of: 'Interest', due: 2, done: 1 }, { of: 'PCC', due: 0, who: B }, { of: 'EDE', who: null }]);
  await addCase('Sample 100% Textiles', [{ of: 'Capital  Subsidy', due: -1, who: w.manager.user.id }, { of: 'Interest' }, { of: 'EDE', due: 7, who: null }, { of: 'PCC', done: 45 }]);
  await addCase('Example Packaging', [{ of: 'Interest', due: -9, who: null }], { status: 'PENDING_PROCESS_REVIEW', processHandoffState: 'PENDING_REVIEW' });
  await addCase('Back Again', [{ of: 'PCC' }], { status: 'RETURNED_TO_DOCUMENTATION', processHandoffState: 'RETURNED' });
  await addCase('Demo Foods', [], { dueDate: day(-3) });
  await addCase('Demo Mills', [{ of: 'EDE', due: -5 }], { processHandoffState: 'COMPLETED', processCompletedAt: new Date() });
  await addCase('Theirs', [{ of: 'Interest', due: -3 }], {}, other, theirs);
  const doc = await prisma.docCaseDocument.create({ data: { tenantId: w.tenantId, caseId: mafia.id, name: 'Paper', processRequirementStatus: 'BLOCKED' } });
  const sel = await prisma.docCasePolicyComponent.findUniqueOrThrow({ where: { id: mafia.sels[0] } });
  await prisma.docCaseDocumentComponentSource.create({ data: { tenantId: w.tenantId, caseId: mafia.id, documentId: doc.id, policyAssignmentId: sel.policyAssignmentId, policyComponentId: sel.id, componentId: sel.componentId } });
}, 60_000);
afterAll(stopServer, 60_000);

const board = async (q = '', token = w.manager.token) => { const r = await get(`/components${q}`, token); expect([q, r.status, r.body.message]).toEqual([q, 200, undefined]); return r.body.data; };
type Row = { selectionId?: string; group: number; componentName?: string; case: { company: string }; assignee?: { name: string } | null };
const said = (d: { rows: Row[] }) => d.rows.map(r => `${r.group} ${r.case.company.split(' ')[1] ?? r.case.company} ${r.componentName ?? '-'}`);

describe('the list', () => {
  it('one line for each component with its own person, overdue first, then the nearest day; a case without components keeps its line', async () => {
    const d = await board();
    expect(said(d)).toEqual([
      '0 Mafia Interest', '0 100% Capital  Subsidy', '1 RIDDHANSH PCC', '1 Mafia EDE', '1 100% EDE', '2 RIDDHANSH EDE', '3 100% Interest',
      expect.stringMatching(/^4/), expect.stringMatching(/^4/), expect.stringMatching(/^4/), '5 Mafia PCC', expect.stringMatching(/^6/), expect.stringMatching(/^6/), expect.stringMatching(/^6/),
    ]);
    expect([d.total, d.components, d.cases]).toEqual([14, 13, 7]);
    expect(d.rows.slice(0, 4).map((r: Row) => r.assignee?.name)).toEqual(['Ravi Kumar', w.manager.user.email.split('@')[0], 'Priya Nair', 'Priya Nair']);
    expect(d.rows[0]).toMatchObject({ papers: { received: 0, blocked: 1, total: 1 }, status: null, usualNext: 'Registration in Process', canChangeStatus: true, deadline: { proposedDate: expect.any(String) } });
    expect(d.rows.find((r: Row) => r.case.company === 'Demo Foods').owner).toBeTruthy();
    expect(d.counts).toMatchObject({ n: 13, open: 8, late: 2, today: 1, week: 3, undated: 1, nobody: 2, blocked: 1, done: 3, recent: 1, waiting: 2 });
  });

  it('every page together is the whole list, each line once, in every order', async () => {
    for (const sort of ['urgent', 'company', 'person', 'newest']) {
      const all: string[] = [];
      for (let page = 1; page <= 5; page++) all.push(...(await board(`?sort=${sort}&pageSize=3&page=${page}`)).rows.map((r: Row & { case: { id: string } }) => r.selectionId ?? r.case.id));
      expect([sort, all.length, new Set(all).size]).toEqual([sort, 14, 14]);
    }
    const byFirm = (await board('?sort=company')).rows.map((r: Row) => r.case.company.toLowerCase());
    expect(byFirm).toEqual([...byFirm].sort());
    const past = await board('?page=9&pageSize=4'); expect([past.page, past.rows.length, past.total]).toEqual([4, 2, 14]);
  });

  it('folded sections are counted, but their lines take no room on any page', async () => {
    const whole = await board('?pageSize=100'), figures = ({ total, components, cases, groups, counts }: Record<string, unknown>) => ({ total, components, cases, groups, counts });
    for (const folded of [[1], [4, 6], [0, 1, 2, 3, 4, 5, 6, 7]]) {
      const want = whole.rows.filter((r: Row) => !folded.includes(r.group)), got: Row[] = [], last = Math.max(1, Math.ceil(want.length / 3));
      for (let page = 1; page <= last; page++) { const d = await board(`?folded=${folded}&pageSize=3&page=${page}`); expect(figures(d)).toEqual(figures(whole)); expect([d.page, d.folded]).toEqual([page, folded]); if (page < last) expect(d.rows).toHaveLength(3); got.push(...d.rows); }
      expect([folded, got]).toEqual([folded, want]); expect((await board(`?folded=${folded}&pageSize=3&page=9`)).page).toBe(last);
    }
    expect(said(await board('?folded=1', w.execB.token))).toEqual([]);
    expect(await board('?folded=')).toEqual(await board());
  });

  it('a figure is what its list shows', async () => {
    const { counts } = await board();
    for (const s of ['open', 'late', 'today', 'week', 'undated', 'nobody', 'blocked', 'done', 'recent']) expect([s, (await board(`?state=${s}`)).total]).toEqual([s, counts[s]]);
    for (const [b, n] of [['incoming', 1], ['processing', 9 + 2], ['completed', 1], ['returned', 1], ['overdue', 1]]) expect([b, (await board(`?bucket=${b}`)).total]).toEqual([b, n]);
    expect((await board('?bucket=processing&state=late')).total).toBe(2);
    expect((await board(`?person=${w.execB.user.id}&state=week`)).total).toBe(2);
    expect((await board(`?person=none&state=open`)).total).toBe(2);
    expect(await board(`?caseId=${mafia.id}`)).toMatchObject({ total: 3, counts: { n: 3, late: 1 } });
  });

  it.each([['mafia', 3], ['nisha mehta', 14], ['ravi kumar', 7], ['PCC', 4], ['capital subsidy', 1], ['textile', 4], ['100%', 4], ['%', 4], ['_', 0], ["o'x", 0], ['\\', 0], ['zz', 0]])('search %j finds %i', async (q, n) => {
    expect((await board(`?search=${encodeURIComponent(q)}`)).total).toBe(n);
  });

  it('unusable questions are refused in words', async () => {
    for (const q of ['state=x', 'bucket=late-components', 'sort=x', 'person=1', 'folded=8', 'folded=1,', 'folded=1;2', 'folded=1&folded=2', 'caseId=x', 'filterId=1', 'search=a&search=b', `search=${'x'.repeat(201)}`, 'search=%00']) expect([q, (await get(`/components?${q}`, w.manager.token)).status]).toEqual([q, 400]);
  });

  it('completing or reassigning one changes nothing on the others of its company', async () => {
    const at = async () => Object.fromEntries((await board(`?caseId=${mafia.id}`)).rows.map((r: Row) => [r.selectionId, r])), before = await at();
    await post(`/components/${mafia.sels[1]}/assign`, w.manager.token, { assigneeUserId: w.execA.user.id });
    const after = await at();
    expect(after[mafia.sels[1]].assignee.name).toBe('Ravi Kumar');
    for (const id of [mafia.sels[0], mafia.sels[2]]) expect(after[id]).toEqual(before[id]);
    await post(`/components/${mafia.sels[1]}/assign`, w.manager.token, { assigneeUserId: w.execB.user.id });
  });
});

describe('nothing is forgotten', () => {
  const row = async (id: string, q = '') => (await board(`?pageSize=100${q}`)).rows.find((r: Row) => r.selectionId === id);
  it('a case with every component finished, but not itself completed, stands before the ones on track, until it is completed', async () => {
    const c = await addCase('Zz Finished', [{ of: 'Interest', done: 1 }, { of: 'PCC', done: 2 }]), d = await board('?pageSize=100');
    const at = (g: number) => d.rows.findIndex((r: Row) => r.group === g);
    expect([d.groups[7], (await row(c.sels[0])).group]).toEqual([2, 7]); expect(at(4)).toBeLessThan(at(7)); expect(at(7)).toBeLessThan(at(5));
    expect((await board('?state=done')).total).toBe(d.counts.done);
    await prisma.docCasePolicyComponent.update({ where: { id: c.sels[0] }, data: { processStatus: 'IN_PROGRESS' } }); expect((await row(c.sels[1])).group).toBe(6);
    await prisma.docCasePolicyComponent.update({ where: { id: c.sels[0] }, data: { processStatus: 'COMPLETED' } }); await prisma.docCase.update({ where: { id: c.id }, data: { processHandoffState: 'COMPLETED' } }); expect((await row(c.sels[1])).group).toBe(6);
    await prisma.docCase.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
  });
  it('what somebody who left still has counts as unassigned, everywhere alike', async () => {
    const was = (await board()).counts, id = w.execB.user.id, held = (await board(`?state=open&person=${id}`)).total;
    await prisma.user.update({ where: { id }, data: { status: 'SUSPENDED' } });
    try {
      const d = await board('?state=nobody'), t = (await get('/components/tracking', w.manager.token)).body.data;
      expect(held).toBeGreaterThan(0); expect([d.total, d.counts.nobody, t.total.nobody]).toEqual(Array(3).fill(was.nobody + held)); expect(d.rows.filter((r: { assignee?: { left?: true } }) => r.assignee?.left)).toHaveLength(held);
    } finally { await prisma.user.update({ where: { id }, data: { status: 'ACTIVE' } }); }
  });
});

describe('who sees what', () => {
  it('staff get their own components only, whatever they ask for', async () => {
    const own = await board('', w.execB.token);
    expect(said(own)).toEqual(['1 RIDDHANSH PCC', '1 Mafia EDE']);
    expect(own.counts).toMatchObject({ n: 2, late: 0, week: 2 });
    for (const q of [`?person=${w.execA.user.id}`, '?person=none', `?caseId=${mafia.id}&state=late`]) expect((await board(q, w.execB.token)).total).toBe(0);
    expect((await board('?bucket=processing&mine=0', w.execB.token)).total).toBe(2);
    expect((await get('/components/tracking', w.execB.token)).status).toBe(403);
    expect(said(await board('?mine=1'))).toEqual(['0 100% Capital  Subsidy']);
    expect((await board('?mine=1&state=done', w.execA.token)).total).toBe(3);
  });
  it('a person who cannot have components gets none, and no permission gets nothing', async () => {
    const reader = await mkUser(w.tenantId, ['process:view']), nobody = await mkUser(w.tenantId, ['lead:view']);
    expect((await board('', reader.token)).total).toBe(0);
    for (const p of ['/components', '/components/tracking', '/filters/names']) { expect((await get(p, nobody.token)).status).toBe(403); expect((await get(p)).status).toBe(401); }
  });
  it('another firm sees none of it, also with our ids', async () => {
    const o = other.manager.token;
    expect(said(await board('', o))).toEqual(['0 Theirs Interest']);
    for (const q of [`caseId=${mafia.id}`, `person=${w.execA.user.id}`, `componentId=${comps.Interest}`, 'search=mafia']) expect([q, (await board(`?${q}`, o)).total]).toEqual([q, 0]);
    const t = (await get('/components/tracking', o)).body.data;
    expect([t.people.length, t.components.length, t.total.n]).toEqual([1, 1, 1]);
  });
});

it('Tracking: every number, by person and by component, is what its list shows', async () => {
  const t = (await get('/components/tracking', w.manager.token)).body.data;
  expect(t.people[0]).toMatchObject({ key: null, open: 2 });
  expect(t.total).toMatchObject({ open: 8, late: 2, waiting: 2 });
  let asked = 0;
  for (const [list, param] of [['people', 'person'], ['components', 'componentId']]) for (const row of t[list]) for (const s of ['open', 'late', 'week', 'undated', 'nobody', 'blocked', 'recent']) {
    expect([row.name, s, (await board(`?${param}=${row.key ?? 'none'}&state=${s}`)).total]).toEqual([row.name, s, row[s]]); asked++;
  }
  expect(asked).toBeGreaterThan(40);
  for (const s of ['open', 'late', 'week', 'recent']) expect(t.people.reduce((n: number, p: Record<string, number>) => n + p[s], 0)).toBe(t.total[s]);
});

describe('own filters', () => {
  const make = (body: object, token = w.manager.token) => call('POST', '/process/filters', token, body);
  const mine = async (token = w.manager.token) => (await board('?pageSize=1', token)).filters as { id: string; name: string; count: number }[];
  it('finds by words in component and policy, whatever the capitals and spaces, by ticks, and components added later', async () => {
    const harmit = (await make({ name: '  Harmit ', words: ['INTEREST', ' p c c', 'pcc', 'PCC '] })).body.data;
    expect(harmit).toMatchObject({ name: 'Harmit', words: ['INTEREST', 'p c c', 'pcc'], picks: [] });
    expect((await board(`?filterId=${harmit.id}`)).total).toBe(8);
    const byName = (await make({ name: 'msme policy' })).body.data; // no words: it looks for its own name
    expect((await board(`?filterId=${byName.id}`)).total).toBe(12);
    const ticked = (await make({ name: 'Ticked', picks: [comps['Capital  Subsidy']] })).body.data;
    expect((await board(`?filterId=${ticked.id}`)).total).toBe(1);
    expect((await mine()).map(f => [f.name, f.count])).toEqual([['Harmit', 8], ['msme policy', 12], ['Ticked', 1]]);
    const { caseTypeId } = await prisma.caseTypeComponent.findUniqueOrThrow({ where: { id: comps.EDE } });
    const later = { ...comps, later: (await prisma.caseTypeComponent.create({ data: { tenantId: w.tenantId, caseTypeId, name: 'New INTEREST part' } })).id };
    const { id } = await addCase('Later', [{ of: 'later', due: 3 }], {}, w, later);
    expect((await board(`?filterId=${harmit.id}&caseId=${id}`)).total).toBe(1);
    await prisma.docCase.update({ where: { id }, data: { deletedAt: new Date() } });
    expect((await board(`?filterId=${harmit.id}&state=late`)).total).toBe(1);
  });
  it('says beforehand what it would show', async () => {
    const ask = async (body: object, token = w.manager.token) => (await call('POST', '/process/filters/try', token, body)).body.data;
    expect(await ask({ name: 'x', words: ['interest', 'pcc'] })).toEqual({ components: 8, cases: 5, names: ['Interest', 'PCC'] });
    expect(await ask({ name: 'Harmit' })).toEqual({ components: 0, cases: 0, names: [] });
    expect(await ask({ name: '' })).toEqual({ components: 0, cases: 0, names: [] });
    expect(await ask({ name: 'x', words: ['interest', 'pcc'] }, w.execB.token)).toEqual({ components: 1, cases: 1, names: ['PCC'] });
  });
  it('blank, double and too long names, unknown ticks and more than 30 are refused in words', async () => {
    for (const [body, status, words] of [[{ name: '  ' }, 400, 'Enter a name.'], [{}, 400, 'Enter a name.'], [{ name: 'hARMIT  ' }, 409, 'already have'], [{ name: 'x'.repeat(41) }, 400, '40'], [{ name: 'a', words: 'b' }, 400, 'list'], [{ name: 'a\u0000b' }, 400, 'cannot'], [{ name: '\ud800x' }, 400, 'cannot'], [{ name: '\u200b\u200d' }, 400, 'Enter a name.'], [{ name: 'Har\u200bmit' }, 409, 'already have'], [{ name: 'Har\u200dmit' }, 409, 'already have'], [{ name: 'a', picks: ['1'] }, 400, 'Invalid'], [{ name: 'a', picks: [w.selA] }, 400, 'not there']] as [object, number, string][]) {
      const r = await make(body); expect([body, r.status]).toEqual([body, status]); expect(r.body.message).toContain(words);
    }
    const u = await mkUser(w.tenantId, EXEC_PERMS);
    const all = await Promise.all(Array.from({ length: 32 }, (_, i) => make({ name: `F${i}` }, u.token)));
    expect(all.filter(r => r.status === 201)).toHaveLength(30);
    expect((await prisma.processFilter.findMany({ where: { userId: u.user.id } })).map(f => f.position).sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });
  it('rename, reorder and delete; an old order is refused', async () => {
    const [a, b, c] = await mine();
    expect((await call('PATCH', `/process/filters/${b.id}`, w.manager.token, { name: 'Harmit' })).status).toBe(409);
    expect((await call('PATCH', `/process/filters/${b.id}`, w.manager.token, { name: 'Textile', picks: [comps.EDE] })).body.data).toMatchObject({ name: 'Textile', words: [], picks: [comps.EDE] });
    expect((await call('PUT', '/process/filters/order', w.manager.token, { ids: [c.id, a.id, b.id] })).status).toBe(200);
    expect((await mine()).map(f => f.name)).toEqual(['Ticked', 'Harmit', 'Textile']);
    for (const ids of [[a.id], [a.id, a.id, b.id], [a.id, b.id, w.selA]]) expect((await call('PUT', '/process/filters/order', w.manager.token, { ids })).status).toBe(409);
    expect((await call('DELETE', `/process/filters/${c.id}`, w.manager.token)).status).toBe(200);
    expect((await call('DELETE', `/process/filters/${c.id}`, w.manager.token)).status).toBe(404);
    expect((await board(`?filterId=${c.id}`)).total).toBe(0);
  });
  it('nobody else can see, use, change or delete them, in the firm or outside; a tick cannot point at another firm', async () => {
    const [f] = await mine();
    for (const token of [w.execA.token, other.manager.token]) {
      expect(await mine(token)).toEqual([]);
      expect((await board(`?filterId=${f.id}`, token)).total).toBe(0);
      expect((await call('PATCH', `/process/filters/${f.id}`, token, { name: 'Mine now' })).status).toBe(404);
      expect((await call('DELETE', `/process/filters/${f.id}`, token)).status).toBe(404);
    }
    const foreign = await prisma.caseTypeComponent.findFirstOrThrow({ where: { tenantId: other.tenantId } });
    expect((await make({ name: 'Cross', picks: [foreign.id] })).status).toBe(400);
    await expect(prisma.processFilterPick.create({ data: { tenantId: w.tenantId, filterId: f.id, componentId: foreign.id } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(prisma.processFilterPick.create({ data: { tenantId: other.tenantId, filterId: f.id, componentId: foreign.id } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(prisma.processFilter.create({ data: { tenantId: w.tenantId, userId: other.manager.user.id, name: 'x', nameKey: 'x' } })).rejects.toMatchObject({ code: 'P2003' });
    expect((await get('/filters/names', other.manager.token)).body.data.some((n: { id: string }) => Object.values(comps).includes(n.id))).toBe(false);
  });
});

it('a firm without the work on components, or with the old deadline rules, keeps its own lists', async () => {
  const set = (data: object) => prisma.tenantSettings.update({ where: { tenantId: other.tenantId }, data });
  await set({ caseOperationsEngineEnabled: false });
  expect(await board('', other.manager.token)).toEqual({ oldLists: true });
  expect((await get('/components/tracking', other.manager.token)).body.data).toEqual({ oldLists: true });
  await set({ caseOperationsEngineEnabled: true });
  extras.on = true; // switched on for the server, but this firm never had them
  try { expect((await board('', other.manager.token)).total).toBe(1); } finally { extras.on = false; }
});
