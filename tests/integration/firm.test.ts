/** A firm's own identity: who may see it, who may change it, and what the public gets. Real app, real Postgres. */
import { openWorld, World } from '../helpers/world';
import { FirmService, forgetFirm } from '../../src/services/firm.service';

jest.setTimeout(30_000);
let w: World;
beforeAll(async () => { w = await openWorld(); }, 30_000);
afterAll(async () => { await w.close(); }, 30_000);

/** Smallest honest images: a real header with the given size, then filler. Enough for a reader of headers. */
const png = (width: number, height: number, bytes = 200) => {
  const b = Buffer.alloc(bytes);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b);
  b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
};
const jpeg = (width: number, height: number) => {
  const b = Buffer.concat([Buffer.from('ffd8ffe00010', 'hex'), Buffer.alloc(14), Buffer.from('ffc0001108', 'hex'), Buffer.alloc(20)]);
  b.writeUInt16BE(height, 25); b.writeUInt16BE(width, 27);
  return b;
};
const at = (address: string) => w.call('GET', `/portal/firm?at=${encodeURIComponent(address)}`);
const slugOf = (firm: { portalUrl: string }) => firm.portalUrl.replace('/p/', '');

describe('a firm that existed before this release', () => {
  it('gets one portal address the first time anyone needs it, even when ten people ask at once', async () => {
    const v4ub = await w.firm('Vfourub Solutions');
    const clerk = await w.staff(v4ub, []);
    const replies = await Promise.all(Array.from({ length: 10 }, () => w.call('GET', '/firm', { as: clerk })));
    expect([...new Set(replies.map((r) => `${r.status} ${r.body.portalUrl}`))]).toEqual(['200 /p/vfourub']);
    expect(replies[0].body).toMatchObject({ name: 'Vfourub Solutions', held: false });
    expect(await w.prisma.portalAddress.count({ where: { tenantId: v4ub.id } })).toBe(1);
  });

  it('shares its name with another firm but never its address', async () => {
    const urls = [];
    for (let i = 0; i < 3; i++) urls.push((await w.call('GET', '/firm', { as: await w.staff(await w.firm('Twin Advisers Ltd'), []) })).body.portalUrl);
    expect(urls).toEqual(['/p/twin-advisers', '/p/twin-advisers-ltd', '/p/twin-advisers-2']);
  });

  it('gets a neutral address when its name has no Latin letters', async () => {
    const hindi = await w.firm('श्री गणेश एंटरप्राइजेज');
    const firm = (await w.call('GET', '/firm', { as: await w.staff(hindi, []) })).body;
    expect(firm.portalUrl).toMatch(/^\/p\/firm-[a-z2-9]{6}$/);
  });
});

describe('who may see and change it', () => {
  it('is closed to a signed-out visitor, readable by staff, and changed only with firm:manage', async () => {
    const firm = await w.firm('Gatekeeper Tax');
    const clerk = await w.staff(firm, ['lead:view', 'role:manage']);
    expect((await w.call('GET', '/firm')).status).toBe(401);
    expect((await w.call('GET', '/firm', { as: clerk })).status).toBe(200);
    for (const [method, path, body] of [['PATCH', '/firm', { name: 'Taken over' }], ['PUT', '/firm/logo', { image: '' }], ['DELETE', '/firm/logo', undefined]] as const) {
      expect([path, (await w.call(method, path, { as: clerk, body })).status]).toEqual([path, 403]);
      expect([path, (await w.call(method, path, { body })).status]).toEqual([path, 401]);
    }
    expect((await w.prisma.tenant.findUniqueOrThrow({ where: { id: firm.id } })).name).toBe('Gatekeeper Tax');
  });

  it('changes only your own firm, whatever ID you send along, and never the fields we did not offer', async () => {
    const [mine, theirs] = [await w.firm('Mine Advisory'), await w.firm('Theirs Advisory')];
    const me = await w.staff(mine, 'admin');
    const res = await w.call('PATCH', '/firm', { as: me, body: { color: '#0A7A4B', id: theirs.id, tenantId: theirs.id, status: 'ARCHIVED', isActive: false, nameHeldAt: null }, headers: { 'x-tenant-id': theirs.id } });
    expect(res.status).toBe(200);
    expect(await w.prisma.tenant.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({ brandColor: null, status: 'ACTIVE' });
    expect(await w.prisma.tenant.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ brandColor: '#0A7A4B', status: 'ACTIVE', isActive: true });
  });
});

