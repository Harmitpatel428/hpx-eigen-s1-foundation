/** The code for a new device, and how long someone stays signed in. Real app, real Postgres. */
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Letter, PASSWORD, openMailbox, openWorld, someAddress, World } from '../helpers/world';

jest.setTimeout(45_000);
let w: World;
let box: ReturnType<typeof openMailbox>;
let firm: { id: string };
const before = process.env.SIGN_IN_CODES;
beforeAll(async () => { w = await openWorld(); box = openMailbox(); firm = await w.firm('V4UB Codes', { brandColor: '#7F1D3A' }); });
beforeEach(() => { delete process.env.SIGN_IN_CODES; box.sent = []; box.state = 'ok'; });
afterEach(() => { jest.restoreAllMocks(); });
afterAll(async () => { process.env.SIGN_IN_CODES = before; box.close(); await w.close(); });

const HOUR = 3_600_000;
const auth = (path: string, body: unknown, from?: string) => w.call('POST', `/auth/${path}`, { body, from });
const signIn = (email: string, more: object = {}, password = PASSWORD) => auth('login', { email, password, asks: true, ...more });
const someone = (data: object = {}) => w.staff(firm, [], data as Record<string, unknown>);
const codeIn = (letter: Letter) => letter.text.match(/^\d{3} \d{3}$/m)![0];
const other = (code: string) => (code.startsWith('1') ? '222 222' : '111 111');
const newPassword = async (id: string) => { await w.prisma.user.update({ where: { id }, data: { password: await bcrypt.hash(PASSWORD, 4) } }); };
const sessionsOf = (userId: string) => w.prisma.session.count({ where: { userId } });
/** The right password on a new device: the token for the second step, and the code from the letter. */
async function half(email: string, more: object = {}) {
  const { status, body } = await signIn(email, more);
  expect([status, body.data?.codeSent]).toEqual([200, true]);
  return { token: body.data.token as string, code: codeIn(box.sent.at(-1)!) };
}
async function deviceOf(email: string): Promise<string> {
  const { body } = await auth('login/code', await half(email));
  return body.data.device;
}

