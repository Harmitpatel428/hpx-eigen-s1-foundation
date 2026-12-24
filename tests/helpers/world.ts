/**
 * The real app on a free port, and firms with staff to try things on.
 *
 *   const w = await openWorld();
 *   const v4ub = await w.firm('V4UB Solutions');
 *   const owner = await w.staff(v4ub, 'admin');
 *   const res = await w.call('PATCH', '/firm', { as: owner, body: { name: 'New name' } });
 *   await w.close();
 */
import * as http from 'http';
import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { AddressInfo } from 'net';
import { PrismaClient, ScopeType, Tenant } from '@prisma/client';
import app from '../../src/app';
import { AuthService } from '../../src/services/auth.service';

export const PASSWORD = 'Correct-Horse-9-Battery';
export type Person = { id: string; email: string; tenantId: string; token: string; refreshToken: string; sessionId: string };
type Options = { as?: { token: string } | null; body?: unknown; headers?: Record<string, string>; /** The visitor's address. Without one, every call comes from somewhere else. */ from?: string };
export type Reply = { status: number; body: any; headers: Headers; text: string };

export const someAddress = () => `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`;

export async function openWorld() {
  app.set('trust proxy', 1); // as behind one proxy, so a test can choose the visitor's address
  const prisma = new PrismaClient();
  const auth = new AuthService(prisma);
  const firms: string[] = [];
  const server = http.createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const passwordHash = bcrypt.hashSync(PASSWORD, 4);

  return {
    prisma,
    base,

    async call(method: string, path: string, { as, body, headers, from = someAddress() }: Options = {}): Promise<Reply> {
      const res = await fetch(`${base}${path.startsWith('/api') || path === '/health' ? '' : '/api/v1'}${path}`, {
        method, redirect: 'manual',
        headers: { 'x-forwarded-for': from, ...(body !== undefined && { 'content-type': 'application/json' }), ...(as && { authorization: `Bearer ${as.token}` }), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, body: parsed, headers: res.headers, text };
    },

    async firm(name: string, data: Record<string, unknown> = {}): Promise<Tenant> {
      const firm = await prisma.tenant.create({ data: { name, status: 'ACTIVE', ...data } });
      firms.push(firm.id);
      return firm;
    },
    /** Remember a firm that the product itself created, so close() removes it. */
    track(id: string) { firms.push(id); },

    /** Someone who is signed in. 'admin' has every permission; otherwise exactly the listed ones. */
    async staff(firm: { id: string }, can: 'admin' | string[], data: Record<string, unknown> = {}, scope: ScopeType = 'ORGANIZATION'): Promise<Person> {
      const user = await prisma.user.create({
        data: { tenantId: firm.id, email: `u-${crypto.randomUUID()}@firm.test`, firstName: 'Asha', lastName: 'Rao', phone: '+919825010001', age: 34, password: passwordHash, status: 'ACTIVE', emailVerified: new Date(), ...data },
      });
      const permissions = await prisma.permission.findMany({ where: can === 'admin' ? {} : { slug: { in: can } }, select: { id: true } });
      if (can !== 'admin' && permissions.length !== can.length) throw new Error(`a permission is not seeded: ${can.join(', ')}`);
      const role = await prisma.role.create({
        data: { tenantId: firm.id, name: can === 'admin' ? `Organization Admin ${crypto.randomUUID().slice(0, 8)}` : `Role ${crypto.randomUUID().slice(0, 8)}`, isSystem: can === 'admin', permissions: { create: permissions.map((p) => ({ permissionId: p.id })) } },
      });
      await prisma.userRole.create({ data: { userId: user.id, roleId: role.id, scopeType: scope } });
      const { refreshToken, sessionId } = await auth.createSession(user.id, firm.id);
      const token = auth.signAccessToken({ userId: user.id, tenantId: firm.id, sessionId });
      return { id: user.id, email: user.email, tenantId: firm.id, token, refreshToken, sessionId };
    },

    async close() {
      await new Promise<void>((done) => server.close(() => done()));
      // Delete every row of these firms. Tables that others still point to wait for the next round.
      const tables = await prisma.$queryRaw<{ t: string }[]>`SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenantId' AND data_type = 'uuid'`;
      const ids = firms.map((id) => `'${id}'::uuid`).join(',');
      let left = firms.length ? [...tables.map(({ t }) => `DELETE FROM "${t}" WHERE "tenantId" IN (${ids})`), `DELETE FROM "Tenant" WHERE id IN (${ids})`] : [];
      for (let before = Infinity; left.length && left.length < before;) {
        before = left.length;
        const blocked: string[] = [];
        for (const sql of left) await prisma.$executeRawUnsafe(sql).catch(() => blocked.push(sql));
        left = blocked;
      }
      if (left.length) console.warn('world.close() could not delete:', left);
      await prisma.$disconnect();
    },
  };
}
export type World = Awaited<ReturnType<typeof openWorld>>;

export type Letter = { from: string; to: string; subject: string; html: string; text: string; reply_to?: string };
/** Mail that leaves the app lands here instead of at the mail service. `state` decides how the service behaves. */
export function openMailbox() {
  const box = {
    sent: [] as Letter[], state: 'ok' as 'ok' | 'refuses',
    link: (letter: Letter) => letter.text.match(/https?:\/\/\S+/)![0],
    token: (letter: Letter) => new URL(box.link(letter)).searchParams.get('token')!,
    /** Some letters leave after the reply, so that the reply takes equally long for a known and an unknown address. */
    async arrived(count = 1): Promise<Letter[]> {
      for (let i = 0; i < 100 && box.sent.length < count; i++) await new Promise((r) => setTimeout(r, 30));
      return box.sent;
    },
    close: () => {},
  };
  const real = globalThis.fetch;
  const key = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 're_test';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith('https://api.resend.com')) return real(url, init);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (box.state === 'refuses') return json(403, { statusCode: 403, name: 'validation_error', message: 'The domain is not verified.' });
    box.sent.push(JSON.parse(String(init!.body)));
    return json(200, { id: 'letter' });
  }) as typeof fetch;
  box.close = () => { globalThis.fetch = real; if (key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = key; };
  return box;
}

/** Stands in for the CAPTCHA service. Tokens starting with "good" pass once each. `state` 'none': no key is set at all. */
export function openCaptcha() {
  const desk = { state: 'none' as 'none' | 'ok' | 'down', used: new Set<string>(), close: () => {} };
  const real = globalThis.fetch;
  const key = process.env.TURNSTILE_SECRET_KEY;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith('https://challenges.cloudflare.com')) return real(url, init);
    if (desk.state === 'down') throw new TypeError('fetch failed');
    const token = new URLSearchParams(String(init!.body)).get('response')!;
    const success = token.startsWith('good') && !desk.used.has(token);
    desk.used.add(token);
    return new Response(JSON.stringify(success ? { success } : { success, 'error-codes': ['invalid-input-response'] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const set = (value?: string) => { if (value === undefined) delete process.env.TURNSTILE_SECRET_KEY; else process.env.TURNSTILE_SECRET_KEY = value; };
  desk.close = () => { globalThis.fetch = real; set(key); };
  return Object.assign(desk, { turn(state: 'none' | 'ok' | 'down') { desk.state = state; set(state === 'none' ? undefined : 'test-secret'); } });
}
