/**
 * The client portal from outside: a Case ID and the registered phone number open one file, on its own
 * firm's page, and nothing else gets anywhere.
 */
import 'dotenv/config';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import * as crypto from 'crypto';
import type { DocCase, Prisma } from '@prisma/client';
import { openCaptcha, openWorld, someAddress, type Person, type Reply, type World } from '../helpers/world';
import { newCaseCode, writeCaseNumber } from '../../src/domain/caseNumber';
import { DocumentationService } from '../../src/services/documentation.service';
import { forgetFirm } from '../../src/services/firm.service';
import { PortalService } from '../../src/services/portal.service';
import { PORTAL_AT_ONCE } from '../../src/routes/portal.router';

jest.setTimeout(60_000);
const PHONE = '+91 98250 22001';
const MINUTE = 60_000;
let w: World;
let desk: ReturnType<typeof openCaptcha>;
let v4ub: { id: string }, saral: { id: string };
const page = { v4ub: '', saral: '' };

beforeAll(async () => {
  w = await openWorld();
  desk = openCaptcha();
  const tag = Date.now().toString(36);
  v4ub = await w.firm(`Vayu Advisory ${tag}`, { contactEmail: 'office@vayu.test', casePrefix: 'VAYU' });
  saral = await w.firm(`Saral Filings ${tag}`);
  for (const [key, firm] of [['v4ub', v4ub], ['saral', saral]] as const) {
    const owner = await w.staff(firm, 'admin');
    page[key] = (await w.call('GET', '/firm', { as: owner })).body.portalUrl.replace('/p/', '');
  }
});
afterEach(() => desk.turn('none'));
afterAll(async () => { desk.close(); await w.close(); });

let clients = 0;
type File = DocCase & { caseNumber: string; code: string; leadId: string };
async function file(firm: { id: string }, more: Partial<Prisma.DocCaseUncheckedCreateInput> = {}, lead: Partial<Prisma.LeadUncheckedCreateInput> = {}): Promise<File> {
  const code = newCaseCode();
  const { id: leadId } = await w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'Asha', lastName: 'Patel', company: 'Asha Textiles', phone: `+9199${String(++clients).padStart(8, '0')}`, ...lead } });
  const made = await w.prisma.docCase.create({
    data: { tenantId: firm.id, leadId, createdBy: crypto.randomUUID(), caseNumber: writeCaseNumber('VAYU', code), caseCode: code, status: 'ACTIVE', portalPhoneSnapshot: PHONE, portalPhoneLast4: '2001', portalEnabledAt: new Date(), handoffAt: new Date(), acceptedAt: new Date(), ...more },
  });
  return { ...made, caseNumber: made.caseNumber!, code, leadId };
}
const open = (caseId: unknown, phone: unknown = PHONE, { at = page.v4ub as unknown, from, captcha }: { at?: unknown; from?: string; captcha?: string } = {}) =>
  w.call('POST', '/portal/open', { from, body: { at, caseId, phone, captcha } });
const read = (token: string) => w.call('GET', '/portal/file', { as: { token } });
/** What a stranger learns from a reply. The correlation ID differs every time. */
const says = ({ status, body }: Reply) => JSON.stringify([status, { ...body, correlationId: 0 }]);
const change = async (firm: { id: string }, data: Prisma.TenantUpdateInput) => { await w.prisma.tenant.update({ where: { id: firm.id }, data }); forgetFirm(firm.id); };

