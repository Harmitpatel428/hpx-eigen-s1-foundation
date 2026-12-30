/** Every limit on tries counts in the database, so all servers share one count and no outage switches a limit off. */
import 'dotenv/config';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import * as limits from '../../src/services/auth/RateLimitService';

const { tries, forgetOldTries } = limits;
const db = new PrismaClient();
const id = randomUUID();
const rows = () => db.$queryRaw<{ key: string }[]>`SELECT * FROM "TryCounter"`;
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const inOrder = (seen: { count: number }[]) => seen.map((s) => s.count).sort((a, b) => a - b);

describe('counting tries', () => {
  it('counts each key by itself, in one window that does not move', async () => {
    const first = await tries.add(`${id}:a`, 1800);
    const second = await tries.add(`${id}:a`, 1800);
    expect([first.count, second.count, (await tries.add(`${id}:b`, 1800)).count]).toEqual([1, 2, 1]);
    expect(second.until).toEqual(first.until);
    expect(Math.abs(+first.until - Date.now() - 1800_000)).toBeLessThan(5_000);
  });

  it('starts again when the window ends', async () => {
    await tries.add(`${id}:short`, 1);
    await tries.add(`${id}:short`, 1);
    await new Promise((done) => setTimeout(done, 1100));
    expect((await tries.add(`${id}:short`, 60)).count).toBe(1);
  });

  it('gives a try back, never below zero, and can forget a counter', async () => {
    await tries.undo(`${id}:none`);
    expect((await tries.add(`${id}:none`, 60)).count).toBe(1);
    await tries.undo(`${id}:none`);
    await tries.undo(`${id}:none`);
    expect((await tries.add(`${id}:none`, 60)).count).toBe(1);
    await tries.add(`${id}:none`, 60);
    await tries.clear(`${id}:none`);
    expect((await tries.add(`${id}:none`, 60)).count).toBe(1);
  });

  it('counts a burst one by one, also when it is spread over two servers', async () => {
    let other!: typeof limits;
    const here = global.__prisma;
    await jest.isolateModulesAsync(async () => { global.__prisma = undefined; other = await import('../../src/services/auth/RateLimitService'); });
    global.__prisma = here;
    const seen = await Promise.all(upTo(60).map((i) => (i % 2 ? tries : other.tries).add(`${id}:burst`, 60)));
    expect(inOrder(seen)).toEqual(upTo(60));
  });

  it('writes down no address, email or name', async () => {
    await limits.checkRefreshAttempts('session-of-someone', '203.0.113.77');
    await tries.add('login:someone@firm.test:203.0.113.77', 60);
    for (const row of await rows()) {
      expect(row.key).toMatch(/^[\w-]{43}$/);
      expect(Object.keys(row).sort()).toEqual(['count', 'key', 'until']);
    }
  });

  it('forgets the counters whose window has ended, and only those', async () => {
    await tries.add(`${id}:old`, 1);
    await tries.add(`${id}:kept`, 600);
    await new Promise((done) => setTimeout(done, 1100));
    await forgetOldTries();
    expect((await db.$queryRaw<unknown[]>`SELECT 1 FROM "TryCounter" WHERE until <= now()`).length).toBe(0);
    expect((await tries.add(`${id}:kept`, 600)).count).toBe(2);
  });
});

describe('the limits', () => {
  const ip = () => `ip-${randomUUID()}`, who = () => randomUUID();
  /** Each case keeps the thing it limits and changes the rest, so that only one limit can be the one that refuses. */
  const cases: [string, number, () => () => Promise<void>][] = [
    ['sign-in renewal, one session', 30, () => { const s = who(); return () => limits.checkRefreshAttempts(s, ip()); }],
    ['sign-in renewal, one address', 30, () => { const a = ip(); return () => limits.checkRefreshAttempts(who(), a); }],
    ['upload by a client', 5, () => { const t = who(); return () => limits.checkMandateUploadAttempts(t); }],
    ['import, one firm', 10, () => { const t = who(); return () => limits.checkImportRateLimit(t, ip()); }],
    ['import, one address', 20, () => { const a = ip(); return () => limits.checkImportRateLimit(who(), a); }],
    ['bulk change, one person', 50, () => { const p = who(); return () => limits.checkBulkOperationLimit(p, who()); }],
    ['bulk change, one firm', 200, () => { const t = who(); return () => limits.checkBulkOperationLimit(who(), t); }],
    ['upload by staff', 100, () => { const p = who(), t = who(); return () => limits.checkFirmUploadUrlAttempts(p, t); }],
    ['opening documents, one person', 300, () => { const p = who(), t = who(); return () => limits.checkDocumentContentAttempts(p, t, ip()); }],
    ['opening documents, one address', 300, () => { const a = ip(); return () => limits.checkDocumentContentAttempts(who(), who(), a); }],
  ];
  it.each(cases)('%s: %i an hour, then 429', async (_, most, start) => {
    const go = start();
    const replies = await Promise.allSettled(upTo(most).map(go));
    expect(replies.filter((r) => r.status === 'rejected')).toEqual([]);
    await expect(go()).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', httpStatus: 429 });
  });

  it('a cap from the settings counts', async () => {
    process.env.FIRM_UPLOAD_URL_CAP_PER_HOUR = '2';
    const p = who(), t = who(), go = () => limits.checkFirmUploadUrlAttempts(p, t);
    try { await go(); await go(); await expect(go()).rejects.toMatchObject({ httpStatus: 429 }); } finally { delete process.env.FIRM_UPLOAD_URL_CAP_PER_HOUR; }
  });
});

it('refuses with "try again" when it cannot count', async () => {
  await db.$executeRaw`ALTER TABLE "TryCounter" RENAME TO "TryCounterAway"`;
  try {
    await expect(limits.checkRefreshAttempts('s', 'a')).rejects.toMatchObject({ httpStatus: 503 });
    await expect(limits.checkMandateUploadAttempts('t')).rejects.toMatchObject({ httpStatus: 503 });
    await expect(tries.add('x', 60)).rejects.toMatchObject({ httpStatus: 503 });
  } finally { await db.$executeRaw`ALTER TABLE "TryCounterAway" RENAME TO "TryCounter"`; }
});
