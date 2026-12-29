/** A component is finished by a number, a proof and somebody else's check. The file store is a stand-in. */
import { describe, it, beforeAll, beforeEach, afterAll, expect, jest } from '@jest/globals';
import { loadBoard } from '../../src/services/component-holder.service';
import { activityLog } from '../../src/services/activity-log.service';
import { DocumentService } from '../../src/services/document.service';
import { toKey } from '../../src/services/case-planning.dates';
import { today as indiaToday } from '../../src/domain/billing';
import { baseUrl, call, EXEC_PERMS, get, MANAGER_PERMS, mkUser, post, prisma, seedWorld, sel, startServer, stopServer, uid } from '../helpers/process-world';
import { clock, components, DATES, everything, January, january, own, savedHolders } from '../helpers/sample-january';
import { ComponentFilingService } from '../../src/services/component-filing.service';
import { enter, fakeStore, filings, objects, PDF, upload } from '../helpers/file-store';

beforeAll(async () => { fakeStore(); await startServer(); }, 60_000);
afterAll(async () => { jest.useRealTimers(); await stopServer(); }, 60_000);

const refused = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { const x = e as { httpStatus?: number; message: string; details?: { fields?: Record<string, string> } }; return x.details?.fields ?? [x.httpStatus, x.message]; }
  return 'saved';
};
const kinds = async (w: { tenantId: string }) => (await prisma.componentDeadlineEvent.findMany({ where: { tenantId: w.tenantId, kind: { not: 'HOLDER_CHANGED' } }, orderBy: { createdAt: 'asc' } })).map(e => e.kind);
const shown = async (w: January, reader: keyof January['who'] = 'anand') => {
  const board = (await loadBoard(prisma, w.tenantId, [w.selA], { userId: w.who[reader], viewAll: !['ravi', 'priya'].includes(reader) }))!;
  return { holder: board.holders[w.selA] ?? null, closing: board.closing[w.selA] ?? null };
};
const LOCKED = 'This component is filed. Check the filing first.';

