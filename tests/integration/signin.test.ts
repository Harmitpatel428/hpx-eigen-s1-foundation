/** Signing in, guessing, forgotten passwords, missing details and invited staff. Real app, real Postgres. */
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { PASSWORD, Person, openCaptcha, openMailbox, openWorld, someAddress, World } from '../helpers/world';

jest.setTimeout(45_000);
let w: World;
let box: ReturnType<typeof openMailbox>;
let captcha: ReturnType<typeof openCaptcha>;
let firm: { id: string };
beforeAll(async () => { w = await openWorld(); box = openMailbox(); captcha = openCaptcha(); firm = await w.firm('V4UB Sign-in'); });
beforeEach(() => { box.sent = []; box.state = 'ok'; captcha.turn('none'); });
afterAll(async () => { captcha.close(); box.close(); await w.close(); });

const auth = (path: string, body: unknown, from?: string) => w.call('POST', `/auth/${path}`, { body, from });
const signIn = (email: unknown, password: unknown = PASSWORD, from?: string, more: object = {}) => auth('login', { email, password, ...more }, from);
const wrong = (email: string, from?: string, more?: object) => signIn(email, 'Wrong-Horse-9-Battery', from, more);
const someone = (data: object = {}) => w.staff(firm, [], data as Record<string, unknown>);
const good = () => `good-${crypto.randomUUID()}`;

describe('signing in', () => {
  it('works as often as someone needs, in any spelling of their address', async () => {
    const { email } = await someone({ email: `Rohan.${crypto.randomUUID()}@Firm.test` });
    const from = someAddress();
    for (let i = 0; i < 8; i++) expect((await signIn(i % 2 ? email.toLowerCase() : ` ${email.toUpperCase()} `, PASSWORD, from)).status).toBe(200);
  });

  it('opens the firm that was joined last when one address has an account in two firms', async () => {
    const email = `${crypto.randomUUID()}@firm.test`;
    const [newer, older] = [await someone({ email }), await w.staff(await w.firm('An Older Firm'), [], { email })];
    await w.prisma.user.update({ where: { id: older.id }, data: { createdAt: new Date('2026-01-01') } });
    const { body } = await signIn(email);
    expect((await w.prisma.session.findUniqueOrThrow({ where: { id: body.data.sessionId } })).userId).toBe(newer.id);
  });

  it('remembers from where, for the list of signed-in devices', async () => {
    const { email } = await someone();
    const { body } = await w.call('POST', '/auth/login', { body: { email, password: PASSWORD }, from: '203.0.113.9', headers: { 'user-agent': 'Test Phone' } });
    expect(await w.prisma.session.findUniqueOrThrow({ where: { id: body.data.sessionId } })).toMatchObject({ ipAddress: '203.0.113.9', userAgent: 'Test Phone' });
  });

  it('answers an unknown address like a wrong password, in words and in time', async () => {
    const { email, id } = await someone();
    await w.prisma.user.update({ where: { id }, data: { password: await bcrypt.hash(PASSWORD, 12) } });
    const time = async (address: string) => { const t = Date.now(); const { status, body } = await wrong(address); return { ms: Date.now() - t, status, body: { ...body, correlationId: null } }; };
    const [known, unknown] = [[] as number[], [] as number[]];
    for (let i = 0; i < 3; i++) {
      const [a, b] = [await time(email), await time(`${crypto.randomUUID()}@firm.test`)];
      expect(b).toMatchObject({ status: 401, body: a.body });
      known.push(a.ms); unknown.push(b.ms);
    }
    expect(Math.min(...unknown)).toBeGreaterThan(Math.min(...known) / 2);
  });

  it('takes text only: an object is not a search', async () => {
    const { email } = await someone();
    for (const [e, p] of [[{ contains: '@' }, PASSWORD], [{ not: '' }, PASSWORD], [[email], PASSWORD], [email, { length: 20 }], [email, ['x']], ['', ''], [`${'a'.repeat(400)}@x.test`, PASSWORD]]) {
      expect((await signIn(e, p)).status).toBe(400);
    }
    expect((await auth('forgot-password', { email: { contains: '@' } })).status).toBe(400);
    expect((await auth('resend-verification', { email: { contains: '@' } })).status).toBe(400);
  });

  it('is closed for a firm that HPX Eigen suspended, also for sessions that are already open', async () => {
    const closing = await w.firm('Closing Firm');
    const clerk = await w.staff(closing, []);
    expect((await w.call('GET', '/users/me', { as: clerk })).status).toBe(200);
    await w.prisma.tenant.update({ where: { id: closing.id }, data: { status: 'SUSPENDED' } });
    expect((await w.call('GET', '/users/me', { as: clerk })).body.code).toBe('FIRM_CLOSED');
    expect((await signIn(clerk.email)).body.code).toBe('FIRM_CLOSED');
    expect((await wrong(clerk.email)).body.code).toBe('INVALID_CREDENTIALS'); // a stranger learns nothing
    await w.prisma.tenant.update({ where: { id: closing.id }, data: { status: 'PROVISIONING' } }); // three real firms work in this state
    expect((await signIn(clerk.email)).status).toBe(200);
  });

  it('ends for a person whose account was deleted, also in a session that is already open', async () => {
    const clerk = await someone();
    await w.prisma.user.update({ where: { id: clerk.id }, data: { deletedAt: new Date() } });
    expect((await w.call('GET', '/users/me', { as: clerk })).status).toBe(401);
    expect((await w.call('GET', '/sessions', { as: clerk })).status).toBe(401);
  });
});