describe('a new device', () => {
  it('gets nothing but a letter with six digits', async () => {
    const person = await someone();
    const had = await sessionsOf(person.id);
    const { status, body } = await signIn(person.email);
    expect(status).toBe(200);
    expect(body.data).toEqual({ codeSent: true, token: expect.any(String) });
    expect(await sessionsOf(person.id)).toBe(had);
    expect(box.sent).toHaveLength(1);
    const [letter] = box.sent;
    expect(letter).toMatchObject({ to: person.email, subject: 'Your sign-in code' });
    expect(letter.from).toMatch(/^"V4UB Codes" </);
    for (const part of [letter.text, letter.html]) {
      expect(part).toContain(codeIn(letter));
      expect(part).toContain('The code works once, for 10 minutes.');
      expect(part).toContain('V4UB Codes uses HPX Eigen.');
      expect(part).not.toMatch(/https?:\/\/|undefined/);
    }
    expect((await w.call('GET', '/users/me', { as: { token: body.data.token } })).status).toBe(401);
    expect(await w.prisma.auditLog.count({ where: { entityId: person.id, eventType: 'SIGN_IN_CODE_SENT' } })).toBe(1);
  });

  it('is let in by the code, with or without the gap, and never asked again', async () => {
    const { email } = await someone();
    const { token, code } = await half(email);
    const { status, body } = await auth('login/code', { token, code: code.replace(' ', '') });
    expect(status).toBe(200);
    expect((await w.call('GET', '/users/me', { as: { token: body.data.accessToken } })).status).toBe(200);
    box.sent = [];
    const again = await signIn(email, { devices: ['old', body.data.device] });
    expect(again.body.data.accessToken).toEqual(expect.any(String));
    expect(again.body.data.device).toEqual(expect.any(String)); // renewed, so that a device in use never runs out
    expect(box.sent).toEqual([]);
  });

  it('is asked again after a new password, and is nobody else’s', async () => {
    const [one, two] = [await someone(), await someone()];
    const device = await deviceOf(one.email);
    expect((await signIn(two.email, { devices: [device] })).body.data.codeSent).toBe(true);
    expect((await signIn(one.email, { devices: [device] })).body.data.codeSent).toBeUndefined();
    await newPassword(one.id); // even the same words, set anew
    expect((await signIn(one.email, { devices: [device] })).body.data.codeSent).toBe(true);
  });

  it('is not asked after a letter that already proved the mailbox: a new password, an invitation, a changed password', async () => {
    const NEW = 'Another-Horse-7-Battery';
    const person = await someone();
    await auth('forgot-password', { email: person.email });
    const reset = await auth('reset-password', { token: box.token((await box.arrived())[0]), newPassword: NEW });
    expect(reset.body.user).toEqual({ id: person.id });
    const signedIn = await signIn(person.email, { devices: [reset.body.device] }, NEW);
    expect(signedIn.body.data.accessToken).toEqual(expect.any(String));

    const changed = await w.call('POST', '/auth/change-password', { as: { token: signedIn.body.data.accessToken }, body: { currentPassword: NEW, newPassword: PASSWORD } });
    expect(changed.body.user).toEqual({ id: person.id });
    expect((await signIn(person.email, { devices: [changed.body.device] })).body.data.accessToken).toEqual(expect.any(String));

    const owner = await w.staff(firm, 'admin');
    const role = await w.prisma.role.create({ data: { tenantId: firm.id, name: `Clerk ${crypto.randomUUID()}` } });
    const email = `${crypto.randomUUID()}@firm.test`;
    await w.call('POST', '/users/invite', { as: owner, body: { email, roleId: role.id } });
    const joined = await auth('accept-invite', { token: box.token(box.sent.at(-1)!), password: PASSWORD, name: 'Ravi Patel', phone: '+91 98250 22009', age: 41 });
    expect((await signIn(email, { devices: [joined.body.data.device] })).body.data.accessToken).toEqual(expect.any(String));
  });

  it('asks for missing details only after the code', async () => {
    const { email } = await someone({ phone: null, age: null });
    const { token, code } = await half(email);
    const { body } = await auth('login/code', { token, code, asks: true });
    expect(body.data).toEqual({ missing: ['phone', 'age'], token: expect.any(String), firm: expect.objectContaining({ name: 'V4UB Codes' }) });
    const done = await auth('complete-details', { token: body.data.token, phone: '+91 98250 22002', age: 29 });
    expect((await signIn(email, { devices: [done.body.data.device] })).body.data.accessToken).toEqual(expect.any(String));
  });
});

