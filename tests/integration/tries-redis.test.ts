/** The Redis path of the shared counter. Uses a real local Redis, slot 15, and only its own keys. */
import Redis from 'ioredis';

const url = 'redis://127.0.0.1:6379/15';
const id = `test-${process.pid}-${Date.now()}`;
let tries: typeof import('../../src/services/auth/RateLimitService').tries;
let close: () => Promise<void>;
let up = false;

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  probe.on('error', () => {});
  up = await probe.connect().then(() => true, () => false);
  probe.disconnect();
  process.env.REDIS_URL = up ? url : '';
  await jest.isolateModulesAsync(async () => {
    ({ tries } = await import('../../src/services/auth/RateLimitService'));
    ({ redisClose: close } = await import('../../src/redis'));
  });
});
afterAll(async () => { process.env.REDIS_URL = ''; await close?.(); });

const withRedis = (name: string, run: () => Promise<void>) => it(name, async () => {
  if (!up) { console.warn('SKIPPED: no local Redis'); return; }
  await run();
});

describe('counting tries in Redis', () => {
  withRedis('counts a burst one by one, in one window with an end', async () => {
    const seen = await Promise.all(Array.from({ length: 40 }, () => tries.add(`${id}:burst`, 60)));
    expect(seen.map((s) => s.count).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    for (const s of seen) { expect(s.until.getTime()).toBeGreaterThan(Date.now()); expect(s.until.getTime()).toBeLessThanOrEqual(Date.now() + 60_000); }
  });

  withRedis('starts again when the window ends', async () => {
    await tries.add(`${id}:short`, 1);
    await tries.add(`${id}:short`, 1);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await tries.add(`${id}:short`, 1)).count).toBe(1);
  });

  withRedis('gives a try back, never below zero and never without an end', async () => {
    await tries.undo(`${id}:none`);
    expect((await tries.add(`${id}:none`, 60)).count).toBe(1);
    await tries.undo(`${id}:none`);
    await tries.undo(`${id}:none`);
    const next = await tries.add(`${id}:none`, 60);
    expect(next.count).toBe(1);
    expect(next.until.getTime()).toBeGreaterThan(Date.now() + 30_000);
  });
});