describe('guessing', () => {
  it('stops after five wrong tries from one address, with a time, and never locks the owner out elsewhere', async () => {
    const { email } = await someone();
    const from = someAddress();
    for (let i = 0; i < 5; i++) expect((await wrong(email, from)).status).toBe(401);
    const stopped = await signIn(email, PASSWORD, from); // even the right password
    expect([stopped.status, stopped.body.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    const wait = +new Date(stopped.body.details.until) - Date.now();
    expect(wait).toBeGreaterThan(13 * 60_000);
    expect(wait).toBeLessThanOrEqual(15 * 60_000);
    expect(Number(stopped.headers.get('retry-after'))).toBeGreaterThan(13 * 60);
    expect((await signIn(email)).status).toBe(200);
  });

  it('counts tries that arrive all at once', async () => {
    const { email } = await someone();
    const from = someAddress();
    const all = await Promise.all(Array.from({ length: 12 }, () => wrong(email, from)));
    expect(all.filter((r) => r.status === 401)).toHaveLength(5);
  });

  it('gives each new address one try while an account is under attack from many', async () => {
    const { email } = await someone();
    for (let i = 0; i < 20; i++) await wrong(email);
    const from = someAddress();
    expect([(await wrong(email, from)).status, (await wrong(email, from)).status]).toEqual([401, 429]);
    expect((await signIn(email)).status).toBe(200);
  });

  it('stops one address that tries one password on many accounts', async () => {
    const from = someAddress();
    for (let i = 0; i < 10; i++) {
      const { email } = await someone();
      for (let j = 0; j < 5; j++) expect((await wrong(email, from)).status).toBe(401);
    }
    expect((await wrong((await someone()).email, from)).status).toBe(429);
  });
});

describe('the CAPTCHA', () => {
  it('is asked for after a third of the tries, refused when false, and each passed one buys one try', async () => {
    captcha.turn('ok');
    const { email } = await someone();
    const from = someAddress();
    expect((await signIn(email, PASSWORD, from, { captcha: 'made-up' })).body.code).toBe('CAPTCHA_REQUIRED');
    for (let i = 0; i < 2; i++) expect((await wrong(email, from)).status).toBe(401);
    const asked = await signIn(email, PASSWORD, from);
    expect([asked.status, asked.body.code]).toEqual([403, 'CAPTCHA_REQUIRED']);
    for (let i = 0; i < 6; i++) expect((await wrong(email, from, { captcha: good() })).status).toBe(401); // past five: still not locked
    const once = good();
    expect((await wrong(email, from, { captcha: once })).status).toBe(401);
    expect((await signIn(email, PASSWORD, from, { captcha: once })).body.code).toBe('CAPTCHA_REQUIRED');
    expect((await signIn(email, PASSWORD, from, { captcha: good() })).status).toBe(200);
  });

  it('protects an account under attack from the first try of a new address', async () => {
    captcha.turn('ok');
    const { email } = await someone();
    for (let i = 0; i < 20; i++) await wrong(email, undefined, { captcha: good() });
    expect((await signIn(email)).body.code).toBe('CAPTCHA_REQUIRED');
    expect((await signIn(email, PASSWORD, undefined, { captcha: good() })).status).toBe(200);
  });

  it('tightens the limits when the service is down, and locks nobody out', async () => {
    captcha.turn('down');
    const { email } = await someone();
    const from = someAddress();
    for (let i = 0; i < 2; i++) expect((await wrong(email, from, { captcha: good() })).status).toBe(401);
    expect((await wrong(email, from, { captcha: good() })).status).toBe(429);
    expect((await signIn(email, PASSWORD, undefined, { captcha: good() })).status).toBe(200);
  });

  it('guards the sign-up form too', async () => {
    captcha.turn('ok');
    const typed = { companyName: 'Captcha Firm', name: 'Meera Nair', email: `${crypto.randomUUID()}@signup.test`, phone: '+919825022001', age: 34 };
    expect((await auth('signup', { ...typed, captcha: 'made-up' })).body.code).toBe('CAPTCHA_REQUIRED');
    expect(box.sent).toEqual([]);
  });
});

describe('details that an older account lacks', () => {
  const bare = () => someone({ firstName: null, lastName: null, phone: null, age: null });
  const details = { name: 'Rohan Shah', phone: '+91 98250 22002', age: 29 };
  const asks = { asks: true };

  it('are asked for before the session starts, once, and only what is missing', async () => {
    const { email, id } = await someone({ phone: null, age: null });
    const first = await signIn(email, PASSWORD, undefined, asks);
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ missing: ['phone', 'age'], token: expect.any(String), firm: expect.objectContaining({ name: 'V4UB Sign-in' }) });
    const done = await auth('complete-details', { token: first.body.data.token, ...details });
    expect(done.status).toBe(200);
    expect((await w.call('GET', '/users/me', { as: { token: done.body.data.accessToken } })).status).toBe(200);
    expect(await w.prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ firstName: 'Asha', lastName: 'Rao', phone: '+919825022002', age: 29 }); // the name was there: not touched
    expect((await signIn(email, PASSWORD, undefined, asks)).body.data.accessToken).toEqual(expect.any(String));
  });

  it('are refused when wrong, with a word beside each field, and nothing is saved', async () => {
    const { email, id } = await bare();
    const { token } = (await signIn(email, PASSWORD, undefined, asks)).body.data;
    const reply = await auth('complete-details', { token, name: 'Rohan Shah', phone: '123', age: 12 });
    expect([reply.status, Object.keys(reply.body.details.fields).sort()]).toEqual([400, ['age', 'phone']]);
    expect(await w.prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ firstName: null, phone: null, age: null });
  });

  it('need the token from the sign-in, which opens nothing else', async () => {
    const { email, token: session } = await bare();
    const { token } = (await signIn(email, PASSWORD, undefined, asks)).body.data;
    expect((await w.call('GET', '/users/me', { as: { token } })).status).toBe(401);
    for (const bad of [session, `${token}x`, undefined, { a: 1 }]) expect((await auth('complete-details', { token: bad, ...details })).status).toBe(401);
    expect((await auth('complete-details', { token, ...details })).status).toBe(200);
    expect((await auth('complete-details', { token, ...details })).status).toBe(401); // used up
  });

  it('do not stop the present website, which cannot ask yet', async () => {
    const { email } = await bare();
    expect((await signIn(email)).body.data.accessToken).toEqual(expect.any(String));
  });
});

