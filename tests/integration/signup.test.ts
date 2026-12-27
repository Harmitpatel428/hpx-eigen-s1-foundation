/** Opening a firm: five details, a letter, a password. Real app, real Postgres; only the mail service is replaced. */
import * as crypto from 'crypto';
import { PASSWORD, Reply, openMailbox, openWorld, someAddress, World } from '../helpers/world';

jest.setTimeout(30_000);
let w: World;
let box: ReturnType<typeof openMailbox>;
beforeAll(async () => { w = await openWorld(); box = openMailbox(); });
beforeEach(() => { box.sent = []; box.state = 'ok'; });
afterAll(async () => {
  box.close();
  await w.prisma.signupRequest.deleteMany({ where: { email: { endsWith: '@signup.test' } } });
  await w.close();
});

const newEmail = () => `${crypto.randomUUID().slice(0, 12)}@signup.test`;
const typed = (more: object = {}) => ({ companyName: 'Vfourub Solutions', name: 'Meera Nair', email: newEmail(), phone: '+91 98250 22001', age: '34', ...more });
const post = (path: string, body: unknown, from?: string) => w.call('POST', `/auth/signup${path}`, { body, from });
async function ask(more: object = {}) {
  const body = typed(more);
  const reply = await post('', body);
  return { body, reply, token: box.sent.length ? box.token(box.sent[box.sent.length - 1]) : '' };
}
async function finish(token: string, password: unknown = PASSWORD): Promise<Reply> {
  const reply = await post('/finish', { token, password });
  if (reply.status === 201) w.track(reply.body.data.organization.id);
  return reply;
}
const accounts = (email: string) => w.prisma.user.count({ where: { email } });

describe('the form', () => {
  it('needs all five details, and says what is missing beside each field', async () => {
    const reply = await post('', {});
    expect(reply.status).toBe(400);
    expect(Object.keys(reply.body.details.fields).sort()).toEqual(['age', 'companyName', 'email', 'name', 'phone']);
    expect(box.sent).toEqual([]);
  });

  it('refuses one wrong detail among good ones, and a colour that is none', async () => {
    const reply = await post('', typed({ age: 17, color: 'red;background:url(x)' }));
    expect(reply.status).toBe(400);
    expect(Object.keys(reply.body.details.fields).sort()).toEqual(['age', 'color']);
  });

  it('creates nothing yet, and sends a letter without anything the visitor typed', async () => {
    const { body, reply } = await ask({ companyName: 'Claim Your Prize', name: 'Click Here Now' });
    expect([reply.status, reply.body]).toEqual([202, { email: body.email, emailSent: true }]);
    expect(await accounts(body.email)).toBe(0);
    expect(await w.prisma.tenant.count({ where: { name: 'Claim Your Prize' } })).toBe(0);
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0].to).toBe(body.email);
    expect(box.sent[0].subject + box.sent[0].html + box.sent[0].text).not.toMatch(/prize|click here/i);
  });

  it('says when the letter could not be sent', async () => {
    box.state = 'refuses';
    expect((await ask()).reply.body.emailSent).toBe(false);
  });

  it('answers the same for an address that already has an account; only its owner learns more', async () => {
    const firm = await w.firm('Known Firm');
    const email = `Rohan.${newEmail()}`; // stored with a capital, as older accounts are
    await w.staff(firm, [], { email });
    const { reply } = await ask({ email: email.toLowerCase() });
    expect([reply.status, reply.body]).toEqual([202, { email: email.toLowerCase(), emailSent: true }]);
    expect(box.sent.map((m) => m.subject)).toEqual(['You already have an account']);
    expect(await w.prisma.signupRequest.count({ where: { email: email.toLowerCase() } })).toBe(0);
  });
});

describe('how often', () => {
  it('three letters an hour to one person, known or not, then a time', async () => {
    const known = newEmail();
    await w.staff(await w.firm('Often Firm'), [], { email: known });
    const replies: unknown[] = [];
    for (const email of [newEmail(), known]) {
      for (let i = 0; i < 3; i++) expect((await post('', typed({ email }))).status).toBe(202);
      const { status, body } = await post('', typed({ email }));
      const wait = +new Date(body.details.until) - Date.now();
      expect(wait).toBeGreaterThan(55 * 60_000);
      expect(wait).toBeLessThanOrEqual(60 * 60_000);
      replies.push([status, body.code]);
    }
    expect(replies).toEqual([[429, 'TOO_MANY_ATTEMPTS'], [429, 'TOO_MANY_ATTEMPTS']]);
    expect(box.sent).toHaveLength(6);
  });

  it('five sign-ups an hour from one address; a neighbour is not affected', async () => {
    const from = someAddress();
    for (let i = 0; i < 5; i++) expect((await post('', typed(), from)).status).toBe(202);
    expect((await post('', typed(), from)).status).toBe(429);
    expect((await post('', typed())).status).toBe(202);
  });
});