describe('a rename', () => {
  it('shows everywhere at once, keeps the address, and is written to the log with both names', async () => {
    const firm = await w.firm('Oldname Partners');
    const [owner, clerk] = [await w.staff(firm, 'admin'), await w.staff(firm, [])];
    const before = (await w.call('GET', '/firm', { as: owner })).body;
    expect((await w.call('PATCH', '/firm', { as: owner, body: { name: '  Newname   Partners ' } })).body.name).toBe('Newname Partners');
    expect((await w.call('GET', '/users/me', { as: clerk })).body.data.firm).toMatchObject({ name: 'Newname Partners', portalUrl: before.portalUrl });
    expect((await at(slugOf(before))).body.name).toBe('Newname Partners');
    const log = await w.prisma.auditLog.findFirstOrThrow({ where: { tenantId: firm.id, eventType: 'FIRM_RENAMED' } });
    expect(log).toMatchObject({ actorUserId: owner.id, payload: { from: 'Oldname Partners', to: 'Newname Partners' } });
  });

  it('to the name of a bank waits: the old name stays live, and typing the old name again cancels it', async () => {
    const firm = await w.firm('Honest Finance');
    const owner = await w.staff(firm, 'admin');
    const asked = (await w.call('PATCH', '/firm', { as: owner, body: { name: 'State Bank of India' } })).body;
    expect(asked).toMatchObject({ name: 'Honest Finance', pendingName: 'State Bank of India', held: false });
    expect((await at(slugOf(asked))).body).toMatchObject({ name: 'Honest Finance', open: true });
    expect((await w.call('PATCH', '/firm', { as: owner, body: { name: 'Honest Finance' } })).body).toMatchObject({ name: 'Honest Finance', pendingName: null });
  });

  it('of a held firm to an honest name opens it', async () => {
    const firm = await w.firm('HDFC Bank Helpdesk', { nameHeldAt: new Date() });
    const owner = await w.staff(firm, 'admin');
    expect((await w.call('GET', '/firm', { as: owner })).body).toMatchObject({ held: true, portalUrl: null });
    expect((await w.call('PATCH', '/firm', { as: owner, body: { name: 'Helpdesk Advisory' } })).body).toMatchObject({ held: false, portalUrl: '/p/helpdesk-advisory' });
  });

  it('leaves invoices that were sent as they are, and a draft goes out under the new name', async () => {
    const firm = await w.firm('Rao Advisory');
    const owner = await w.staff(firm, 'admin');
    const lead = await w.prisma.lead.create({ data: { tenantId: firm.id, firstName: 'Kiran', lastName: 'Shah', phone: '+919825044001', company: 'Shah Textiles', ownerId: owner.id } });
    const make = async (status: string) => (await w.call('POST', '/invoices', { as: owner, body: { leadId: lead.id, amount: 1000, status, issuerName: 'Typed By Hand' } })).body;
    const [sent, draft] = [await make('SENT'), await make('DRAFT')];
    expect([sent.issuerName, draft.issuerName]).toEqual(['Rao Advisory', null]);

    await w.call('PATCH', '/firm', { as: owner, body: { name: 'Rao and Daughters' } });
    await w.call('PATCH', `/invoices/${draft.id}`, { as: owner, body: { status: 'SENT', issuerName: 'Typed By Hand' } });
    await w.call('PATCH', `/invoices/${sent.id}`, { as: owner, body: { status: 'CANCELLED' } });
    const list = (await w.call('GET', '/invoices', { as: owner })).body.data as { id: string; issuerName: string }[];
    expect(Object.fromEntries(list.map((i) => [i.id, i.issuerName]))).toEqual({ [sent.id]: 'Rao Advisory', [draft.id]: 'Rao and Daughters' });
  });

  it('signs reminders to clients until the firm types a signature, also where our old default was saved', async () => {
    const signature = async (firm: { id: string }) => (await w.call('GET', '/settings/crm', { as: await w.staff(firm, 'admin') })).body.pendingReminderOrgName;
    expect(await signature(await w.firm('Untouched Partners'))).toBe('Untouched Partners');
    expect(await signature(await w.firm('Saved Once Partners', { settings: { create: { pendingReminderOrgName: 'Team HPX Eigen' } } }))).toBe('Saved Once Partners');
    expect(await signature(await w.firm('Typed Partners', { settings: { create: { pendingReminderOrgName: 'Team Asha' } } }))).toBe('Team Asha');
  });

  it('takes the reminder signature along only when that was the old firm name', async () => {
    const [copy, own] = [await w.firm('Signature One', { settings: { create: { pendingReminderOrgName: 'Signature One' } } }), await w.firm('Signature Two', { settings: { create: { pendingReminderOrgName: 'Team Asha' } } })];
    for (const firm of [copy, own]) await w.call('PATCH', '/firm', { as: await w.staff(firm, 'admin'), body: { name: 'Signature New' } });
    expect((await w.prisma.tenantSettings.findUniqueOrThrow({ where: { tenantId: copy.id } })).pendingReminderOrgName).toBe('Signature New');
    expect((await w.prisma.tenantSettings.findUniqueOrThrow({ where: { tenantId: own.id } })).pendingReminderOrgName).toBe('Team Asha');
  });
});