describe('a forgotten password', () => {
  const NEW = 'Another-Horse-7-Battery';

  it('gets the same answer for every address, and at most three letters an hour', async () => {
    const { email } = await someone({ email: `Case.${crypto.randomUUID()}@Firm.test` });
    const answers = [];
    for (const address of [email, email, email, email, email.toLowerCase(), 'nobody@firm.test']) answers.push(await auth('forgot-password', { email: address }));
    expect(new Set(answers.map((a) => `${a.status} ${a.text}`)).size).toBe(1);
    await box.arrived(3);
    await new Promise((r) => setTimeout(r, 300));
    expect(box.sent.map((m) => m.to)).toEqual([email, email, email]);
  });

  it('is replaced once per link, even when the link is used twice at once, and ends every session', async () => {
    const person = await someone();
    await auth('forgot-password', { email: person.email });
    const token = box.token((await box.arrived())[0]);
    for (const weak of ['short', 'nouppercase-1234', { length: 99 }, undefined]) expect((await auth('reset-password', { token, newPassword: weak })).status).toBe(400);
    const both = await Promise.all([auth('reset-password', { token, newPassword: NEW }), auth('reset-password', { token, newPassword: `${NEW}2` })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect((await w.call('GET', '/users/me', { as: person })).status).toBe(401);
    expect((await signIn(person.email)).status).toBe(401);
    expect((await signIn(person.email, both[0].status === 200 ? NEW : `${NEW}2`)).status).toBe(200);
    for (const bad of [token, 'f'.repeat(64), { contains: '' }, undefined]) expect((await auth('reset-password', { token: bad, newPassword: NEW })).status).toBe(400);
  });
});

describe('an address that was never confirmed', () => {
  it('gets a new letter; an unknown or a confirmed address gets the same answer and no letter', async () => {
    const waiting = await someone({ emailVerified: null, status: 'NEW' });
    const [a, b, c] = [await auth('resend-verification', { email: waiting.email }), await auth('resend-verification', { email: 'nobody@firm.test' }), await auth('resend-verification', { email: (await someone()).email })];
    expect(new Set([a, b, c].map((r) => `${r.status} ${r.text}`)).size).toBe(1);
    const letters = await box.arrived();
    expect(letters.map((m) => m.to)).toEqual([waiting.email]);
    expect((await auth('verify-email', { token: box.token(letters[0]) })).status).toBe(200);
    expect((await w.prisma.user.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe('ACTIVE'); // or the session could not be renewed after 7 days
    expect((await signIn(waiting.email)).status).toBe(200);
  });
});

describe('invited staff', () => {
  let owner: Person;
  beforeAll(async () => { owner = await w.staff(firm, 'admin'); });
  async function invited() {
    const role = await w.prisma.role.create({ data: { tenantId: firm.id, name: `Clerk ${crypto.randomUUID()}` } });
    const email = `${crypto.randomUUID()}@firm.test`;
    await w.call('POST', '/users/invite', { as: owner, body: { email, roleId: role.id } });
    return { email, token: box.token(box.sent[box.sent.length - 1]) };
  }

  it('see which firm asks, give their details and a strong password, and cannot name the firm', async () => {
    const { email, token } = await invited();
    expect((await w.call('GET', `/auth/invite/${token}`)).body.firm).toMatchObject({ name: 'V4UB Sign-in' });
    const wrongOnes = await auth('accept-invite', { token, password: 'short', name: '<b>', phone: '1', age: 200 });
    expect([wrongOnes.status, Object.keys(wrongOnes.body.details.fields).sort()]).toEqual([400, ['age', 'name', 'password', 'phone']]);
    const reply = await auth('accept-invite', { token, password: PASSWORD, name: 'Ravi Patel', phone: '+91 98250 22009', age: 41, companyName: 'My Own Name', tenantId: crypto.randomUUID() });
    expect(reply.status).toBe(200);
    expect(reply.body.data.organization).toEqual({ id: firm.id, name: 'V4UB Sign-in' });
    expect(await w.prisma.user.findFirstOrThrow({ where: { email } })).toMatchObject({ tenantId: firm.id, firstName: 'Ravi', lastName: 'Patel', phone: '+919825022009', age: 41, status: 'ACTIVE' });
    expect((await w.prisma.tenant.findUniqueOrThrow({ where: { id: firm.id } })).name).toBe('V4UB Sign-in');
  });

  it('can still join from the present website, and are asked at the next sign-in', async () => {
    const { email, token } = await invited();
    expect((await auth('accept-invite', { token, password: PASSWORD })).status).toBe(200);
    expect((await signIn(email, PASSWORD, undefined, { asks: true })).body.data.missing).toEqual(['name', 'phone', 'age']);
  });
});