describe('a client with the right details', () => {
  it('opens the file, and reads whose it is, where it stands and until when', async () => {
    const f = await file(v4ub);
    const { status, body } = await open(f.caseNumber);
    expect(status).toBe(200);
    expect(body).toMatchObject({ token: expect.any(String), firm: { contact: { email: 'office@vayu.test' }, open: true }, file: { caseNumber: f.caseNumber, state: 'IN_REVIEW', done: 1, needed: 0 } });
    expect(body.endsIn).toBeGreaterThan(14 * 60); // seconds, so a phone with a wrong clock counts them right
    expect(body.endsIn).toBeLessThanOrEqual(15 * 60);
    expect((await read(body.token)).body).toEqual({ endsIn: expect.any(Number), firm: body.firm, file: body.file });
  });

  it('gets the firm as any visitor gets it: these fields, and the letters of its Case IDs', async () => {
    for (const [firm, at, letters] of [[v4ub, page.v4ub, 'VAYU'], [saral, page.saral, 'HPX']] as const) {
      const { body } = await open((await file(firm)).caseNumber, PHONE, { at });
      expect(Object.keys(body.firm).sort()).toEqual(['casePrefix', 'color', 'contact', 'language', 'logoUrl', 'name', 'open', 'welcome']);
      expect(body.firm.casePrefix).toBe(letters);
      expect((await read(body.token)).body.firm).toEqual(body.firm);
      expect((await w.call('GET', `/portal/firm?at=${at}`)).body).toEqual(body.firm);
    }
  });

  it('may write both in any usual way', async () => {
    const f = await file(v4ub);
    for (const caseId of [f.caseNumber.toLowerCase(), ` ${f.code} `, `HPX ${f.code}`, `v4ub–${f.code.slice(0, 4)} ${f.code.slice(4)}`]) expect((await open(caseId)).status).toBe(200);
    for (const phone of ['9825022001', '098250 22001', '+91-98250-22001', '919825022001', ' (98250) 22001']) expect((await open(f.caseNumber, phone)).status).toBe(200);
  });

  it('with a number from abroad gives it with its country code', async () => {
    const f = await file(v4ub, { portalPhoneSnapshot: '+45 20 12 34 56', portalPhoneLast4: '3456' });
    expect((await open(f.caseNumber, '+45 20123456')).status).toBe(200);
    expect((await open(f.caseNumber, '0045 20123456')).status).toBe(200);
    expect((await open(f.caseNumber, '123456')).status).toBe(401);
  });

  it('is found by the client’s present number when the file has none of its own', async () => {
    const f = await file(v4ub, { portalPhoneSnapshot: null }, { phone: '+919825099001' });
    expect((await open(f.caseNumber, '98250 99001')).status).toBe(200);
  });

  it('can use the page that belongs to no firm, and learns there whose file it is', async () => {
    const f = await file(saral);
    const { status, body } = await open(f.caseNumber, PHONE, { at: null });
    expect([status, body.firm.name]).toEqual([200, (await w.prisma.tenant.findUniqueOrThrow({ where: { id: saral.id } })).name]);
  });
});