describe('what an admin may type', () => {
  it.each([
    ['name', '<script>alert(1)</script>'], ['name', 'X'], ['name', ''], ['name', { $ne: null }],
    ['color', 'red'], ['casePrefix', 'HPX'], ['casePrefix', 'A-B'], ['contactEmail', 'me@localhost'], ['contactPhone', '12'],
    ['contactAddress', 'x'.repeat(201)], ['welcome', '<b>hello</b>'], ['welcome', 'x'.repeat(161)], ['language', 'fr'], ['open', 'yes'], ['address', 'login'], ['address', '../admin'],
  ])('%s: %j is refused by field, and nothing is saved', async (field, value) => {
    const firm = await w.firm('Strict Tax');
    const owner = await w.staff(firm, 'admin');
    const res = await w.call('PATCH', '/firm', { as: owner, body: { contactAddress: '12 MG Road, Pune', [field]: value } });
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.details.fields)).toEqual([field]);
    const saved = await w.prisma.tenant.findUniqueOrThrow({ where: { id: firm.id } });
    expect([saved.name, saved.contactAddress]).toEqual(['Strict Tax', null]);
  });

  it('saves everything else, and an empty value clears an optional field', async () => {
    const firm = await w.firm('Generous Tax');
    const owner = await w.staff(firm, 'admin');
    const patch = { casePrefix: 'gen', contactEmail: 'Office@Generous.test', contactPhone: '98250 10001', contactAddress: '12 MG Road,\n Pune', open: false, showExpected: true, showDocuments: false, showUpdates: false, welcome: 'We answer within one day.', language: 'hi', color: '#8a1c1c' };
    const saved = (await w.call('PATCH', '/firm', { as: owner, body: patch })).body;
    expect(saved).toMatchObject({ casePrefix: 'GEN', color: '#8A1C1C', contact: { email: 'office@generous.test', phone: '+919825010001', address: '12 MG Road, Pune' }, portal: { open: false, showExpected: true, showDocuments: false, showUpdates: false, welcome: 'We answer within one day.', language: 'hi' } });
    expect((await w.call('PATCH', '/firm', { as: owner, body: { contactPhone: '', welcome: null, color: null } })).body).toMatchObject({ color: null, contact: { phone: null, email: 'office@generous.test' }, portal: { welcome: null } });
  });
});

