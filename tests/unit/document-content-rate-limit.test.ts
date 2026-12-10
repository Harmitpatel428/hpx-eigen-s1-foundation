/**
 * Unit test for checkDocumentContentAttempts — the document-open limiter in isolation. Same harness
 * as firm-upload-rate-limit.test.ts: the redis layer is mocked so counts are deterministic
 * (tests/setup-env.js pins REDIS_URL='', which would make every count null).
 *
 * This limiter runs alongside the R2 read on every first open, so its Redis round trips sit on the
 * first byte whenever they outlast that read. Measured in prod: two INCRs awaited one after the
 * other added ~0.25–0.5 s to first opens.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';

// `jest` is the ambient global on purpose — importing it from '@jest/globals' defeats @swc/jest's
// hoisting of jest.mock() (see firm-upload-rate-limit.test.ts).
const mockRedisIncr = jest.fn();
const mockRedisExpire = jest.fn();

jest.mock('../../src/redis', () => ({
  redisIncr: (...args: unknown[]) => mockRedisIncr(...args),
  redisExpire: (...args: unknown[]) => mockRedisExpire(...args),
}));

import { checkDocumentContentAttempts } from '../../src/services/auth/RateLimitService';
import { RateLimitExceededError } from '../../src/types/exceptions';

const flush = () => new Promise((r) => setImmediate(r));

describe('checkDocumentContentAttempts', () => {
  beforeEach(() => {
    mockRedisIncr.mockReset();
    mockRedisExpire.mockReset();
    process.env.DOC_CONTENT_CAP_PER_HOUR = '2';
  });

  it('sends both counter increments at once: one Redis round trip, not two', async () => {
    const pending: Array<(n: number) => void> = [];
    mockRedisIncr.mockImplementation(() => new Promise<number>((resolve) => pending.push(resolve)));

    const verdict = checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7');
    await flush();
    // Both INCRs must be in flight before either answers. Awaited one after the other, only the
    // first would have been sent by now.
    expect(mockRedisIncr).toHaveBeenCalledTimes(2);

    pending.forEach((resolve) => resolve(2));
    await expect(verdict).resolves.toBeUndefined();
  });

  it('counts per user (tenant-scoped) and per IP, keyed by the hour', async () => {
    mockRedisIncr.mockResolvedValue(2);
    await checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7');
    const hour = Math.floor(Date.now() / 3600000);
    expect(mockRedisIncr.mock.calls.map((c) => c[0]).sort()).toEqual(
      [`doc-content:ip:203.0.113.7:${hour}`, `doc-content:user:tenant-1:user-1:${hour}`].sort(),
    );
  });

  it('sets the 1 h TTL on a new counter without holding the verdict on it', async () => {
    mockRedisIncr.mockResolvedValue(1);
    mockRedisExpire.mockImplementation(() => new Promise(() => {})); // a TTL write that never answers

    await expect(checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7')).resolves.toBeUndefined();
    expect(mockRedisExpire).toHaveBeenCalledTimes(2);
    expect(mockRedisExpire.mock.calls.every((c) => c[1] === 3600)).toBe(true);
  });

  it('does not touch the TTL of a counter that already exists', async () => {
    mockRedisIncr.mockResolvedValue(2);
    await checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7');
    expect(mockRedisExpire).not.toHaveBeenCalled();
  });

  it('refuses once the per-user count exceeds the cap', async () => {
    mockRedisIncr.mockImplementation(async (key: string) => (key.startsWith('doc-content:user:') ? 3 : 1));
    await expect(checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7')).rejects.toBeInstanceOf(RateLimitExceededError);
  });

  it('refuses once the per-IP count exceeds the cap', async () => {
    mockRedisIncr.mockImplementation(async (key: string) => (key.startsWith('doc-content:ip:') ? 3 : 1));
    await expect(checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7')).rejects.toBeInstanceOf(RateLimitExceededError);
  });

  it('still refuses when one counter is unavailable and the other is over the cap', async () => {
    mockRedisIncr.mockImplementation(async (key: string) => (key.startsWith('doc-content:user:') ? null : 3));
    await expect(checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7')).rejects.toBeInstanceOf(RateLimitExceededError);
  });

  it('fails OPEN (no throw) when Redis is unavailable', async () => {
    mockRedisIncr.mockResolvedValue(null);
    await expect(checkDocumentContentAttempts('user-1', 'tenant-1', '203.0.113.7')).resolves.toBeUndefined();
    expect(mockRedisExpire).not.toHaveBeenCalled();
  });
});