describe('everyone else reads the same reply', () => {
  it('whether the ID is unknown, the number is wrong or short, the file is another firm’s, or it was never opened to its client', async () => {
    const [mine, theirs, never] = [await file(v4ub), await file(saral), await file(v4ub, { portalEnabledAt: null })];
    const replies = await Promise.all([
      open(writeCaseNumber('VAYU', newCaseCode())), open(mine.caseNumber, '9825022002'), open(mine.caseNumber, '2001'), open(theirs.caseNumber), open(never.caseNumber),
      open('nonsense'), open(''), open(mine.caseNumber, ''), open(mine.caseNumber, PHONE, { at: 'no-such-firm' }), w.call('POST', '/portal/open'),
    ]);
    expect(replies[0].status).toBe(401);
    expect(replies[0].body.code).toBe('VERIFICATION_FAILED');
    expect(new Set(replies.map(says)).size).toBe(1);
  });

  it('and cannot turn a field into a database search', async () => {
    const f = await file(v4ub);
    for (const reply of [open({ contains: 'V' }), open([f.caseNumber]), open(f.caseNumber, { contains: '9' }), open(f.caseNumber, [PHONE]), open(f.caseNumber, 9825022001), open(f.caseNumber, PHONE, { at: { contains: '' } })])
      expect((await reply).status).toBe(401);
  });

  it('a file closed by the firm says so, but only to its own client', async () => {
    const f = await file(v4ub, { status: 'CLOSED_NO_DOCS', portalEnabledAt: null, closedAt: new Date() });
    expect(await open(f.caseNumber)).toMatchObject({ status: 410, body: { code: 'CASE_CLOSED' } });
    expect((await open(f.caseNumber, '9825022002')).status).toBe(401);
  });

  it('the reply holds nothing that is only for staff', async () => {
    const f = await file(v4ub);
    await w.prisma.docCaseDocument.createMany({ data: [
      { tenantId: v4ub.id, caseId: f.id, name: 'Bank statement', status: 'REJECTED', clientVisible: true, displayOrder: 0, rejectionReason: 'looks edited' },
      { tenantId: v4ub.id, caseId: f.id, name: 'Internal credit note', status: 'REQUESTED', clientVisible: false, displayOrder: 1 },
    ] });
    const staff = await w.staff(v4ub, 'admin');
    await w.prisma.docCaseNote.createMany({ data: [
      { tenantId: v4ub.id, caseId: f.id, content: 'Filed today', noteType: 'CUSTOMER', clientVisible: true, createdBy: staff.id },
      { tenantId: v4ub.id, caseId: f.id, content: 'Ask about the old loan', noteType: 'INTERNAL', clientVisible: false, createdBy: staff.id },
    ] });
    const { body, text } = await open(f.caseNumber);
    expect(body.file).toMatchObject({ needed: 1, documents: [{ name: 'Bank statement', state: 'SEND_AGAIN' }], updates: [{ text: 'Filed today' }] });
    for (const secret of [f.id, f.leadId, v4ub.id, staff.id, 'edited', 'Internal', 'old loan', '22001', 'Patel']) expect(text).not.toContain(secret);
  });
});

