import { tries } from '../../src/services/auth/RateLimitService';

/** REDIS_URL is empty in tests, so this is the memory fallback. tests/integration/tries-redis.test.ts runs the Redis path. */
describe('counting tries', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-24T10:00:00Z') }));
  afterEach(() => jest.useRealTimers());

  it('counts each key by itself, one more each time', async () => {
    expect((await tries.add('a:1', 60)).count).toBe(1);
    expect((await tries.add('a:1', 60)).count).toBe(2);
    expect((await tries.add('a:2', 60)).count).toBe(1);
  });

  it('says when the count starts again, and does not move that time with every try', async () => {
    const first = await tries.add('b', 1800);
    jest.advanceTimersByTime(600_000);
    const second = await tries.add('b', 1800);
    expect(first.until.toISOString()).toBe('2026-12-24T10:30:00.000Z');
    expect(second.until.toISOString()).toBe('2026-12-24T10:30:00.000Z');
    jest.advanceTimersByTime(1_200_001);
    expect((await tries.add('b', 1800)).count).toBe(1);
  });

  it('gives a try back when it turns out to be right', async () => {
    await tries.add('c', 60);
    await tries.add('c', 60);
    await tries.undo('c');
    expect((await tries.add('c', 60)).count).toBe(2);
    await tries.undo('never-counted'); // must not create a negative count
    expect((await tries.add('never-counted', 60)).count).toBe(1);
  });

  it('counts a burst of simultaneous tries one by one', async () => {
    const counts = await Promise.all(Array.from({ length: 50 }, () => tries.add('d', 60)));
    expect(counts.map((c) => c.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('does not let a flood of new keys fill the memory, or push out the key that is being attacked', async () => {
    for (let i = 0; i < 5; i++) await tries.add('attacked', 3600);
    for (let i = 0; i < 60_000; i++) { await tries.add(`flood:${i}`, 3600); if (i % 1000 === 0) await tries.add('attacked', 3600); }
    expect((await tries.add('attacked', 3600)).count).toBeGreaterThan(5);
    expect((await tries.add('flood:0', 3600)).count).toBe(1); // forgotten long ago, so memory is bounded
  });
});