describe('the code', () => {
  it('takes five tries, says how many are left, and is worthless after them', async () => {
    const { email } = await someone();
    const { token, code } = await half(email);
    for (const left of ['4 tries', '3 tries', '2 tries', '1 try']) {
      const { status, body } = await auth('login/code', { token, code: other(code) });
      expect([status, body.code, body.details.fields.code]).toEqual([401, 'WRONG_CODE', `That code is not right. You have ${left} left.`]);
    }
    expect((await auth('login/code', { token, code: other(code) })).body.code).toBe('CODE_GONE');
    const late = await auth('login/code', { token, code });
    expect([late.status, late.body.code]).toEqual([401, 'CODE_GONE']);
  });

  it('counts tries that arrive all at once', async () => {
    const { email } = await someone();
    const { token, code } = await half(email);
    const all = await Promise.all(Array.from({ length: 15 }, () => auth('login/code', { token, code: other(code) })));
    expect(all.filter((r) => r.body.code === 'WRONG_CODE')).toHaveLength(4);
    expect((await auth('login/code', { token, code })).body.code).toBe('CODE_GONE');
  });

  it('opens one session, also when the button is pressed twice at once', async () => {
    const person = await someone();
    const had = await sessionsOf(person.id);
    const { token, code } = await half(person.email);
    const both = await Promise.all([auth('login/code', { token, code }), auth('login/code', { token, code })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await sessionsOf(person.id)).toBe(had + 1);
  });

  it('is new in every letter, and belongs to its own letter only', async () => {
    const { email } = await someone();
    const [first, second] = [await half(email), await half(email)];
    expect(first.token).not.toBe(second.token);
    if (first.code !== second.code) expect((await auth('login/code', { token: second.token, code: first.code })).body.code).toBe('WRONG_CODE');
    expect((await auth('login/code', second)).status).toBe(200);
  });

  it('is over after ten minutes, and after a change of password', async () => {
    const person = await someone();
    const [slow, stale] = [await half(person.email), await half(person.email)];
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 9.5 * 60_000);
    expect((await auth('login/code', { token: slow.token, code: other(slow.code) })).body.code).toBe('WRONG_CODE');
    jest.spyOn(Date, 'now').mockImplementation(() => now + 10.5 * 60_000);
    expect((await auth('login/code', slow)).body.code).toBe('CODE_GONE');
    jest.restoreAllMocks();
    await newPassword(person.id);
    expect((await auth('login/code', stale)).body.code).toBe('CODE_GONE');
  });

  it('cannot be guessed for hours: twenty wrong ones in twelve hours, then a time, until the password changes', async () => {
    const person = await someone();
    for (let letter = 0; letter < 4; letter++) {
      const { token, code } = await half(person.email);
      for (let i = 0; i < 5; i++) await auth('login/code', { token, code: other(code) });
    }
    const right = await half(person.email);
    const { status, body } = await auth('login/code', right);
    expect([status, body.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    expect(+new Date(body.details.until) - Date.now()).toBeGreaterThan(11 * HOUR);
    await newPassword(person.id);
    expect((await auth('login/code', await half(person.email))).status).toBe(200);
  });

  it('is sent ten times an hour at most', async () => {
    const { email } = await someone();
    for (let i = 0; i < 10; i++) await half(email);
    const { status, body } = await signIn(email);
    expect([status, body.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    expect(+new Date(body.details.until) - Date.now()).toBeLessThanOrEqual(HOUR);
    expect(box.sent).toHaveLength(10);
  });

  it('is told to be missing when the letter could not be sent, and lets nobody in', async () => {
    const person = await someone();
    box.state = 'refuses';
    const { status, body } = await signIn(person.email);
    expect([status, body.code, body.message]).toEqual([503, 'LETTER_NOT_SENT', 'We could not send the email with your code. Try again in a minute.']);
    expect(body.data).toBeUndefined();
  });
});

describe('who gets no letter', () => {
  it('someone with a wrong password, a suspended person, a closed firm', async () => {
    const person = await someone();
    expect((await signIn(person.email, {}, 'Wrong-Horse-9-Battery')).body.code).toBe('INVALID_CREDENTIALS');
    await w.prisma.user.update({ where: { id: person.id }, data: { status: 'SUSPENDED' } });
    expect((await signIn(person.email)).body.code).toBe('ACCOUNT_DISABLED');
    const closed = await w.firm('Closed Codes', { status: 'SUSPENDED' });
    expect((await signIn((await w.staff(closed, [])).email)).body.code).toBe('FIRM_CLOSED');
    expect(box.sent).toEqual([]);
  });

  it('and the second step is closed too for whoever was shut out in between', async () => {
    const [suspended, deleted] = [await someone(), await someone()];
    const closing = await w.firm('Closing Codes');
    const clerk = await w.staff(closing, []);
    const [a, b, c] = [await half(suspended.email), await half(deleted.email), await half(clerk.email)];
    await w.prisma.user.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });
    await w.prisma.user.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    await w.prisma.tenant.update({ where: { id: closing.id }, data: { status: 'SUSPENDED' } });
    expect((await auth('login/code', a)).body.code).toBe('ACCOUNT_DISABLED');
    expect((await auth('login/code', b)).body.code).toBe('CODE_GONE');
    expect((await auth('login/code', c)).body.code).toBe('FIRM_CLOSED');
  });

  it('a website from before this release: it is told what to do, and cannot leave the code out', async () => {
    const { email } = await someone();
    const { status, body } = await auth('login', { email, password: PASSWORD });
    expect([status, body.code, body.message]).toEqual([403, 'CODE_NEEDED', 'Reload this page, then sign in again. We send a code to your email on every new device.']);
    expect(box.sent).toEqual([]);
  });

  it('anyone while codes are switched off, and nobody’s device becomes known in that time', async () => {
    process.env.SIGN_IN_CODES = 'off';
    const { email } = await someone();
    const { body } = await auth('login', { email, password: PASSWORD });
    expect(body.data.accessToken).toEqual(expect.any(String));
    expect(body.data.device).toBeUndefined();
    delete process.env.SIGN_IN_CODES;
    expect((await signIn(email)).body.data.codeSent).toBe(true);
  });
});

describe('odd input', () => {
  it('is not a known device', async () => {
    const person = await someone();
    const secret = process.env.JWT_SECRET!;
    const claims = { subject: person.id, audience: 'device' };
    const { token } = await half(person.email);
    const forged = [
      jwt.sign({}, secret, claims), jwt.sign({}, 'x', claims), jwt.sign({}, '', { ...claims, algorithm: 'none' }), token, person.token,
    ];
    for (const devices of [forged, 'x', { length: 1 }, [{ a: 1 }], [null], [['x']], 5, Array(5000).fill('x')]) {
      expect((await signIn(person.email, { devices })).body.data.codeSent).toBe(true);
    }
    for (const one of forged) {
      const { body } = await auth('login', { email: person.email, password: PASSWORD, devices: [one] });
      expect(body.code).toBe('CODE_NEEDED');
    }
  });

  it('is not a code either, and costs no try', async () => {
    const { email } = await someone();
    const { token, code } = await half(email);
    for (const typed of [undefined, '', '12345', '1234567', 'abcdef', '１２３４５６', 123456, ['123456'], { length: 6 }]) {
      const { status, body } = await auth('login/code', { token, code: typed });
      expect([status, body.details.fields.code]).toEqual([400, 'Enter the 6 digits from the email.']);
    }
    const nobody = jwt.sign({}, 'x', { subject: crypto.randomUUID(), audience: 'code' });
    const notJson = `${Buffer.from('{"typ":"JWT","alg":"HS256"}').toString('base64url')}.${Buffer.from('no json').toString('base64url')}.x`;
    for (const bad of [undefined, 'x', 'a.b.c', notJson, nobody, `${token}x`, [token], { a: 1 }, jwt.sign({}, 'x', { subject: 'no-uuid', audience: 'code' })]) {
      const { status, body } = await auth('login/code', { token: bad, code });
      expect([status, body.code]).toEqual([401, 'CODE_GONE']);
    }
    expect((await auth('login/code', { token, code })).status).toBe(200);
  });
});

describe('how long someone stays signed in', () => {
  const hoursOf = async (sessionId: string) => (+(await w.prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).expiresAt - Date.now()) / HOUR;

  it('30 days with the box, 12 hours without, also through the code', async () => {
    const { email } = await someone();
    const { body: first } = await auth('login/code', { ...await half(email), keep: true });
    expect(await hoursOf(first.data.sessionId)).toBeCloseTo(720, 1);
    const devices = [first.data.device];
    expect(await hoursOf((await signIn(email, { devices, keep: true })).body.data.sessionId)).toBeCloseTo(720, 1);
    for (const keep of [undefined, false, 'true', 1]) expect(await hoursOf((await signIn(email, { devices, keep })).body.data.sessionId)).toBeCloseTo(12, 1);
  });

  it('ends on time, also for a page that is open', async () => {
    const { email } = await someone();
    const { body: { data } } = await signIn(email, { devices: [await deviceOf(email)] });
    await w.prisma.session.update({ where: { id: data.sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await w.call('GET', '/users/me', { as: { token: data.accessToken } })).body.code).toBe('SESSION_EXPIRED');
  });
});

it('one busy office address does not stop its people from signing in', async () => {
  const office = someAddress();
  for (let i = 0; i < 25; i++) {
    const { email } = await someone();
    const { status } = await auth('login', { email, password: PASSWORD, asks: true }, office);
    expect([i, status]).toEqual([i, 200]);
    const code = codeIn(box.sent.at(-1)!);
    expect(code).toMatch(/^\d{3} \d{3}$/);
  }
});