describe('the link', () => {
  it('shows whose firm it opens and changes nothing, however often a mail scanner opens it', async () => {
    const { body, token } = await ask({ color: '#7a1f3d' });
    for (let i = 0; i < 3; i++) {
      const reply = await post('/link', { token });
      expect([reply.status, reply.body]).toEqual([200, { companyName: 'Vfourub Solutions', name: 'Meera Nair', email: body.email, color: '#7A1F3D' }]);
    }
    expect(await accounts(body.email)).toBe(0);
  });

  it('is refused when it is made up, too old, or not text', async () => {
    const { body, token } = await ask();
    await w.prisma.signupRequest.updateMany({ where: { email: body.email }, data: { expiresAt: new Date(Date.now() - 1000) } });
    for (const bad of [token, 'f'.repeat(64), { contains: '' }, undefined]) {
      const [open, close] = [await post('/link', { token: bad }), await finish(bad as string)];
      expect([open.status, open.body.code, close.status, close.body.code]).toEqual([410, 'LINK_EXPIRED', 410, 'LINK_EXPIRED']);
    }
    expect(await accounts(body.email)).toBe(0);
  });
});

describe('choosing a password', () => {
  it('refuses a weak one and keeps the link working', async () => {
    const { body, token } = await ask();
    for (const weak of ['short', 'alllowercase-9', `Aa1-${body.email}`, 12345678901234, null]) {
      const reply = await finish(token, weak);
      expect([reply.status, Object.keys(reply.body.details.fields)]).toEqual([400, ['password']]);
    }
    expect((await finish(token)).status).toBe(201);
  });

  it('opens the firm with everything that was typed, and signs its owner in', async () => {
    const { body, token } = await ask({ color: '#7a1f3d', tenantId: crypto.randomUUID(), role: 'Super Admin', status: 'SUSPENDED', isSystem: true });
    const reply = await finish(token);
    expect(reply.status).toBe(201);
    const { data } = reply.body;
    expect(data.organization.name).toBe('Vfourub Solutions');
    expect(data.firm).toMatchObject({ name: 'Vfourub Solutions', color: '#7A1F3D', casePrefix: 'VS', held: false, contact: { email: body.email, phone: '+919825022001' }, portal: { open: true, showExpected: true } });
    expect(data.firm.portalUrl).toMatch(/^\/p\/vfourub-solutions/);

    const owner = await w.prisma.user.findFirstOrThrow({ where: { email: body.email }, include: { userRoles: { include: { role: true } } } });
    expect(owner).toMatchObject({ status: 'ACTIVE', firstName: 'Meera', lastName: 'Nair', phone: '+919825022001', age: 34, tenantId: data.organization.id });
    expect(owner.emailVerified).not.toBeNull();
    expect(owner.userRoles.map((r) => r.role.name)).toEqual(['Organization Admin']);
    expect((await w.prisma.tenant.findUniqueOrThrow({ where: { id: owner.tenantId } })).status).toBe('ACTIVE');

    const me = await w.call('GET', '/users/me', { as: { token: data.accessToken } });
    expect([me.status, me.body.data.firm.name]).toEqual([200, 'Vfourub Solutions']);
    expect((await w.prisma.signupRequest.findMany({ where: { email: body.email } })).map((r) => r.data)).toEqual([{}]); // what was typed is not kept twice
    expect((await w.prisma.auditLog.findMany({ where: { tenantId: owner.tenantId, eventType: 'FIRM_OPENED' } }))).toHaveLength(1);
  });

  it('opens one firm when the button is pressed twice at once, and says so the second time', async () => {
    const { body, token } = await ask();
    const replies = await Promise.all([finish(token), finish(token), finish(token)]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(replies.find((r) => r.status === 409)!.body.code).toBe('LINK_USED');
    expect(await accounts(body.email)).toBe(1);
    expect([(await post('/link', { token })).body.code, (await finish(token)).body.code]).toEqual(['LINK_USED', 'LINK_USED']);
  });

  it('does not open a second firm when the address got an account in the meantime', async () => {
    const { body, token } = await ask();
    await w.staff(await w.firm('Faster Firm'), [], { email: body.email.toUpperCase() });
    const reply = await finish(token);
    expect([reply.status, reply.body.code]).toEqual([409, 'USER_EXISTS']);
    expect(await accounts(body.email)).toBe(0);
  });

  it('gives two firms of one name two addresses', async () => {
    const [a, b] = [await finish((await ask({ companyName: 'Twin Advisers' })).token), await finish((await ask({ companyName: 'Twin Advisers' })).token)];
    const [one, two] = [a.body.data.firm.portalUrl, b.body.data.firm.portalUrl];
    expect(one).toMatch(/^\/p\/twin/);
    expect(two).toMatch(/^\/p\/twin/);
    expect(one).not.toBe(two);
  });

  it('lets a firm with a bank’s name in, but without a portal until someone has looked, and tells HPX Eigen', async () => {
    process.env.NAME_REVIEW_EMAIL = 'desk@hpx.test';
    const reply = await finish((await ask({ companyName: 'State Bаnk of India' })).token); // the second "a" is Cyrillic
    expect(reply.status).toBe(201);
    expect(reply.body.data.firm).toMatchObject({ held: true, portalUrl: null });
    expect(await w.prisma.portalAddress.count({ where: { tenantId: reply.body.data.organization.id } })).toBe(0);
    await box.arrived(2);
    expect(box.sent.at(-1)).toMatchObject({ to: 'desk@hpx.test', text: expect.stringContaining('This firm is new') });
    delete process.env.NAME_REVIEW_EMAIL;
  });
});
