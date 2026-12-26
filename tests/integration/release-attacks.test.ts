/** What broke when this release was attacked on 26/12/2026. Real app, real Postgres. */
import * as crypto from 'crypto';
import { PASSWORD, openMailbox, openWorld, someAddress, World } from '../helpers/world';
import { hashPassword, isPassword } from '../../src/services/auth/passwords';

jest.setTimeout(60_000);
let w: World;
let box: ReturnType<typeof openMailbox>;
let firm: { id: string };
beforeAll(async () => { w = await openWorld(); box = openMailbox(); firm = await w.firm('V4UB Attacked'); });
afterAll(async () => { box.close(); await w.close(); });

const signIn = (email: string, from?: string) => w.call('POST', '/auth/login', { body: { email, password: PASSWORD }, from });

describe('passwords', () => {
  it('are checked beside the server, so that a flood of guesses does not make everyone else wait', async () => {
    let on = true, longest = 0;
    const watch = (async () => { while (on) { const t = performance.now(); await w.call('GET', '/health'); longest = Math.max(longest, performance.now() - t); await new Promise((r) => setTimeout(r, 20)); } })();
    const guesses = await Promise.all(Array.from({ length: 20 }, () => signIn(`${crypto.randomUUID()}@evil.test`)));
    on = false; await watch;
    expect(guesses.map(({ status }) => status)).toEqual(Array(20).fill(401));
    expect(longest).toBeLessThan(1000);
  });

  it('wait in a line that has an end, and work again afterwards', async () => {
    const hash = await hashPassword(PASSWORD);
    const all = await Promise.allSettled(Array.from({ length: 30 }, () => isPassword('no', hash)));
    const refused = all.filter((one) => one.status === 'rejected').map((one) => (one as PromiseRejectedResult).reason.httpStatus);
    expect(refused).toEqual(Array(10).fill(503));
    expect([await isPassword(PASSWORD, hash), await isPassword('no', hash)]).toEqual([true, false]);
    await expect(isPassword(PASSWORD, 'not a hash')).resolves.toBe(false);
  });

  it('cannot be guessed from a session somebody left open', async () => {
    const victim = await w.staff(firm, []);
    const change = (currentPassword: string) => w.call('POST', '/auth/change-password', { as: victim, body: { currentPassword, newPassword: 'Another-Mango-77-Tree' } });
    const tries = await Promise.all(Array.from({ length: 9 }, (_, i) => change(`guess-${i}`)));
    expect(tries.filter(({ status }) => status === 401)).toHaveLength(5);
    expect(tries.filter(({ status }) => status === 429)).toHaveLength(4);
    expect((await change(PASSWORD)).status).toBe(429);
  });
});

describe('signing up', () => {
  it('has no second door with three fields', async () => {
    const email = `${crypto.randomUUID()}@evil.test`;
    const { status } = await w.call('POST', '/auth/signup', { body: { email, password: PASSWORD, companyName: 'HDFC Bank' } });
    expect(status).toBe(400);
    expect(await w.prisma.user.count({ where: { email } })).toBe(0);
  });

  it('accounts made by strangers with other capitals do not lock the real person out', async () => {
    const email = `rohanmehta-${crypto.randomUUID()}@firm.test`;
    await w.staff(firm, [], { email });
    const strangers = await w.firm('Strangers');
    for (let i = 1; i <= 6; i++) await w.staff(strangers, [], { email: email.slice(0, i).toUpperCase() + email.slice(i).replace('firm', i % 2 ? 'Firm' : 'fIrm'), emailVerified: null, password: 'x' });
    expect((await signIn(email)).status).toBe(200);
  });
});

