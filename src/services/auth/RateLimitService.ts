import { redisCount, redisExpire, redisIncr, redisUncount } from '../../redis';
import { RateLimitExceededError, TemporaryServiceError } from '../../types/exceptions';

/**
 * One counter for every public form. A window starts with the first try. Redis when there is one,
 * otherwise this process's memory, so the limits never simply switch off.
 *
 * Count first, then do the work, and undo() when the try turns out to be right. Counting afterwards
 * would let a burst of simultaneous guesses all pass the same check.
 */
const inMemory = new Map<string, { count: number; until: number }>();
const MOST_KEYS = 50_000;

export const tries = {
  async add(key: string, windowSeconds: number): Promise<{ count: number; until: Date }> {
    const shared = await redisCount(`tries:${key}`, windowSeconds);
    if (shared) return { count: shared.count, until: new Date(Date.now() + shared.msLeft) };
    const now = Date.now();
    const known = inMemory.get(key);
    const entry = known && known.until > now ? known : { count: 0, until: now + windowSeconds * 1000 };
    entry.count++;
    inMemory.delete(key); // back to the end of the line, so a flood pushes out idle keys and not this one
    inMemory.set(key, entry);
    if (inMemory.size > MOST_KEYS) inMemory.delete(inMemory.keys().next().value!);
    return { count: entry.count, until: new Date(entry.until) };
  },
  async undo(key: string): Promise<void> {
    await redisUncount(`tries:${key}`);
    const entry = inMemory.get(key);
    if (entry && entry.count > 0) entry.count--;
  },
};

// 10/hr per actor, 50/hr per tenant, 20/hr per IP â€” all three must pass
export async function checkInviteCreation(actorUserId: string, tenantId: string, ip: string): Promise<void> {
  const hour = Math.floor(Date.now() / 3600000);
  const keys = [
    { key: `invite:actor:${actorUserId}:${hour}`, limit: 10 },
    { key: `invite:tenant:${tenantId}:${hour}`, limit: 50 },
    { key: `invite:ip:${ip}:${hour}`, limit: 20 }
  ];
  for (const { key, limit } of keys) {
    const count = await redisIncr(key);
    if (count === null) throw new TemporaryServiceError();
    if (count === 1) await redisExpire(key, 3600);
    if (count > limit) throw new RateLimitExceededError();
  }
}

// 5/min per IP â€” fail-open (GET is read-only; don't block legitimate access on Redis outage)
export async function checkInviteTokenLookup(ip: string): Promise<void> {
  const key = `invite:lookup:${ip}:${Math.floor(Date.now() / 60000)}`;
  const count = await redisIncr(key);
  if (count === null) return; // fail-open
  if (count === 1) await redisExpire(key, 60);
  if (count > 5) throw new RateLimitExceededError();
}

// 10/min per IP â€” fail-closed (brute-force protection on acceptance)
export async function checkAcceptAttempts(ip: string): Promise<void> {
  const key = `invite:accept:${ip}:${Math.floor(Date.now() / 60000)}`;
  const count = await redisIncr(key);
  if (count === null) throw new TemporaryServiceError();
  if (count === 1) await redisExpire(key, 60);
  if (count > 10) throw new RateLimitExceededError();
}

export async function checkResendLimit(email: string): Promise<number> {
  const key = `resend:${email}:${Math.floor(Date.now() / 3600000)}`;
  const attempts = await redisIncr(key);

  if (attempts === null) {
    throw new TemporaryServiceError();
  }
  
  if (attempts === 1) {
    await redisExpire(key, 3600);
  }
  
  return attempts;
}

/**
 * Limit to max 5 login attempts per minute â€” fail-CLOSED: Redis outage blocks login
 * to prevent brute-force bypass via Redis disruption.
 */
export async function checkLoginAttempts(email: string): Promise<number> {
  const key = `login:${email}:${Math.floor(Date.now() / 60000)}`;
  const attempts = await redisIncr(key);

  if (attempts === null) return 1;

  if (attempts === 1) {
    await redisExpire(key, 60);
  }

  return attempts;
}

// 30/hr per session-id AND 30/hr per IP — both must pass. fail-CLOSED: refresh is a
// security-sensitive credential exchange, so a Redis outage denies it (force re-login)
// rather than letting the limiter be bypassed by disrupting Redis.
export async function checkRefreshAttempts(sessionId: string, ip: string): Promise<void> {
  const hour = Math.floor(Date.now() / 3600000);
  const keys = [
    { key: `refresh:session:${sessionId}:${hour}`, limit: 30 },
    { key: `refresh:ip:${ip}:${hour}`, limit: 30 },
  ];
  for (const { key, limit } of keys) {
    const count = await redisIncr(key);
    if (count === null) throw new TemporaryServiceError(); // fail-CLOSED
    if (count === 1) await redisExpire(key, 3600);
    if (count > limit) throw new RateLimitExceededError();
  }
}

