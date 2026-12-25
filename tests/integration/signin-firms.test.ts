/** One email address with an account in several firms: which one a sign-in opens. Real app, real Postgres. */
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Letter, PASSWORD, Person, openMailbox, openWorld, World } from '../helpers/world';

jest.setTimeout(60_000);
const OTHER = 'Another-Horse-7-Battery';
let w: World;
let box: ReturnType<typeof openMailbox>;
let north: { id: string };
let south: { id: string };
const before = process.env.SIGN_IN_CODES;
beforeAll(async () => { w = await openWorld(); box = openMailbox(); [north, south] = [await w.firm('North Firm'), await w.firm('South Firm')]; });
beforeEach(() => { delete process.env.SIGN_IN_CODES; box.sent = []; box.state = 'ok'; });
afterEach(() => { jest.restoreAllMocks(); });
afterAll(async () => { process.env.SIGN_IN_CODES = before; box.close(); await w.close(); });

const auth = (path: string, body: unknown) => w.call('POST', `/auth/${path}`, { body });
const signIn = (email: string, more: object = {}, password = PASSWORD) => auth('login', { email, password, asks: true, ...more });
const codeIn = (letter: Letter) => letter.text.match(/^\d{3} \d{3}$/m)![0];
const names = (body: any) => body.data.firms?.map((f: any) => f.name);
const whose = async (accessToken: string) => (await w.call('GET', '/users/me', { as: { token: accessToken } })).status === 200 && (jwt.decode(accessToken) as any).userId;
/** The same address in both firms. `a` and `b` change the account in the north and in the south. */
async function both(a: object = {}, b: object = {}): Promise<[Person, Person, string]> {
  const email = `${crypto.randomUUID()}@firm.test`;
  return [await w.staff(north, [], { email, ...a }), await w.staff(south, [], { email, ...b }), email];
}
/** Password and code on a new device. */
async function throughCode(email: string, more: object = {}, password = PASSWORD) {
  const first = await signIn(email, more, password);
  expect(first.body.data).toEqual({ codeSent: true, token: expect.any(String) });
  return auth('login/code', { token: first.body.data.token, code: codeIn(box.sent.at(-1)!), ...more });
}
const signedInOn = (person: Person, day: string) => w.prisma.session.updateMany({ where: { userId: person.id }, data: { createdAt: new Date(day) } });