describe('odd requests are the caller’s mistake, not a crash', () => {
  it.each([
    ['GET', '/leads/%', undefined], ['GET', '/portal/file/%E0%A4%A', undefined], ['GET', '/documentation/cases?status=x', undefined],
    ['PUT', '/settings/opportunity-types/reorder', {}], ['PUT', '/settings/opportunity-types/reorder', { typeIds: [5] }],
    ['POST', '/users/invite', { email: { a: 1 }, roleId: crypto.randomUUID() }], ['POST', '/users/invite', { email: ['a@b.cc'], roleId: crypto.randomUUID() }],
    ['POST', '/users/invite', { email: '<x>@y.zz', roleId: crypto.randomUUID() }], ['POST', '/users/invite', { email: `${'x'.repeat(300)}@y.zz`, roleId: crypto.randomUUID() }],
    ['POST', '/auth/login', { email: 'a\u0000@b.cc', password: 'x' }],
    ['PATCH', '/users/me', { firstName: '<img src=x>' }], ['PATCH', '/users/me', { phone: '<script>' }], ['PATCH', '/users/me', { avatarUrl: 'javascript:alert(1)' }],
  ])('%s %s %j → 400', async (method, path, body) => {
    const owner = await w.staff(firm, 'admin');
    expect((await w.call(method, path, { as: owner, body })).status).toBe(400);
  });

  it('a profile still saves, keeps an old phone number as it is, and can be emptied', async () => {
    const old = await w.staff(firm, [], { phone: '12345' });
    const save = (body: object) => w.call('PATCH', '/users/me', { as: old, body });
    expect((await save({ firstName: 'D’Souza', lastName: 'K', phone: '12345' })).status).toBe(200);
    expect((await save({ firstName: 'आशा', lastName: null, phone: '98250 10001' })).status).toBe(200);
    expect(await w.prisma.user.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ firstName: 'आशा', lastName: null, phone: '+919825010001' });
  });

  it('Save pressed eight times at once makes one lead and one file, and says so', async () => {
    const owner = await w.staff(firm, 'admin');
    const phone = `+9198${String(crypto.randomInt(1e8)).padStart(8, '0')}`;
    const eight = (path: string, body: unknown) => Promise.all(Array.from({ length: 8 }, () => w.call('POST', path, { as: owner, body })));
    const leads = await eight('/leads', { firstName: 'Twice', lastName: 'Pressed', phone });
    expect(leads.map(({ status }) => status).sort()).toEqual([201, ...Array(7).fill(409)]);
    const leadId = leads.find(({ status }) => status === 201)!.body.data.id;
    const files = await eight('/documentation/cases', { leadId });
    expect(files.map(({ status }) => status).sort()).toEqual([201, ...Array(7).fill(409)]);
    expect(await w.prisma.docCase.count({ where: { leadId } })).toBe(1);
  });

  it('a file is not given to somebody of another firm, or to nobody at all', async () => {
    const owner = await w.staff(firm, 'admin');
    const stranger = await w.staff(await w.firm('Another Firm'), 'admin');
    const lead = await w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'A', lastName: 'B', ownerId: owner.id } });
    const open = (assignedTo: unknown) => w.call('POST', '/documentation/cases', { as: owner, body: { leadId: lead.id, assignedTo } });
    expect([(await open(stranger.id)).status, (await open(crypto.randomUUID())).status, (await open({ not: '' })).status]).toEqual([400, 400, 400]);
    expect((await open(owner.id)).status).toBe(201);
  });

  it('somebody who may only work on their own files can neither change nor preview a colleague’s', async () => {
    const can = ['doc:view', 'doc:edit', 'doc:upload', 'doc:verify', 'doc:file:manage', 'doc:transfer', 'doc:override', 'portal:preview'];
    const [clerk, colleague] = [await w.staff(firm, can, {}, 'OWN'), await w.staff(firm, can, {}, 'OWN')];
    const manager = await w.staff(firm, [...can, 'doc:case:view-all']);
    const lead = await w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'A', lastName: 'B', ownerId: colleague.id } });
    const file = await w.prisma.docCase.create({ data: { tenantId: firm.id, leadId: lead.id, createdBy: colleague.id, status: 'ACTIVE', caseNumber: `ATK-${crypto.randomBytes(4).toString('hex').toUpperCase().replace(/[01]/g, 'X').replace(/^(....)/, '$1-')}` } });
    const paper = await w.prisma.docCaseDocument.create({ data: { tenantId: firm.id, caseId: file.id, name: 'PAN', isMandatory: true, isBlocking: true, displayOrder: 0, status: 'PENDING_COLLECTION', metadataValues: {} } });
    const upload = await w.prisma.document.create({ data: { tenantId: firm.id, caseId: file.id, name: 'PAN', category: 'GENERAL', status: 'RECEIVED', sourceChannel: 'EMAIL', uploadedByParty: 'FIRM', uploadedByUserId: colleague.id, originalFilename: 'pan.pdf', mimeType: 'application/pdf', sizeBytes: 5, storageKey: crypto.randomUUID() } });
    const at = `/documentation/cases/${file.id}`;
    const ways: [string, string, object?][] = [
      ['POST', `${at}/notes`, { content: 'x' }], ['POST', `${at}/reminders`, { reminderDate: '2027-01-01' }], ['POST', `${at}/documents`, { name: 'x' }], ['POST', `${at}/transfer`, {}], ['POST', `${at}/override`, { reason: 'x' }],
      ['PATCH', `/documentation/documents/${paper.id}/status`, { status: 'RECEIVED' }], ['PATCH', `/documentation/documents/${paper.id}/verify`, { result: 'APPROVED' }], ['POST', `/documentation/documents/${paper.id}/storage-refs`, { storageType: 'PHYSICAL', reference: 'x' }],
      ['POST', `${at}/files/upload-url`, { fileName: 'a.pdf', contentType: 'application/pdf', fileSizeBytes: 5 }], ['POST', `${at}/files/confirm-upload`, { uploadId: crypto.randomUUID(), fileName: 'a.pdf', category: 'GENERAL', name: 'a', sourceChannel: 'EMAIL' }],
      ['PATCH', `/documentation/files/${upload.id}/status`, { status: 'VERIFIED' }], ['POST', `/documentation/files/${upload.id}/replace`, { uploadId: crypto.randomUUID(), fileName: 'a.pdf', sourceChannel: 'EMAIL' }], ['DELETE', `/documentation/files/${upload.id}`],
      ['GET', `/portal/preview/${file.caseNumber}`], ['GET', `/portal/file/${file.caseNumber}`],
    ];
    const seen: string[] = [];
    for (const [method, path, body] of ways) { const { status } = await w.call(method, path, { as: clerk, body }); if (status !== 404) seen.push(`${method} ${path} ${status}`); }
    expect(seen).toEqual([]);
    for (const one of [colleague, manager]) {
      expect((await w.call('POST', `${at}/notes`, { as: one, body: { content: 'mine' } })).status).toBe(201);
      expect((await w.call('PATCH', `/documentation/documents/${paper.id}/status`, { as: one, body: { status: 'RECEIVED' } })).status).not.toBe(404);
      expect((await w.call('GET', `/portal/preview/${file.caseNumber}`, { as: one })).status).toBe(200);
    }
    expect(await w.prisma.docCaseNote.count({ where: { caseId: file.id } })).toBe(2);
  });

  it('nor hand back, close, open to the client or relabel a colleague’s file', async () => {
    const can = ['doc:view', 'doc:edit', 'handoff:return', 'handoff:resend', 'handoff:manager_review', 'cases:generate-id', 'cases:close', 'cases:reopen', 'portal:activate', 'portal:session_revoke', 'portal:contact_request', 'portal:contact_approve', 'portal:publish'];
    const [clerk, colleague] = [await w.staff(firm, can, {}, 'OWN'), await w.staff(firm, can, {}, 'OWN')];
    await w.prisma.tenantSettings.upsert({ where: { tenantId: firm.id }, create: { tenantId: firm.id, caseOperationsEngineEnabled: true }, update: { caseOperationsEngineEnabled: true } });
    const lead = await w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'A', lastName: 'B', ownerId: colleague.id } });
    const file = await w.prisma.docCase.create({ data: { tenantId: firm.id, leadId: lead.id, createdBy: colleague.id, status: 'ACTIVE', caseNumber: `ATK-${crypto.randomUUID().slice(0, 8)}` } });
    const note = await w.prisma.docCaseNote.create({ data: { tenantId: firm.id, caseId: file.id, createdBy: colleague.id, noteType: 'INTERNAL', content: 'private' } });
    const paper = await w.prisma.docCaseDocument.create({ data: { tenantId: firm.id, caseId: file.id, name: 'PAN', isMandatory: true, isBlocking: true, displayOrder: 0, status: 'PENDING_COLLECTION', metadataValues: {} } });
    const wish = await w.prisma.portalContactChangeRequest.create({ data: { tenantId: firm.id, caseId: file.id, requestedBy: colleague.id, newPhone: '+919812345678', reason: 'x' } });
    const at = `/cases/${file.id}`;
    const ways: [string, string, object?][] = [
      ['POST', `${at}/return`, { reasonCode: 'OTHER', note: 'x' }], ['POST', `${at}/handoff/resend`, { resolutionNote: 'x' }], ['POST', `${at}/handoff/manager-review`, { note: 'x' }],
      ['POST', `${at}/portal-contact/change-request`, { newPhone: '9812345678', reason: 'x' }], ['POST', `${at}/portal-sessions/revoke`], ['POST', `${at}/portal/activate`], ['POST', `${at}/generate-case-id`],
      ['POST', `${at}/close-no-docs`, { reason: 'FIRM_DECISION' }], ['POST', `${at}/reopen`], ['PATCH', `${at}/case-type`, { caseTypeId: null }], ['GET', `${at}/field-values`], ['PATCH', `${at}/field-values`, { values: [] }], ['GET', `${at}/field-values/history`],
      ['PATCH', `/publishing/notes/${note.id}/visibility`, { clientVisible: true }], ['PATCH', `/publishing/documents/${paper.id}/visibility`, { clientVisible: true }],
      ['POST', `/portal-contact-change-requests/${wish.id}/reject`], ['POST', `/portal-contact-change-requests/${wish.id}/approve`],
    ];
    const seen: string[] = [];
    for (const [method, path, body] of ways) { const { status } = await w.call(method, path, { as: clerk, body }); if (status !== 404) seen.push(`${method} ${path} ${status}`); }
    expect(seen).toEqual([]);
    for (const path of [`/publishing/notes/${note.id}/visibility`, `/publishing/documents/${paper.id}/visibility`]) expect((await w.call('PATCH', path, { as: colleague, body: { clientVisible: true } })).status).toBe(200);
    expect((await w.call('GET', `${at}/field-values`, { as: colleague })).status).toBe(200);
    expect((await w.call('POST', `${at}/portal-sessions/revoke`, { as: colleague })).status).toBe(200);
  });

  it('somebody allowed to reset passwords cannot take over an account that may do more than theirs', async () => {
    const [helper, clerk, boss] = [await w.staff(firm, ['user:password:reset', 'lead:view']), await w.staff(firm, ['lead:view']), await w.staff(firm, ['lead:view', 'role:manage'])];
    const reset = (id: string) => w.call('PUT', `/users/${id}/password`, { as: helper, body: { newPassword: 'Br4nd-new-Secret!9' } });
    expect((await reset(boss.id)).status).toBe(403);
    expect((await w.call('GET', '/users/me', { as: boss })).status).toBe(200);
    expect((await reset(clerk.id)).status).toBe(200);
  });

  it('a list of opportunities has a largest page', async () => {
    const owner = await w.staff(firm, 'admin');
    expect((await w.call('GET', '/opportunities?pageSize=1000000', { as: owner })).body.pageSize).toBe(200);
  });

  it('does not tell what it runs on', async () => {
    expect((await w.call('GET', '/health', { from: someAddress() })).headers.get('x-powered-by')).toBeNull();
  });
});