describe('in January', () => {
  let w: January;
  beforeEach(async () => { w = await january(); clock('2027-01-04 10:00'); await components.assign(w.as('meera'), w.selA, w.who.priya, DATES); clock('2027-01-25 16:10'); }, 30_000);
  /** Silent since the 4th, everybody would be passed over; Meera answers in the morning, so the check comes to her. */
  const meeraIsThere = async () => { clock('2027-01-25 10:00'); await components.nextStep(w.as('meera'), w.selA, { text: 'File it today', day: '2027-01-25' }, everything); clock('2027-01-25 16:10'); };
  const file = (number = 'GJ-SAMPLE-001', filedOn = '2027-01-25') => enter(w.as('priya'), w.selA, own, number, filedOn);

  it('the sample: Priya files, Meera holds it as checker, checks two days later, and nobody holds it', async () => {
    await meeraIsThere();
    const { filingId, holderName } = await file();
    const names = Object.fromEntries((await prisma.user.findMany({ where: { tenantId: w.tenantId } })).map(u => [u.id, u.email.split('@')[0]]));
    expect(holderName).toBe(names[w.who.meera]);
    expect(await sel(w.selA)).toMatchObject({ processStatus: 'IN_PROGRESS' });
    expect(await shown(w, 'meera')).toMatchObject({ holder: { holding: true, answerBy: '2027-01-27T18:30:00.000Z' }, closing: { filed: { on: '2027-01-25', number: 'GJ-SAMPLE-001', byName: names[w.who.priya], mine: false, late: false }, due: '2027-01-27' } });
    expect((await shown(w, 'priya')).closing).toMatchObject({ filed: { mine: true } });
    clock('2027-01-27 10:15');
    await filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything);
    expect(await sel(w.selA)).toMatchObject({ processStatus: 'COMPLETED' });
    expect(await shown(w)).toMatchObject({ holder: null, closing: { filed: { number: 'GJ-SAMPLE-001', late: false }, checkedByName: names[w.who.meera] } });
    expect((await savedHolders(w)).slice(-2)).toEqual(['2027-01-25 10:00 meera', '2027-01-27 10:15 null']);
    expect(await kinds(w)).toEqual(['GIVEN', 'NEXT_STEP', 'FILED', 'CHECKED']);
    const line = await prisma.componentDeadlineEvent.findFirstOrThrow({ where: { tenantId: w.tenantId, kind: 'FILED' } });
    expect(line.payload).toEqual({ number: 'GJ-SAMPLE-001', filedOn: '2027-01-25', file: 'ack.pdf', checksum: expect.stringMatching(/^[0-9a-f]{64}$/), filingId });
    expect((await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, eventType: { startsWith: 'COMPONENT_FILING' } }, orderBy: { createdAt: 'asc' } })).map(a => a.eventType)).toEqual(['COMPONENT_FILING_ENTERED', 'COMPONENT_FILING_CHECKED']);
  });

  it('"complete" and "reopen" are refused once the firm is on, "start" is not', async () => {
    await components.transition(w.as('priya'), w.selA, 'start', false);
    expect(await refused(components.transition(w.as('meera'), w.selA, 'complete', true))).toEqual([422, 'Enter the filing. Somebody else then checks it.']);
    await filings.check(w.as('meera'), w.selA, { filingId: (await file()).filingId, right: true }, everything);
    expect(await refused(components.transition(w.as('meera'), w.selA, 'reopen', true))).toEqual([422, expect.any(String)]);
  });

  it('needs a number, a day and a proof; a day that has not come yet in India is refused', async () => {
    const good = { number: 'N1', filedOn: '2027-01-25', ...(await upload(w.as('priya'), w.selA, own)) };
    const send = (over: object) => refused(filings.file(w.as('priya'), w.selA, { ...good, ...over }, own));
    expect(await send({ number: ' ' })).toEqual({ number: 'Type the reference number.' });
    expect(await send({ number: 'x'.repeat(101) })).toEqual({ number: 'At most 100 characters.' });
    expect(await send({ filedOn: '' })).toEqual({ filedOn: 'Choose the day it was filed.' });
    expect(await send({ filedOn: '2027-01-26' })).toEqual({ filedOn: 'This day has not come yet.' });
    expect(await send({ filedOn: '0201-01-25' })).toEqual({ filedOn: 'Check the year.' });
    for (const uploadId of [undefined, 'x', 7]) expect(await send({ uploadId })).toEqual({ proof: 'Add the proof.' });
    expect(await send({ uploadId: uid() })).toEqual([409, expect.any(String)]);
    expect(await prisma.componentFiling.count({ where: { tenantId: w.tenantId } })).toBe(0);
    clock('2027-01-25 23:50');
    expect(await send({ filedOn: '2027-01-26' })).toEqual({ filedOn: 'This day has not come yet.' });
    clock('2027-01-26 00:10'); // still the 25th at the server
    expect(await send({ filedOn: '2027-01-26' })).toBe('saved');
  });

  it('an undated or finished component cannot be filed, a filed one not again', async () => {
    expect(await refused(enter(w.as('meera'), w.selB, everything, 'N', '2027-01-25'))).toEqual([422, 'Enter the Actual Date first.']);
    const proof = await upload(w.as('priya'), w.selA, own), { filingId } = await file();
    const again = () => refused(filings.file(w.as('priya'), w.selA, { number: 'N', filedOn: '2027-01-25', ...proof }, own));
    expect(await again()).toEqual([409, expect.any(String)]);
    await filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything);
    expect(await again()).toEqual([422, 'This component is finished.']);
    expect(await refused(upload(w.as('priya'), w.selA, own))).toEqual([422, 'This component is finished.']);
  });

  it('a case still in Documentation can be filed by who sees it there, and by nobody else', async () => {
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    expect(await refused(enter(w.as('meera'), w.selA, { viewAll: true, documentation: false }, 'N', '2027-01-25'))).toEqual([404, expect.any(String)]);
    const { filingId } = await enter(w.as('anand'), w.selA, everything, 'N', '2027-01-25');
    expect(await refused(filings.check(w.as('meera'), w.selA, { filingId, right: true }, { viewAll: true, documentation: false }))).toEqual([404, expect.any(String)]);
    expect(await refused(filings.check(w.as('sunita'), w.selA, { filingId, right: true }, everything))).toBe('saved');
  });

  it('nobody checks their own filing, and nothing changes by trying', async () => {
    const { filingId } = await enter(w.as('kavita'), w.selA, everything, 'N', '2027-01-25'), before = await kinds(w);
    expect(await refused(filings.check(w.as('kavita'), w.selA, { filingId, right: true }, everything))).toEqual([403, expect.any(String)]);
    expect([await kinds(w), (await sel(w.selA)).processStatus]).toEqual([before, 'IN_PROGRESS']);
  });

  it('sent back needs a reason; the assignee reads it, is asked again, and can file again', async () => {
    clock('2027-01-06 10:00');
    await components.accept(w.as('priya'), w.selA);
    const { filingId } = await file('N1', '2027-01-06');
    clock('2027-01-06 11:00');
    expect(await refused(filings.check(w.as('meera'), w.selA, { filingId, right: false, wrong: ' ' }, everything))).toEqual({ wrong: 'Say what is wrong first. The person who filed it will read it.' });
    expect(await refused(filings.check(w.as('meera'), w.selA, { filingId }, everything))).toEqual([400, expect.any(String)]);
    await filings.check(w.as('meera'), w.selA, { filingId, right: false, wrong: 'No such number' }, everything);
    expect(await shown(w, 'priya')).toEqual({ holder: expect.objectContaining({ holding: true, accepted: false, answerBy: '2027-01-07T18:30:00.000Z' }), closing: { sentBack: 'No such number' } });
    expect((await sel(w.selA)).processStatus).toBe('IN_PROGRESS');
    clock('2027-01-06 12:00');
    const next = await file('N2', '2027-01-06');
    expect((await shown(w, 'priya')).closing).toMatchObject({ filed: { number: 'N2' } });
    expect((await shown(w, 'priya')).closing).not.toHaveProperty('sentBack');
    expect(await refused(filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything))).toEqual([409, expect.any(String)]); // the old window
    clock('2027-01-06 12:01'); // two lines of one instant come back in either order
    await filings.check(w.as('meera'), w.selA, { filingId: next.filingId, right: true }, everything);
    expect(await kinds(w)).toEqual(['GIVEN', 'ACCEPTED', 'FILED', 'SENT_BACK', 'FILED', 'CHECKED']);
  });

  it('late is the day it was filed, not the day it was checked', async () => {
    const { filingId } = await file('N', '2027-01-25');
    clock('2027-02-01 10:00');
    await filings.check(w.as('meera'), w.selA, { filingId, right: true }, everything);
    expect((await shown(w)).closing!.filed!.late).toBe(false);
    await components.assign(w.as('meera'), w.selB, w.who.ravi, { actualDate: '2027-01-29', proposedDate: null, source: 'Letter' });
    await enter(w.as('ravi'), w.selB, own, 'N2', '2027-01-30');
    expect((await loadBoard(prisma, w.tenantId, [w.selB], { userId: w.who.ravi, viewAll: false }))!.closing[w.selB]!.filed!.late).toBe(true);
  });

  it('two checks at the same moment: one wins, one line', async () => {
    const { filingId } = await file(), say = (p: 'meera' | 'anand', right: boolean) => refused(filings.check(w.as(p), w.selA, { filingId, right, wrong: 'No' }, everything));
    const r = await Promise.all([say('meera', true), say('anand', false)]);
    expect(r.filter(x => x === 'saved')).toHaveLength(1);
    expect(r.find(x => x !== 'saved')).toEqual([409, expect.any(String)]);
    expect((await kinds(w)).filter(k => k === 'CHECKED' || k === 'SENT_BACK')).toHaveLength(1);
  });

  it('the same upload sent twice, also at once, is one filing with one answer; for somebody else it is a conflict', async () => {
    const body = { number: 'N', filedOn: '2027-01-25', ...(await upload(w.as('priya'), w.selA, own)) }, send = () => filings.file(w.as('priya'), w.selA, body, own);
    const [a, b] = await Promise.all([send(), send()]), c = await send();
    expect([b.filingId, c.filingId]).toEqual([a.filingId, a.filingId]);
    expect(await refused(filings.file(w.as('anand'), w.selA, body, everything))).toEqual([409, expect.any(String)]);
    expect(await prisma.componentFiling.count({ where: { tenantId: w.tenantId } })).toBe(1);
    const { storageKey } = await prisma.componentFiling.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect([...objects.keys()].filter(k => k.includes(w.caseId))).toEqual([storageKey]); // no second copy, no leftover
  });

  it('when the save fails the uploaded file is still there for the next try', async () => {
    const body = { number: 'N', filedOn: '2027-01-25', ...(await upload(w.as('priya'), w.selA, own)) };
    const spy = jest.spyOn((filings as unknown as { audit: { appendInTx: () => Promise<void> } }).audit, 'appendInTx').mockRejectedValueOnce(new Error('down'));
    await expect(filings.file(w.as('priya'), w.selA, body, own)).rejects.toThrow('down');
    spy.mockRestore();
    expect(await prisma.componentFiling.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect(await refused(filings.file(w.as('priya'), w.selA, body, own))).toBe('saved');
  });

  it.each([['and is found again', false], ['and so is the look after it', true]])('saved, but the answer of the database is lost %s: the proof stays', async (_, blind) => {
    const body = { number: 'N', filedOn: '2027-01-25', ...(await upload(w.as('priya'), w.selA, own)) };
    let lost = false;
    const lossy = new Proxy(prisma, { get: (t, k) => k === '$transaction' ? async (...a: unknown[]) => {
      const r = await (t.$transaction as (...x: unknown[]) => Promise<{ filingId?: string }>)(...a);
      if (r.filingId) { lost = true; throw new Error('connection lost'); }
      return r;
    } : k === 'componentFiling' && lost && blind ? { findFirst: async () => { throw new Error('still lost'); } } : Reflect.get(t, k) });
    const r = await new ComponentFilingService(lossy as typeof prisma).file(w.as('priya'), w.selA, body, own).catch((e: Error) => e.message);
    const { id, storageKey } = await prisma.componentFiling.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect(objects.has(storageKey)).toBe(true);
    expect(r).toEqual(blind ? expect.any(String) : { filingId: id, holderName: expect.any(String) });
    expect(await filings.file(w.as('priya'), w.selA, body, own)).toMatchObject({ filingId: id });
  });

  it('a number used before is said: with its client to who may see it, without a name to everybody else', async () => {
    await file('GJ-SAMPLE-001');
    const said = (p: 'priya' | 'anand' | 'meera', number: string, may: object) => filings.closing(w.as(p), w.selB, number, may as typeof own).then(r => r.usedOn);
    await components.assign(w.as('meera'), w.selB, w.who.priya, DATES_LATE);
    expect(await said('anand', 'gj-sample -001 ', everything)).toEqual({ componentName: 'Comp A', clientName: expect.stringMatching(/^L /) });
    expect(await said('priya', 'gj-sample-001', own)).toBe('OTHER');
    expect(await said('anand', 'GJ-SAMPLE-002', everything)).toBeNull();
    expect((await filings.closing(w.as('priya'), w.selA, 'GJ-SAMPLE-001', own)).usedOn).toBeNull(); // its own
  });
  const DATES_LATE = { actualDate: '2027-03-29', proposedDate: '2027-03-15', source: 'Letter' };
  it('a number on a case only Documentation has is OTHER for a manager without that right', async () => {
    await file('SAME');
    const lead = await prisma.lead.create({ data: { tenantId: w.tenantId, firstName: 'Second', lastName: 'Client' } });
    const second = await prisma.docCase.create({ data: { tenantId: w.tenantId, leadId: lead.id, createdBy: w.who.meera, status: 'TRANSFERRED_TO_PROCESS', processHandoffState: 'ACCEPTED' } });
    const policy = await prisma.docCasePolicyAssignment.create({ data: { tenantId: w.tenantId, caseId: second.id, caseTypeId: w.caseType.id, createdBy: w.who.meera } });
    const part = await prisma.docCasePolicyComponent.create({ data: { tenantId: w.tenantId, caseId: second.id, policyAssignmentId: policy.id, componentId: w.compA.id, displayOrder: 0 } });
    await prisma.docCase.update({ where: { id: w.caseId }, data: { status: 'ACTIVE', processHandoffState: 'NONE' } });
    expect((await filings.closing(w.as('meera'), part.id, 'same', { viewAll: true, documentation: false })).usedOn).toBe('OTHER');
    expect((await filings.closing(w.as('anand'), part.id, 'same', everything)).usedOn).toMatchObject({ componentName: 'Comp A' });
  });

  it('before filing it says who will check it, and until when', async () => {
    clock('2027-01-05 11:00');
    const names = Object.fromEntries((await prisma.user.findMany({ where: { tenantId: w.tenantId } })).map(u => [u.id, u.email.split('@')[0]]));
    expect(await filings.closing(w.as('priya'), w.selA, undefined, own)).toEqual({ secondName: names[w.who.meera], checkBy: '2027-01-06', agreesName: names[w.who.meera], filing: null, stop: null, usedOn: null });
    expect(await filings.closing(w.as('meera'), w.selA, undefined, everything)).toMatchObject({ secondName: names[w.who.anand] });
    const { filingId } = await file('GJ-SAMPLE-001', '2027-01-05');
    expect((await filings.closing(w.as('meera'), w.selA, undefined, everything)).filing).toEqual({ id: filingId, number: 'GJ-SAMPLE-001', filedOn: '2027-01-05', byName: names[w.who.priya], mine: false, file: 'ack.pdf' });
    for (const p of ['ravi'] as const) expect(await refused(filings.closing(w.as(p), w.selA, undefined, own))).toEqual([404, expect.any(String)]);
  });

  it('only a PDF, JPG or PNG that is what it says, up to the size limit', async () => {
    const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const url = (fileName: string, contentType: string, fileSizeBytes = 9) => refused(filings.uploadUrl(w.as('priya'), w.selA, { fileName, contentType, fileSizeBytes }, own));
    expect(await url('a.docx', DOCX)).toEqual({ proof: 'Add a PDF, JPG or PNG.' });
    expect(await url('a.exe', 'application/pdf')).toEqual([400, expect.any(String)]);
    expect(await url('a.pdf', 'application/pdf', 26 * 1024 * 1024)).toEqual([400, expect.any(String)]);
    for (const n of [0, 1.5, '9', undefined]) expect(await refused(filings.uploadUrl(w.as('priya'), w.selA, { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: n }, own))).toEqual([400, expect.any(String)]);
    const exe = await upload(w.as('priya'), w.selA, own, 'a.pdf', 'application/pdf', Buffer.from('MZ not a pdf'));
    expect(await refused(filings.file(w.as('priya'), w.selA, { number: 'N', filedOn: '2027-01-25', ...exe }, own))).toEqual([400, expect.any(String)]);
    const swapped = await upload(w.as('priya'), w.selA, own);
    const key = [...objects.keys()].find(k => k.includes(swapped.uploadId))!;
    objects.set(key, { body: Buffer.from([0x50, 0x4b, 3, 4, 0]), contentType: DOCX });
    expect(await refused(filings.file(w.as('priya'), w.selA, { number: 'N', filedOn: '2027-01-25', ...swapped }, own))).toEqual({ proof: 'Add a PDF, JPG or PNG.' });
  });

  it('while filed the person, the dates and more days are locked; a next step is saved', async () => {
    await meeraIsThere();
    await file();
    const step = { text: 'Check it on the site', day: '2027-01-27' };
    expect(await refused(components.assign(w.as('meera'), w.selA, w.who.ravi))).toEqual([422, LOCKED]);
    expect(await refused(components.bulkAssign(w.as('meera'), w.caseId, [w.selA, w.selB], w.who.ravi, new Map([[w.selB, DATES_LATE]])))).toEqual([422, LOCKED]);
    expect(await refused(components.changeDates(w.as('meera'), w.selA, { version: 1, actualDate: '2027-02-26', proposedDate: '2027-02-10', reason: 'x' }, true))).toEqual([422, LOCKED]);
    expect(await refused(components.askMoreDays(w.as('priya'), w.selA, { day: '2027-01-27', reason: 'x' }))).toEqual([422, LOCKED]);
    expect(await refused(components.accept(w.as('priya'), w.selA))).toEqual([422, LOCKED]);
    expect(await components.nextStep(w.as('anand'), w.selA, step, everything)).toMatchObject({ step });
    expect((await shown(w, 'meera')).holder!.holding).toBe(true);
  });
  it('filing ends an open request for more days', async () => {
    clock('2027-01-06 10:00');
    await components.askMoreDays(w.as('priya'), w.selA, { day: '2027-01-22', reason: 'More time' });
    await file('N', '2027-01-06');
    expect((await shown(w)).holder!.ask).toBeNull();
  });
});