describe('one password for two firms', () => {
  it('asks which one, the last used first, and opens the chosen one', async () => {
    const [inNorth, inSouth, email] = await both();
    await signedInOn(inNorth, '2026-12-24T10:00:00Z');
    await signedInOn(inSouth, '2026-07-18T10:00:00Z');
    const { status, body } = await throughCode(email);
    expect(status).toBe(200);
    expect(body.data).toEqual({ firms: [
      { id: inNorth.id, name: 'North Firm', lastSignedIn: '2026-12-24T10:00:00.000Z', token: expect.any(String), device: expect.any(String) },
      { id: inSouth.id, name: 'South Firm', lastSignedIn: '2026-07-18T10:00:00.000Z', token: expect.any(String), device: expect.any(String) },
    ] });
    for (const [i, person] of [inNorth, inSouth].entries()) {
      const opened = await auth('login/firm', { token: body.data.firms[i].token });
      expect([opened.status, await whose(opened.body.data.accessToken)]).toEqual([200, person.id]);
    }
  });

  it('puts a firm where nobody signed in yet last, without a date', async () => {
    const [inNorth, , email] = await both();
    await w.prisma.session.deleteMany({ where: { userId: inNorth.id } });
    const { body } = await throughCode(email);
    expect(body.data.firms.map((f: any) => [f.name, typeof f.lastSignedIn])).toEqual([['South Firm', 'string'], ['North Firm', 'object']]);
  });

  it('names no firm and opens no session before the code', async () => {
    const [inNorth, inSouth, email] = await both();
    const { text, body } = await signIn(email);
    const claims = JSON.stringify(jwt.decode(body.data.token));
    for (const name of ['North', 'South']) expect(text + claims + box.sent[0].text).not.toContain(name);
    // Whatever can be read out of the first answer opens nothing.
    const inside = [body.data.token, ...((jwt.decode(body.data.token) as any).others ?? [])];
    expect(inside.length).toBe(2);
    for (const token of inside) {
      expect((await auth('login/firm', { token })).status).toBe(401);
      expect((await auth('complete-details', { token })).status).toBe(401);
      expect((await signIn(email, { devices: [token] })).body.data.codeSent).toBe(true);
    }
    expect(await w.prisma.session.count({ where: { userId: { in: [inNorth.id, inSouth.id] } } })).toBe(2); // those the helper opened
  });

  it('works with five firms, the most it reads', async () => {
    const email = `${crypto.randomUUID()}@firm.test`;
    for (let i = 1; i <= 5; i++) await w.staff(await w.firm(`Firm ${i}`), [], { email });
    const { body } = await throughCode(email);
    expect(names(body).sort()).toEqual(['Firm 1', 'Firm 2', 'Firm 3', 'Firm 4', 'Firm 5']);
    expect((await signIn(email, { devices: body.data.firms.map((f: any) => f.device) })).body.data.firms).toHaveLength(5);
  });

  it('sends one code, and none on a device that is known for both', async () => {
    const [, , email] = await both();
    const { body } = await throughCode(email);
    expect(box.sent).toHaveLength(1);
    const devices = body.data.firms.map((f: any) => f.device);
    expect(names((await signIn(email, { devices })).body)).toHaveLength(2);
    expect(box.sent).toHaveLength(1);
    expect((await signIn(email, { devices: devices.slice(1) })).body.data.codeSent).toBe(true); // known for one is not known for the other
  });

  it('keeps "30 days", and asks for missing details in the chosen firm only', async () => {
    const [, inSouth, email] = await both({}, { age: null });
    const { body } = await throughCode(email, { keep: true });
    const token = (name: string) => body.data.firms.find((f: any) => f.name === name).token;
    const opened = (await auth('login/firm', { token: token('North Firm') })).body.data;
    const { expiresAt } = await w.prisma.session.findUniqueOrThrow({ where: { id: opened.sessionId } });
    expect((+expiresAt - Date.now()) / 3_600_000).toBeCloseTo(720, 0);
    const lacks = (await auth('login/firm', { token: token('South Firm') })).body.data;
    expect(lacks).toMatchObject({ missing: ['age'], firm: { name: 'South Firm' } });
    expect(await whose((await auth('complete-details', { token: lacks.token, age: 34 })).body.data.accessToken)).toBe(inSouth.id);
  });

  it('ends the choice after ten minutes, a new password, or a firm that closed in between', async () => {
    const [inNorth, inSouth, email] = await both();
    const tokens = Object.fromEntries((await throughCode(email)).body.data.firms.map((f: any) => [f.name, f.token]));
    for (const bad of [undefined, 'x', { a: 1 }, `${tokens['North Firm']}x`, inNorth.token]) expect((await auth('login/firm', { token: bad })).status).toBe(401);
    await w.prisma.user.update({ where: { id: inNorth.id }, data: { password: await bcrypt.hash(PASSWORD, 4) } });
    expect((await auth('login/firm', { token: tokens['North Firm'] })).status).toBe(401);
    await w.prisma.user.update({ where: { id: inSouth.id }, data: { status: 'SUSPENDED' } });
    expect((await auth('login/firm', { token: tokens['South Firm'] })).body.code).toBe('ACCOUNT_DISABLED');
    await w.prisma.user.update({ where: { id: inSouth.id }, data: { status: 'ACTIVE' } });
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 10.5 * 60_000);
    expect((await auth('login/firm', { token: tokens['South Firm'] })).status).toBe(401);
  });

  it('does not ask when only one of them is open, confirmed and in use', async () => {
    process.env.SIGN_IN_CODES = 'off';
    const closed = await w.firm('Closed Firm', { status: 'SUSPENDED' });
    for (const no of [{ status: 'SUSPENDED' }, { emailVerified: null }, { deletedAt: new Date() }]) {
      const [inNorth, inSouth, email] = await both();
      await w.prisma.user.update({ where: { id: inNorth.id }, data: no as object });
      await w.staff(closed, [], { email });
      expect(await whose((await signIn(email)).body.data.accessToken)).toBe(inSouth.id);
    }
  });

  it('leaves out an account that was shut while the code was on its way', async () => {
    const [inNorth, inSouth, email] = await both();
    const first = (await signIn(email)).body.data;
    // Whichever of the two the code belongs to: the other one still opens.
    const owner = (jwt.decode(first.token) as any).sub;
    await w.prisma.user.update({ where: { id: owner }, data: { status: 'SUSPENDED' } });
    const { body } = await auth('login/code', { token: first.token, code: codeIn(box.sent[0]) });
    expect(await whose(body.data.accessToken)).toBe(owner === inNorth.id ? inSouth.id : inNorth.id);
  });

  it('opens the firm joined last for a website that cannot ask', async () => {
    process.env.SIGN_IN_CODES = 'off';
    const [, inSouth, email] = await both({ createdAt: new Date('2026-01-01') });
    expect(await whose((await signIn(email, { asks: undefined })).body.data.accessToken)).toBe(inSouth.id);
  });
});

describe('a password of its own in each firm', () => {
  it('opens the firm it belongs to, without a question', async () => {
    const [inNorth, inSouth, email] = await both({}, { password: await bcrypt.hash(OTHER, 4) });
    for (const [password, person] of [[PASSWORD, inNorth], [OTHER, inSouth]] as const) {
      const { body } = await throughCode(email, {}, password);
      expect(await whose(body.data.accessToken)).toBe(person.id);
    }
    expect((await signIn(email, {}, 'Wrong-Horse-9-Battery')).body.code).toBe('INVALID_CREDENTIALS');
  });
});

describe('a forgotten password', () => {
  it('brings one letter for each firm, which names it and changes that password only', async () => {
    const [inNorth, , email] = await both();
    await auth('forgot-password', { email });
    const letters = await box.arrived(2);
    const to = (name: string) => letters.find((l) => l.text.includes(`This is for your account at ${name}.`))!;
    expect([letters.length, to('North Firm').from.startsWith('"North Firm"'), to('South Firm').from.startsWith('"South Firm"')]).toEqual([2, true, true]);
    expect((await auth('reset-password', { token: box.token(to('North Firm')), newPassword: OTHER })).body.user).toEqual({ id: inNorth.id });
    process.env.SIGN_IN_CODES = 'off';
    expect(await whose((await signIn(email, {}, OTHER)).body.data.accessToken)).toBe(inNorth.id);
    expect((await signIn(email)).body.data.accessToken).toEqual(expect.any(String)); // the south kept its own
  });

  it('says nothing about firms to someone with one account', async () => {
    const { email } = await w.staff(north, []);
    await auth('forgot-password', { email });
    expect((await box.arrived())[0].text).not.toContain('This is for your account at');
  });
});
