import * as crypto from 'crypto';
import { prisma } from '../../db';
import { RateLimitExceededError, TemporaryServiceError } from '../../types/exceptions';
import { logger } from '../../utils/logger';

/** A key can hold an address or an email: only its hash is written down. */
const short = (key: string) => crypto.createHash('sha256').update(key).digest('base64url');

/**
 * One counter for everything that is limited, in the database, so all servers share it. A window starts with the first try.
 *
 * Count first, then do the work, and undo() when the try turns out to be right. Counting afterwards
 * would let a burst of simultaneous guesses all pass the same check.
 *
 * When it cannot count, it refuses: a limit must not switch off because something else is down.
 */
export const tries = {
  async add(name: string, windowSeconds: number): Promise<{ count: number; until: Date }> {
    try {
      const [now] = await prisma.$queryRaw<{ count: number; until: Date }[]>`
        INSERT INTO "TryCounter" AS t (key, count, until)
        VALUES (${short(name)}, 1, now() + ${windowSeconds}::int * interval '1 second')
        ON CONFLICT (key) DO UPDATE SET
          count = CASE WHEN t.until > now() THEN t.count + 1 ELSE 1 END,
          until = CASE WHEN t.until > now() THEN t.until ELSE excluded.until END
        RETURNING count, until`;
      return now;
    } catch (err) {
      logger.error({ err }, 'A try could not be counted, so it is refused');
      throw new TemporaryServiceError();
    }
  },
  async undo(name: string): Promise<void> {
    await prisma.$executeRaw`UPDATE "TryCounter" SET count = count - 1 WHERE key = ${short(name)} AND count > 0`;
  },
  /** Start from nothing again. Only for a counter that nobody else shares. */
  async clear(name: string): Promise<void> {
    await prisma.$executeRaw`DELETE FROM "TryCounter" WHERE key = ${short(name)}`;
  },
};

/** Hourly, see server.ts. */
export const forgetOldTries = () => prisma.$executeRaw`DELETE FROM "TryCounter" WHERE until <= now()`;

const HOUR = 3600;
/** One more try on this key, or 429 when that is one too many. */
async function allow(key: string, limit: number, windowSeconds = HOUR): Promise<void> {
  if ((await tries.add(key, windowSeconds)).count > limit) throw new RateLimitExceededError();
}

export async function checkInviteCreation(actorUserId: string, tenantId: string, ip: string): Promise<void> {
  await allow(`invite:actor:${actorUserId}`, 10);
  await allow(`invite:tenant:${tenantId}`, 50);
  await allow(`invite:ip:${ip}`, 20);
}

export const checkInviteTokenLookup = (ip: string) => allow(`invite:lookup:${ip}`, 5, 60);
export const checkAcceptAttempts = (ip: string) => allow(`invite:accept:${ip}`, 10, 60);

export async function checkRefreshAttempts(sessionId: string, ip: string): Promise<void> {
  await allow(`refresh:session:${sessionId}`, 30);
  await allow(`refresh:ip:${ip}`, 30);
}

/** The advisory lock, not this, keeps two imports apart. */
export async function checkImportRateLimit(tenantId: string, ip: string): Promise<void> {
  await allow(`import:tenant:${tenantId}`, 10);
  await allow(`import:ip:${ip}`, 20);
}

export async function checkBulkOperationLimit(actorUserId: string, tenantId: string): Promise<void> {
  await allow(`bulk:actor:${actorUserId}`, 50);
  await allow(`bulk:tenant:${tenantId}`, 200);
}

/** Against guessing on the public upload page. Asking for the address and confirming the upload each count. */
export const checkMandateUploadAttempts = (tokenHash: string) => allow(`mandate:upload:${tokenHash}`, 5);

/** Opening the upload page. Counted apart from the five tries above, so that a look does not use one up. */
export const checkUploadPageVisits = (tokenHash: string) => allow(`upload-page:${tokenHash}`, 60);

/** Upload addresses for staff, so that nobody can ask for them without end. */
export const checkFirmUploadUrlAttempts = (userId: string, tenantId: string) =>
  allow(`firm-upload-url:${tenantId}:${userId}`, Number(process.env.FIRM_UPLOAD_URL_CAP_PER_HOUR) || 100);

/**
 * Counts opened documents, not requests: a PDF viewer asks dozens of times for one document. The caller counts only when
 * the audit writes a line too, so the two agree on what "one view" is. Both at once, because the first byte waits for it.
 */
export async function checkDocumentContentAttempts(userId: string, tenantId: string, ip: string): Promise<void> {
  const limit = Number(process.env.DOC_CONTENT_CAP_PER_HOUR) || 300;
  await Promise.all([allow(`doc-content:user:${tenantId}:${userId}`, limit), allow(`doc-content:ip:${ip}`, limit)]);
}