describe('over the wire', () => {
  jest.setTimeout(60_000);
  const inDays = (n: number) => { const d = indiaToday(new Date()); d.setUTCDate(d.getUTCDate() + n); while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() - 1); return toKey(d); };
  const today = toKey(indiaToday(new Date()));
  type W = Awaited<ReturnType<typeof seedWorld>>;
  let w: W, other: W, off: W, filingId: string, staff: { token: string }, client: { token: string };
  const url = (id: string, path: string) => `/components/${id}/${path}`;
  beforeAll(async () => {
    jest.useRealTimers();
    [w, other, off] = [await seedWorld({ deadlinesSince: new Date() }), await seedWorld({ deadlinesSince: new Date() }), await seedWorld()];
    staff = await mkUser(w.tenantId, EXEC_PERMS); client = await mkUser(w.tenantId, ['doc:view']);
    expect((await post(url(w.selA, 'assign'), w.manager.token, { assigneeUserId: w.execA.user.id, dates: { actualDate: inDays(60), proposedDate: inDays(40), source: 'x' } })).status).toBe(200);
    const pre = await post(url(w.selA, 'filing/upload-url'), w.execA.token, { fileName: 'ack.pdf', contentType: 'application/pdf', fileSizeBytes: PDF.length });
    expect(pre).toMatchObject({ status: 200, body: { data: { uploadUrl: 'https://files.test/put', uploadId: expect.any(String), expiresAt: expect.any(String) } } });
    objects.set(`doc-staging/${w.tenantId}/${w.caseId}/${pre.body.data.uploadId}/ack.pdf`, { body: PDF, contentType: 'application/pdf' });
    const r = await post(url(w.selA, 'filing'), w.execA.token, { number: 'N', filedOn: today, uploadId: pre.body.data.uploadId, fileName: 'ack.pdf' });
    expect(r.status).toBe(200);
    filingId = r.body.data.filingId;
  }, 90_000);

  it('the case, My components and the component say it is filed', async () => {
    const closing = { filed: { number: 'N' } };
    expect((await get(`/cases/${w.caseId}`, w.manager.token)).body.data.deadlines.closing[w.selA]).toMatchObject(closing);
    expect((await get('/components/mine', w.execA.token)).body.data[0]).toMatchObject({ closing });
    expect((await get(`/components/${w.selA}`, w.execA.token)).body.data).toMatchObject({ closing });
  });
  it('who may not check: 403; who may not see it: 404', async () => {
    const say = { filingId, right: true }, viewer = await mkUser(w.tenantId, MANAGER_PERMS.filter(p => p !== 'process:case:complete')), narrow = await mkUser(w.tenantId, [...EXEC_PERMS, 'process:case:complete']);
    for (const t of [w.execA.token, w.execB.token, viewer.token, narrow.token, client.token]) expect((await post(url(w.selA, 'filing/check'), t, say)).status).toBe(403);
    for (const t of [other.manager.token, other.administrator.token]) for (const [p, b] of [['filing/check', say], ['filing/upload-url', { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: 9 }], ['filing', { number: 'N', filedOn: today, uploadId: uid(), fileName: 'a.pdf' }]] as const) expect((await post(url(w.selA, p), t, b)).status).toBe(404);
    expect((await get(url(w.selA, 'closing'), other.administrator.token)).status).toBe(404);
    expect((await get(url(w.selA, 'closing'), w.execB.token)).status).toBe(404);
    expect((await post(url(w.selA, 'filing/check'), w.manager.token, { filingId: uid(), right: true })).status).toBe(404);
    expect((await prisma.componentFiling.findUniqueOrThrow({ where: { id: filingId } })).checkedBy).toBeNull();
  });
  it('the proof opens for view-all, the filer and the assignee, is logged, and is 404 for everybody else', async () => {
    const open = (token: string, method = 'GET') => fetch(`${baseUrl}/api/v1/process/files/${filingId}/content`, { method, headers: { Authorization: `Bearer ${token}` } });
    for (const t of [w.manager.token, w.execA.token, w.administrator.token]) {
      const r = await open(t);
      expect([r.status, r.headers.get('content-type')]).toEqual([200, 'application/pdf']);
      expect(Buffer.from(await r.arrayBuffer()).equals(PDF)).toBe(true);
    }
    expect((await open(w.manager.token, 'HEAD')).status).toBe(200);
    for (const t of [w.execB.token, staff.token, other.administrator.token, other.execA.token]) expect((await open(t)).status).toBe(404);
    expect((await open(client.token)).status).toBe(403);
    await new Promise(r => setTimeout(r, 300)); // the grant is logged beside the answer
    const log = await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, entityType: 'Document', entityId: filingId }, select: { eventType: true } });
    expect(log.map(l => l.eventType)).toEqual(expect.arrayContaining(['DOCUMENT_CONTENT_GRANTED', 'DOCUMENT_CONTENT_DENIED_SCOPE']));
    const { data } = await activityLog(prisma, w.tenantId, { kind: 'files' });
    expect(data.find(r => r.eventType === 'DOCUMENT_CONTENT_GRANTED')).toMatchObject({ about: expect.stringMatching(/^L /) });
  });
  it('the proof is not one of the case documents, nor in "Download all", nor does Documentation serve it', async () => {
    const files = new DocumentService(prisma), ctx = { tenantId: w.tenantId, userId: w.manager.user.id };
    expect((await files.listCaseDocumentsForDownload(ctx, w.caseId)).documents).toEqual([]);
    expect((await files.listProcessDocumentsForDownload(ctx, w.caseId)).documents).toEqual([]);
    expect(await prisma.document.count({ where: { tenantId: w.tenantId } })).toBe(0);
    await expect(files.getForContent(ctx, filingId)).rejects.toMatchObject({ httpStatus: 404 });
  });
  it('firm off: complete and reopen as today, the new addresses 422, nothing new on a page', async () => {
    await post(url(off.selA, 'assign'), off.manager.token, { assigneeUserId: off.execA.user.id });
    for (const [a, to] of [['start', 'IN_PROGRESS'], ['complete', 'COMPLETED'], ['reopen', 'IN_PROGRESS']]) expect((await post(url(off.selA, a!), off.execA.token)).body.data.processStatus).toBe(to);
    const said = [
      await post(url(off.selA, 'filing/upload-url'), off.manager.token, { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: 9 }), await post(url(off.selA, 'filing'), off.manager.token, { number: 'N', filedOn: today, uploadId: uid(), fileName: 'a.pdf' }),
      await post(url(off.selA, 'filing/check'), off.manager.token, { filingId: uid(), right: true }), await get(url(off.selA, 'closing'), off.manager.token),
    ];
    expect(said.map(r => [r.status, r.body.message])).toEqual(Array(4).fill([422, 'Deadlines are not switched on for this firm.']));
    expect((await get('/components/mine', off.execA.token)).body.data[0]).not.toHaveProperty('closing');
  });
  it('bad ids and bodies are 400, never 500', async () => {
    for (const body of [{}, { filingId: 'x', right: true }, { filingId, right: 'yes' }, { filingId, right: false }, { filingId, right: false, wrong: 'x'.repeat(301) }]) expect((await post(url(w.selA, 'filing/check'), w.manager.token, body)).status).toBe(400);
    expect((await get(url('x', 'closing'), w.manager.token)).status).toBe(400);
    expect((await call('GET', `/process/components/${w.selA}/closing?number=a&number=b`, w.manager.token)).status).toBe(400);
  });
});