describe('the portal address', () => {
  it('can be changed, the old one keeps working, and nobody else can ever take either', async () => {
    const [firm, rival] = [await w.firm('Movable Advisory'), await w.firm('Rival Advisory')];
    const [owner, other] = [await w.staff(firm, 'admin'), await w.staff(rival, 'admin')];
    await w.call('GET', '/firm', { as: owner });
    expect((await w.call('PATCH', '/firm', { as: owner, body: { address: 'movable' } })).body.portalUrl).toBe('/p/movable');
    expect((await at('movable-advisory')).body.name).toBe('Movable Advisory');
    for (const address of ['movable', 'movable-advisory']) {
      const stolen = await w.call('PATCH', '/firm', { as: other, body: { address } });
      expect([stolen.status, Object.keys(stolen.body.details.fields)]).toEqual([409, ['address']]);
    }
    expect((await w.call('PATCH', '/firm', { as: owner, body: { address: 'movable-advisory' } })).body.portalUrl).toBe('/p/movable-advisory');
    expect(await w.prisma.portalAddress.count({ where: { tenantId: firm.id } })).toBe(2);
  });

  it('cannot be used to collect names: a firm gets five', async () => {
    const owner = await w.staff(await w.firm('Collector Advisory'), 'admin');
    await w.call('GET', '/firm', { as: owner });
    const codes = [];
    for (const n of [1, 2, 3, 4, 5]) codes.push((await w.call('PATCH', '/firm', { as: owner, body: { address: `collector-${n}` } })).status);
    expect(codes).toEqual([200, 200, 200, 200, 422]);
  });
});

