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
    const all = await Promise.allSettled(Array.from({ length: 60 }, () => isPassword('no', hash)));
    const refused = all.filter((one) => one.status === 'rejected').map((one) => (one as PromiseRejectedResult).reason.httpStatus);
    expect(refused).toEqual(Array(20).fill(503));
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

  it('a list of opportunities has a largest page', async () => {
    const owner = await w.staff(firm, 'admin');
    expect((await w.call('GET', '/opportunities?pageSize=1000000', { as: owner })).body.pageSize).toBe(200);
  });

  it('does not tell what it runs on', async () => {
    expect((await w.call('GET', '/health', { from: someAddress() })).headers.get('x-powered-by')).toBeNull();
  });
});