describe('guessing', () => {
  it('stops after five wrong numbers for half an hour, also for the right one, and only at that address', async () => {
    const f = await file(v4ub), from = '10.50.0.1';
    for (let i = 0; i < 5; i++) expect((await open(f.caseNumber, `982502210${i}`, { from })).status).toBe(401);
    const { status, body, headers } = await open(f.caseNumber, PHONE, { from });
    expect([status, body.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    const wait = +new Date(body.details.until) - Date.now();
    expect(wait).toBeGreaterThan(28 * MINUTE);
    expect(wait).toBeLessThanOrEqual(30 * MINUTE);
    expect(Number(headers.get('retry-after'))).toBeGreaterThan(28 * 60);
    expect((await open(f.caseNumber, PHONE)).status).toBe(200); // the client, at home
  });

  it('counts one IPv6 connection as one visitor, whichever of its addresses it uses', async () => {
    const f = await file(v4ub);
    for (let i = 1; i <= 5; i++) expect((await open(f.caseNumber, '9825022109', { from: `2001:db8:50:50::${i}` })).status).toBe(401);
    expect((await open(f.caseNumber, PHONE, { from: '2001:db8:50:50:ffff::6' })).status).toBe(429);
    expect((await open(f.caseNumber, PHONE, { from: '2001:db8:50:51::1' })).status).toBe(200);
  });

  it('counts by the address our own proxy saw, not by one the visitor claims', async () => {
    const f = await file(v4ub), statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await w.call('POST', '/portal/open', { headers: { 'x-forwarded-for': `10.51.0.${i}, 10.50.0.9`, 'x-real-ip': `10.51.0.${i}`, forwarded: `for=10.51.0.${i}` }, body: { at: page.v4ub, caseId: f.caseNumber, phone: '9825022109' } })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('asking again while waiting does not make the wait longer', async () => {
    const f = await file(v4ub), from = '10.50.0.2';
    for (let i = 0; i < 5; i++) await open(f.caseNumber, '9825022109', { from });
    const first = await open(f.caseNumber, PHONE, { from });
    for (let i = 0; i < 4; i++) await open(f.caseNumber, PHONE, { from });
    expect((await open(f.caseNumber, PHONE, { from })).body.details).toEqual(first.body.details);
  });

  it('twelve guesses at the same moment are five guesses', async () => {
    const f = await file(v4ub), from = '10.50.0.3';
    const statuses = (await Promise.all(Array.from({ length: 12 }, (_, i) => open(f.caseNumber, `98250221${10 + i}`, { from })))).map(({ status }) => status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s !== 401 && s !== 429)).toEqual([]);
  });

  it('is no easier with a passed CAPTCHA', async () => {
    desk.turn('ok');
    const f = await file(v4ub), from = '10.50.0.4';
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await open(f.caseNumber, '9825022109', { from, captcha: `good-guess-${f.code}-${i}` })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('a typing mistake is forgotten once the client gets in', async () => {
    const f = await file(v4ub), from = '10.50.0.5';
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 3; i++) expect((await open(f.caseNumber, '9825022109', { from })).status).toBe(401);
      expect((await open(f.caseNumber, PHONE, { from })).status).toBe(200);
    }
  });

  it('many files from one address: a CAPTCHA after 20 wrong tries, a wait after 60 where there is no CAPTCHA', async () => {
    const guess = (from: string, captcha?: string) => open(writeCaseNumber('VAYU', newCaseCode()), PHONE, { from, captcha });
    desk.turn('ok');
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push((await guess('10.50.1.1')).status);
    expect(statuses).toEqual([...Array(20).fill(401), 403]);
    expect((await guess('10.50.1.1', 'good-many')).status).toBe(401);
    desk.turn('none');
    for (let i = 0; i < 60; i++) expect((await guess('10.50.1.2')).status).toBe(401);
    expect((await guess('10.50.1.2')).status).toBe(429);
  });

  it('one file from many addresses: strangers cause a CAPTCHA, and never lock the client out', async () => {
    const f = await file(v4ub);
    for (let i = 0; i < 10; i++) expect((await open(f.caseNumber, '9825022109')).status).toBe(401);
    desk.turn('ok');
    expect(await open(f.caseNumber)).toMatchObject({ status: 403, body: { code: 'CAPTCHA_REQUIRED' } });
    expect((await open(f.caseNumber, PHONE, { captcha: `good-${f.code}` })).status).toBe(200);
    for (const state of ['none', 'down'] as const) {
      desk.turn(state);
      for (let i = 0; i < 25; i++) await open(f.caseNumber, '9825022109');
      expect((await open(f.caseNumber, PHONE, { captcha: 'x' })).status).toBe(200);
    }
  });
});

describe('an opened file', () => {
  it('shows a note for the client as soon as staff write it, and never an internal one', async () => {
    const f = await file(v4ub), staff = await w.staff(v4ub, 'admin'), notes = new DocumentationService(w.prisma);
    const write = (noteType: 'CUSTOMER' | 'INTERNAL', content: string) => notes.addNote({ tenantId: v4ub.id, userId: staff.id }, f.id, { noteType, content });
    expect(await write('CUSTOMER', 'We filed your return')).toMatchObject({ clientVisible: true, clientVisibleAt: expect.any(Date) });
    expect(await write('INTERNAL', 'Ask about the old loan')).toMatchObject({ clientVisible: false, clientVisibleAt: null });
    const { body, text } = await open(f.caseNumber);
    expect(body.file.updates).toMatchObject([{ text: 'We filed your return' }]);
    expect(text).not.toContain('old loan');
  });

  it('closes with the session: signed out, ended by staff, over, or never real', async () => {
    const f = await file(v4ub);
    const tokens = await Promise.all([1, 2, 3].map(async () => (await open(f.caseNumber)).body.token as string));
    expect((await w.call('POST', '/portal/sign-out', { as: { token: tokens[0] } })).status).toBe(204);
    expect((await read(tokens[0])).status).toBe(401);
    expect((await read(tokens[1])).status).toBe(200);
    await w.prisma.portalSession.updateMany({ where: { caseId: f.id, revokedAt: null }, data: { expiresAt: new Date(Date.now() - 1) } });
    for (const token of [tokens[1], tokens[2], 'x'.repeat(43), '']) expect((await read(token)).status).toBe(401);
  });

  it.each<[string, Prisma.DocCaseUncheckedUpdateInput]>([
    ['is deleted', { deletedAt: new Date() }], ['is cancelled', { status: 'CANCELLED' }], ['is no longer open to its client', { portalEnabledAt: null }],
  ])('goes away at the next look when it %s', async (_, data) => {
    const f = await file(v4ub);
    const { token } = (await open(f.caseNumber)).body;
    await w.prisma.docCase.update({ where: { id: f.id }, data });
    const reply = await read(token);
    expect([reply.status, reply.body.code]).toEqual([401, 'SESSION_EXPIRED']);
    expect(reply.text).not.toContain(f.code);
  });

  it('is no way into the CRM, and a staff session is no way into a file', async () => {
    const staff = await w.staff(v4ub, 'admin'), f = await file(v4ub);
    const { token } = (await open(f.caseNumber)).body;
    for (const path of ['/users/me', '/leads', '/firm', `/portal/file/${f.caseNumber}`, '/portal/session-stats']) expect([path, (await w.call('GET', path, { as: { token } })).status]).toEqual([path, 401]);
    for (const other of [staff.token, staff.refreshToken, staff.sessionId]) expect((await read(other)).status).toBe(401);
    for (const other of [staff.token, 'nobody', token, token]) expect((await w.call('POST', '/portal/sign-out', { as: { token: other } })).status).toBe(204);
    expect((await w.call('GET', '/firm', { as: staff })).status).toBe(200); // still signed in
  });

  it('notes the visit in the database now and then, not on every look', async () => {
    const f = await file(v4ub);
    const { token } = (await open(f.caseNumber)).body;
    const seen = async () => (await w.prisma.portalSession.findFirstOrThrow({ where: { caseId: f.id } })).lastSeenAt;
    await read(token);
    const first = await seen();
    await read(token);
    expect(await seen()).toEqual(first);
    await w.prisma.portalSession.updateMany({ where: { caseId: f.id }, data: { lastSeenAt: new Date(Date.now() - 6 * MINUTE) } });
    await read(token);
    expect(+(await seen())!).toBeGreaterThan(Date.now() - MINUTE);
  });

  it.each<[string, Prisma.TenantUpdateInput, Prisma.TenantUpdateInput]>([
    ['suspended by HPX Eigen', { status: 'SUSPENDED' }, { status: 'ACTIVE' }],
    ['with its portal switched off', { settings: { upsert: { create: { portalOpen: false }, update: { portalOpen: false } } } }, { settings: { update: { portalOpen: true } } }],
    ['whose name waits for a review', { nameHeldAt: new Date() }, { nameHeldAt: null }],
  ])('is not readable at a firm %s, on any page', async (_, close, reopen) => {
    const f = await file(saral);
    const { token } = (await open(f.caseNumber, PHONE, { at: page.saral })).body;
    await change(saral, close);
    try {
      for (const reply of [await read(token), await open(f.caseNumber, PHONE, { at: null })]) {
        expect([reply.status, reply.body.code]).toEqual([403, 'PORTAL_CLOSED']);
        expect(reply.text).not.toContain(f.code);
      }
      expect((await open(f.caseNumber, PHONE, { at: page.saral })).status).not.toBe(200);
      expect((await open(f.caseNumber, '9825022109', { at: null })).status).toBe(401); // a stranger learns nothing of it
    } finally { await change(saral, reopen); }
    expect((await read(token)).status).toBe(200);
  });
});

describe('the staff preview', () => {
  let owner: Person;
  beforeAll(async () => { owner = await w.staff(v4ub, 'admin'); });
  const preview = (caseNumber: string, as: Person | null = owner) => w.call('GET', `/portal/file/${encodeURIComponent(caseNumber)}`, { as });

  it('is exactly what the client gets, with what staff need to help on the phone', async () => {
    const f = await file(v4ub);
    const seen = (await open(f.caseNumber)).body;
    expect(await preview(f.caseNumber)).toMatchObject({ status: 200, body: { firm: seen.firm, file: seen.file, live: true, phoneEnds: '2001' } });
    expect((await preview(`HPX-${f.code}`)).body.file).toEqual(seen.file);
  });

  it('says when the client cannot open the file yet', async () => {
    expect((await preview((await file(v4ub, { portalEnabledAt: null })).caseNumber)).body.live).toBe(false);
    expect((await preview((await file(v4ub, { status: 'CLOSED_NO_DOCS', portalEnabledAt: null })).caseNumber)).body.live).toBe(false);
  });

  it('is written to the activity log', async () => {
    const f = await file(v4ub);
    await preview(f.caseNumber);
    expect(await w.prisma.auditLog.count({ where: { tenantId: v4ub.id, eventType: 'PORTAL_PREVIEW_VIEWED', entityId: f.id, actorUserId: owner.id } })).toBe(1);
  });

  it('is closed to another firm, to people without the permission and to visitors', async () => {
    const f = await file(v4ub);
    expect((await preview(f.caseNumber, await w.staff(saral, 'admin'))).status).toBe(404);
    expect((await preview(f.caseNumber, await w.staff(v4ub, ['doc:view', 'doc:case:view-all']))).status).toBe(403);
    expect((await preview(f.caseNumber, null)).status).toBe(401);
    expect((await preview('nonsense')).status).toBe(404);
    expect((await w.call('GET', `/portal/preview/${f.caseNumber}`, { as: owner })).status).toBe(404); // the address before 2026-12-27
  });

  it('shows staff only the files they can open elsewhere in the CRM', async () => {
    const executive = await w.staff(v4ub, ['doc:view', 'portal:preview'], {}, 'OWN');
    const [theirs, colleagues] = [await file(v4ub, {}, { ownerId: executive.id }), await file(v4ub)];
    expect((await preview(theirs.caseNumber, executive)).status).toBe(200);
    expect((await preview(colleagues.caseNumber, executive)).status).toBe(404);
    expect((await preview(colleagues.caseNumber, await w.staff(v4ub, ['doc:view', 'doc:case:view-all', 'portal:preview']))).status).toBe(200);
  });
});

it('the last four digits of the phone number open nothing: not at the old address, not at the new one', async () => {
  const f = await file(v4ub);
  const old = { caseNumber: f.caseNumber, phoneLast4: '2001' };
  expect((await w.call('POST', '/portal/verify', { body: old })).status).toBe(404);
  expect((await w.call('POST', '/portal/open', { body: { at: page.v4ub, ...old } })).status).toBe(401);
  expect((await open(f.caseNumber, '2001')).status).toBe(401);
  expect(await w.prisma.portalSession.count({ where: { caseId: f.id } })).toBe(0);
  const { token } = (await open(f.caseNumber)).body;
  expect((await w.call('GET', '/portal/case', { as: { token } })).status).toBe(404);
});

it('nothing private is kept by a browser or a proxy, whatever the answer is', async () => {
  const f = await file(v4ub), owner = await w.staff(v4ub, 'admin');
  const { token } = (await open(f.caseNumber)).body;
  const replies = { open: await open(f.caseNumber), refused: await open(f.caseNumber, '9825022109'), file: await read(token), over: await read('x'), signOut: await w.call('POST', '/portal/sign-out', { as: { token: 'x' } }),
    staff: await w.call('GET', `/portal/file/${f.caseNumber}`, { as: owner }), noFirm: await w.call('GET', '/portal/firm?at=no-such-firm') };
  expect(Object.entries(replies).filter(([, { headers }]) => headers.get('cache-control') !== 'no-store').map(([name]) => name)).toEqual([]);
});

describe('a firm’s own web address', () => {
  const origin = 'https://track.vayu.test';
  it('can call the portal through its page, and other pages still cannot read the answers', async () => {
    const f = await file(v4ub);
    const reply = await w.call('POST', '/portal/open', { headers: { origin }, body: { at: page.v4ub, caseId: f.caseNumber, phone: PHONE } });
    expect(reply.status).toBe(200);
    expect(reply.headers.get('access-control-allow-origin')).toBeNull();
    expect((await w.call('POST', '/mandate/upload-url', { headers: { origin }, body: {} })).status).toBe(400);
  });

  it('gets no further than that', async () => {
    const owner = await w.staff(v4ub, 'admin');
    for (const [method, path] of [['GET', '/leads'], ['POST', '/auth/login'], ['GET', '/firm']] as const) {
      const reply = await w.call(method, path, { as: owner, headers: { origin }, ...(method === 'POST' && { body: {} }) });
      expect([reply.status, reply.body.code]).toEqual([403, 'ORIGIN_NOT_ALLOWED']);
    }
  });
});

describe('many clients at one moment', () => {
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  /** Counts how many files the server reads side by side; every reading takes 40 ms longer than it would. */
  const watched = () => {
    const real = PortalService.prototype.read, seen = { now: 0, most: 0, all: 0 };
    const spy = jest.spyOn(PortalService.prototype, 'read').mockImplementation(async function (this: PortalService, token: string) {
      seen.all++; seen.most = Math.max(seen.most, ++seen.now);
      try { await pause(40); return await real.call(this, token); } finally { seen.now--; }
    });
    return { seen, stop: () => spy.mockRestore() };
  };

  it('wait their turn, so the firm’s staff still get the database', async () => {
    const f = await file(v4ub), { token } = (await open(f.caseNumber)).body, { seen, stop } = watched();
    const replies = await Promise.all(Array.from({ length: 40 }, () => read(token)));
    stop();
    expect(replies.filter(({ status }) => status !== 200)).toEqual([]);
    expect(seen.most).toBe(PORTAL_AT_ONCE);
  });

  it('who has gone in the meantime costs nothing', async () => {
    const f = await file(v4ub), { token } = (await open(f.caseNumber)).body, { seen, stop } = watched();
    const gone = new AbortController();
    const left = Array.from({ length: 30 }, () => fetch(`${w.base}/api/v1/portal/file`, { headers: { authorization: `Bearer ${token}` }, signal: gone.signal }).catch(() => 'left'));
    await pause(30); gone.abort(); await Promise.all(left);
    expect((await read(token)).status).toBe(200);
    stop();
    expect(seen.all).toBeLessThanOrEqual(PORTAL_AT_ONCE + 1); // those already being served, and the one who stayed
  });

  it('and loses none of the tries for that file', async () => {
    const f = await file(v4ub), { token } = (await open(f.caseNumber)).body, { stop } = watched(), from = someAddress(), gone = new AbortController();
    const busy = Array.from({ length: PORTAL_AT_ONCE * 10 }, () => read(token)); // about 400 ms of work
    await pause(30);
    const left = Array.from({ length: 8 }, () => fetch(`${w.base}/api/v1/portal/open`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ at: page.v4ub, caseId: f.caseNumber, phone: PHONE }), signal: gone.signal,
    }).catch(() => 'left'));
    await pause(120); gone.abort(); await Promise.all([...left, ...busy]); await pause(50);
    stop();
    expect((await open(f.caseNumber, '9825022109', { from })).status).toBe(401); // counted from one again, not from nine
    expect((await open(f.caseNumber, PHONE, { from })).status).toBe(200);
  });
});