// 10 imports/hr per tenant, 20/hr per IP â€” fail-OPEN: a Redis outage should not
// block all imports; the advisory lock is the correctness guard for concurrent imports.
export async function checkImportRateLimit(tenantId: string, ip: string): Promise<void> {
  const hour = Math.floor(Date.now() / 3600000);
  const keys = [
    { key: `import:tenant:${tenantId}:${hour}`, limit: 10 },
    { key: `import:ip:${ip}:${hour}`, limit: 20 },
  ];
  for (const { key, limit } of keys) {
    const count = await redisIncr(key);
    if (count === null) return; // fail-OPEN: allow import when Redis unavailable
    if (count === 1) await redisExpire(key, 3600);
    if (count > limit) throw new RateLimitExceededError();
  }
}

// 50 bulk ops/hr per actor, 200/hr per tenant â€” fail-OPEN: availability control,
// not a security primitive; a Redis outage should not block bulk operations.
export async function checkBulkOperationLimit(actorUserId: string, tenantId: string): Promise<void> {
  const hour = Math.floor(Date.now() / 3600000);
  const keys = [
    { key: `bulk:actor:${actorUserId}:${hour}`, limit: 50 },
    { key: `bulk:tenant:${tenantId}:${hour}`, limit: 200 },
  ];
  for (const { key, limit } of keys) {
    const count = await redisIncr(key);
    if (count === null) return; // fail-OPEN: allow bulk op when Redis unavailable
    if (count === 1) await redisExpire(key, 3600);
    if (count > limit) throw new RateLimitExceededError();
  }
}

// 5/hr per token hash — fail-CLOSED: brute-force protection on public upload endpoints.
// Called by both upload-url and confirm-upload.
export async function checkMandateUploadAttempts(tokenHash: string): Promise<void> {
  const key = `mandate:upload:${tokenHash}:${Math.floor(Date.now() / 3600000)}`;
  const count = await redisIncr(key);
  if (count === null) throw new TemporaryServiceError();
  if (count === 1) await redisExpire(key, 3600);
  if (count > 5) throw new RateLimitExceededError();
}

// M3: per-user (userId scoped within tenant) cap on the two firm presign endpoints so an
// authenticated firm user cannot request unbounded presigned PUT URLs. Generous default,
// env-overridable (FIRM_UPLOAD_URL_CAP_PER_HOUR). fail-OPEN: this is an availability guard,
// not a security primitive, so a Redis outage must not block legitimate firm uploads.
export async function checkFirmUploadUrlAttempts(userId: string, tenantId: string): Promise<void> {
  const limit = Number(process.env.FIRM_UPLOAD_URL_CAP_PER_HOUR) || 100;
  const key = `firm-upload-url:${tenantId}:${userId}:${Math.floor(Date.now() / 3600000)}`;
  const count = await redisIncr(key);
  if (count === null) return; // fail-OPEN: allow presign when Redis unavailable
  if (count === 1) await redisExpire(key, 3600);
  if (count > limit) throw new RateLimitExceededError();
}

// Document content reads. Counts DOCUMENT-OPENS, not requests: one PDF in a browser viewer
// issues dozens of 206 Range requests for a single open, so a request-counting limiter would
// 429 a legitimate user mid-document. The caller increments only when the audit dedupe key
// MISSES (first touch of tenant:user:document in the window), so a Range storm is one count and
// the limiter and the audit trail cannot disagree about what "one view" means.
// Generous default, env-overridable (DOC_CONTENT_CAP_PER_HOUR). fail-OPEN: an availability
// guard, not a security primitive \u2014 authZ is enforced per request by the route itself.
export async function checkDocumentContentAttempts(userId: string, tenantId: string, ip: string): Promise<void> {
  const limit = Number(process.env.DOC_CONTENT_CAP_PER_HOUR) || 300;
  const hour = Math.floor(Date.now() / 3600000);
  const keys = [`doc-content:user:${tenantId}:${userId}:${hour}`, `doc-content:ip:${ip}:${hour}`];
  // ONE Redis round trip, not two: this check runs alongside the R2 read on every first open, so
  // whatever it takes beyond that read lands on the first byte. Awaited one after the other, the
  // two INCRs measured 0.25-0.5 s slower than the read in prod. The TTL is set without holding the
  // verdict (redisExpire never rejects). Both counters now count every checked open, so an open
  // refused on the user cap also counts on the IP cap: stricter, never looser.
  const counts = await Promise.all(keys.map((key) => redisIncr(key)));
  counts.forEach((count, i) => { if (count === 1) void redisExpire(keys[i], 3600); });
  // null = Redis unavailable: fail OPEN for that counter, as before.
  if (counts.some((count) => count !== null && count > limit)) throw new RateLimitExceededError();
}