describe('the logo', () => {
  it('is stored, served to anyone as an image that cannot run as a page, and taken away again', async () => {
    const firm = await w.firm('Logo Advisory');
    const owner = await w.staff(firm, 'admin');
    for (const [image, type] of [[png(512, 128), 'image/png'], [jpeg(300, 300), 'image/jpeg']] as const) {
      const saved = await w.call('PUT', '/firm/logo', { as: owner, body: { image: image.toString('base64') } });
      expect(saved.status).toBe(200);
      const seen = await fetch(`${w.base}${saved.body.logoUrl}`);
      expect([seen.status, seen.headers.get('content-type'), seen.headers.get('x-content-type-options')]).toEqual([200, type, 'nosniff']);
      expect(seen.headers.get('content-security-policy')).toMatch(/sandbox/);
      expect(seen.headers.get('cache-control')).toMatch(/immutable/);
      expect(Buffer.from(await seen.arrayBuffer()).equals(image)).toBe(true);
    }
    expect((await w.call('DELETE', '/firm/logo', { as: owner })).body.logoUrl).toBeNull();
    expect((await w.call('DELETE', '/firm/logo', { as: owner })).status).toBe(200); // pressing twice is no error
  });

  it.each([
    ['an SVG with script', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['a web page', Buffer.from('<!doctype html><script>alert(1)</script>')],
    ['a picture that unfolds to 900 million points', png(30_000, 30_000)],
    ['a picture of 257 KB', png(100, 100, 257 * 1024)],
    ['a PNG header with nothing behind it', png(100, 100).subarray(0, 12)],
    ['a dot', png(1, 1)],
  ])('refuses %s', async (_what, bytes) => {
    const firm = await w.firm('Hostile Logo');
    const res = await w.call('PUT', '/firm/logo', { as: await w.staff(firm, 'admin'), body: { image: bytes.toString('base64') } });
    expect(res.status).toBe(400);
    expect(await w.prisma.tenantLogo.count({ where: { tenantId: firm.id } })).toBe(0);
  });

  it('refuses text that is not base64, a web address and a list', async () => {
    const owner = await w.staff(await w.firm('Hostile Logo Text'), 'admin');
    for (const image of ['https://evil.test/logo.png', 'data:image/png;base64,iVBORw0KGgo=', ['iVBORw0KGgo='], null, 7]) expect((await w.call('PUT', '/firm/logo', { as: owner, body: { image } })).status).toBe(400);
  });
});

describe('what the public gets', () => {
  it('is the name, the look and the contact details, and no internal value', async () => {
    const firm = await w.firm('Public Advisory', { contactEmail: 'office@public.test', contactPhone: '+912212345678', brandColor: '#123456' });
    const { portalUrl } = (await w.call('GET', '/firm', { as: await w.staff(firm, []) })).body;
    const seen = await at(slugOf({ portalUrl }));
    expect(seen.body).toEqual({ name: 'Public Advisory', color: '#123456', logoUrl: null, casePrefix: 'HPX', open: true, language: 'en', welcome: null, contact: { email: 'office@public.test', phone: '+912212345678', address: null } });
    expect(seen.text).not.toContain(firm.id);
    expect(seen.headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('has the letters of the firm’s Case IDs, for the example in the empty field', async () => {
    const firm = await w.firm('Lettered Advisory', { casePrefix: 'V4UB' });
    const { portalUrl } = (await w.call('GET', '/firm', { as: await w.staff(firm, []) })).body;
    expect((await at(slugOf({ portalUrl }))).body.casePrefix).toBe('V4UB');
  });

  it('is a plain "not found" for unknown, malformed and held addresses alike', async () => {
    const held = await w.firm('Punjab National Bank Loans', { nameHeldAt: new Date() });
    await w.call('GET', '/firm', { as: await w.staff(held, []) });
    const replies = await Promise.all(['nobody-here', "x' OR 1=1 --", '', '%00', 'A'.repeat(5000)].map(at));
    expect(new Set(replies.map((r) => `${r.status} ${r.body.code} ${r.body.message}`)).size).toBe(1);
    expect(replies[0].status).toBe(404);
    expect(await w.prisma.portalAddress.count({ where: { tenantId: held.id } })).toBe(0);
  });

  it.each([['suspended', { status: 'SUSPENDED' }], ['archived', { status: 'ARCHIVED' }], ['switched off', { isActive: false }], ['closed by the firm', { settings: { create: { portalOpen: false } } }]])('says a %s firm is not open, without its contact details unless the firm itself closed it', async (why, data) => {
    const firm = await w.firm(`Closed ${why}`, { contactEmail: 'office@closed.test' });
    const { portalUrl } = (await w.call('GET', '/firm', { as: await w.staff(firm, []) })).body;
    await w.prisma.tenant.update({ where: { id: firm.id }, data: data as never });
    forgetFirm(firm.id);
    const seen = (await at(slugOf({ portalUrl }))).body;
    expect(seen.open).toBe(false);
    expect(seen.contact.email).toBe(why === 'closed by the firm' ? 'office@closed.test' : null);
  });

  it('stays open for a firm still marked PROVISIONING', async () => {
    const firm = await w.firm('Provisioning Advisory', { status: 'PROVISIONING' });
    const { portalUrl } = (await w.call('GET', '/firm', { as: await w.staff(firm, []) })).body;
    expect((await at(slugOf({ portalUrl }))).body.open).toBe(true);
  });
});

describe('a name that waits for a review', () => {
  const service = () => new FirmService(w.prisma);
  const waitsFor = async (id: string) => (await service().waitingNames()).find((firm) => firm.id === id);

  it('is listed with whom to ask, and approving it renames the firm everywhere, like any rename', async () => {
    const firm = await w.firm('Honest Lending', { contactPhone: '+919825044002', settings: { create: { pendingReminderOrgName: 'Honest Lending' } } });
    const owner = await w.staff(firm, 'admin');
    const before = (await w.call('PATCH', '/firm', { as: owner, body: { name: 'HPX Lending' } })).body;
    expect(await waitsFor(firm.id)).toMatchObject({ asked: 'HPX Lending', now: 'Honest Lending', contactPhone: '+919825044002' });

    await service().review(firm.id, 'HPX Lending', true);
    expect((await w.call('GET', '/firm', { as: owner })).body).toMatchObject({ name: 'HPX Lending', pendingName: null, held: false, portalUrl: before.portalUrl });
    expect((await at(slugOf(before))).body.name).toBe('HPX Lending');
    expect((await w.prisma.tenantSettings.findUniqueOrThrow({ where: { tenantId: firm.id } })).pendingReminderOrgName).toBe('HPX Lending');
    expect(await w.prisma.auditLog.findFirst({ where: { tenantId: firm.id, eventType: 'FIRM_RENAMED' } })).toMatchObject({ actorUserId: null, payload: { from: 'Honest Lending', to: 'HPX Lending' } });
    expect(await waitsFor(firm.id)).toBeUndefined();
    expect((await w.call('PATCH', '/firm', { as: owner, body: { name: 'HPX Lending', contactPhone: '+919825044003' } })).body).toMatchObject({ name: 'HPX Lending', pendingName: null });
  });

  it('from the sign-up opens the portal once it is approved', async () => {
    const firm = await w.firm('Kotak Helpdesk', { nameHeldAt: new Date() });
    const owner = await w.staff(firm, 'admin');
    expect(await waitsFor(firm.id)).toMatchObject({ asked: 'Kotak Helpdesk', now: null });
    await expect(service().review(firm.id, 'Kotak Helpdesk', false)).rejects.toThrow('stays closed');
    await service().review(firm.id, 'Kotak Helpdesk', true);
    const open = (await w.call('GET', '/firm', { as: owner })).body;
    expect(open).toMatchObject({ name: 'Kotak Helpdesk', held: false, portalUrl: expect.stringMatching(/^\/p\//) });
    expect((await at(slugOf(open))).body.name).toBe('Kotak Helpdesk');
    expect(await w.prisma.auditLog.count({ where: { tenantId: firm.id, eventType: 'APPROVED_THE_FIRM_NAME' } })).toBe(1);
  });

  it('is dropped when it is refused, and the firm keeps its name', async () => {
    const firm = await w.firm('Quiet Partners');
    const owner = await w.staff(firm, 'admin');
    await w.call('PATCH', '/firm', { as: owner, body: { name: 'Ministry of Loans' } });
    await service().review(firm.id, 'Ministry of Loans', false);
    expect((await w.call('GET', '/firm', { as: owner })).body).toMatchObject({ name: 'Quiet Partners', pendingName: null });
    expect(await w.prisma.auditLog.findFirst({ where: { tenantId: firm.id, eventType: 'REFUSED_THE_FIRM_NAME' } })).toMatchObject({ payload: { from: 'Quiet Partners', to: 'Ministry of Loans' } });
    expect((await w.call('GET', '/audit-logs?limit=5', { as: owner })).body.data).toContainEqual(expect.objectContaining({ eventType: 'REFUSED_THE_FIRM_NAME', who: null, about: 'Ministry of Loans' }));
  });

  it('is approved only as it was read: not another name typed meanwhile, not twice, not for another firm', async () => {
    const [firm, other] = [await w.firm('Slow Partners'), await w.firm('Other Partners')];
    const owner = await w.staff(firm, 'admin');
    await w.call('PATCH', '/firm', { as: owner, body: { name: 'HPX Partners' } });
    await w.call('PATCH', '/firm', { as: owner, body: { name: 'State Bank of India' } });
    for (const [id, name] of [[firm.id, 'HPX Partners'], [firm.id, 'Slow Partners'], [other.id, 'State Bank of India'], [other.id, 'Other Partners']]) await expect(service().review(id!, name!, true)).rejects.toThrow('does not wait');
    expect((await w.call('GET', '/firm', { as: owner })).body).toMatchObject({ name: 'Slow Partners', pendingName: 'State Bank of India' });
    await service().review(firm.id, 'State Bank of India', true);
    await expect(service().review(firm.id, 'State Bank of India', true)).rejects.toThrow('does not wait');
  });

  it('cannot be approved by the firm itself, whatever it sends', async () => {
    const firm = await w.firm('Eager Partners');
    const owner = await w.staff(firm, 'admin');
    const sent = await w.call('PATCH', '/firm', { as: owner, body: { name: 'HPX Eager', pendingName: null, nameHeldAt: null, approve: true, held: false } });
    expect(sent.body).toMatchObject({ name: 'Eager Partners', pendingName: 'HPX Eager' });
  });
});
