import * as crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { AppException, RetryTag, TooManyTriesError } from '../../types/exceptions';
import { logger } from '../../utils/logger';
import { emailService } from '../email.service';
import type { Firm } from '../firm.service';
import { tries } from './RateLimitService';

/**
 * A device that is new to someone needs a code from their mailbox before it may sign in.
 *
 * Nothing is stored. A device shows the token it got when its owner last proved the mailbox, and the code is worked out
 * from the token of the step it belongs to. Every token is signed with the password's hash as well, so a new password
 * ends them all: known devices, waiting codes and half-finished sign-ins.
 */
type Owner = { id: string; password: string };
/** 'with': the same password also fits this account. It only says so inside the token of a code, and opens nothing. */
type Step = 'device' | 'code' | 'with' | 'firm' | 'details';

const TEN_MINUTES = 600;
const YEAR = 365 * 24 * 3600;
/** The token of a code carries one for each other account of the address, four at most. */
const LONGEST = 3000;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** SIGN_IN_CODES=off is for the hours in which the website cannot ask yet, or no mail can be sent at all. */
export const codesAreOn = () => process.env.SIGN_IN_CODES !== 'off';

const keyOf = (owner: Owner) => process.env.JWT_SECRET! + owner.password;

export const tokenFor = (owner: Owner, step: Step, claims: object = {}): string =>
  jwt.sign(claims, keyOf(owner), { subject: owner.id, audience: step, expiresIn: step === 'device' ? YEAR : TEN_MINUTES });

export function readToken(token: unknown, owner: Owner, step: Step): jwt.JwtPayload | null {
  if (typeof token !== 'string' || token.length > LONGEST) return null;
  try { return jwt.verify(token, keyOf(owner), { subject: owner.id, audience: step, algorithms: ['HS256'] }) as jwt.JwtPayload; } catch { return null; }
}

/** Whose token it says it is. Only readToken proves it. */
export function namedOwner(token: unknown): string | null {
  if (typeof token !== 'string' || token.length > LONGEST) return null;
  try {
    const id = jwt.decode(token)?.sub;
    return typeof id === 'string' && UUID_RE.test(id) ? id : null;
  } catch { return null; }
}

export const isKnownDevice = (owner: Owner, tokens: unknown): boolean =>
  Array.isArray(tokens) && tokens.length <= 20 && tokens.some((token) => readToken(token, owner, 'device'));

/** Six digits that only this server can work out. */
const codeOf = (id: string) => String(crypto.createHmac('sha256', process.env.JWT_SECRET!).update(`code:${id}`).digest().readUIntBE(0, 6) % 1_000_000).padStart(6, '0');

/** Sends the code and returns the token of its step. Only the right password leads here, so the limit protects the owner's inbox. `others`: the accounts of the same person that the password fits too. */
export async function sendCode(user: Owner & { email: string }, firm: Firm | undefined, others: Owner[] = []): Promise<string> {
  const letters = `code-letters:${user.id}`;
  const { count, until } = await tries.add(letters, 3600);
  if (count > 10) throw new TooManyTriesError(until);
  const id = crypto.randomUUID();
  try {
    await emailService.sendSignInCodeEmail(user.email, codeOf(id), firm);
  } catch (err) {
    await tries.undo(letters);
    logger.error({ err }, 'The letter with a sign-in code was not delivered');
    throw new AppException('LETTER_NOT_SENT', 'We could not send the email with your code. Try again in a minute.', RetryTag.RETRYABLE, 503);
  }
  return tokenFor(user, 'code', { jti: id, ...(others.length && { others: others.map((other) => tokenFor(other, 'with')) }) });
}

export const codeGone = () => new AppException('CODE_GONE', 'This code no longer works. Sign in again to get a new one.', RetryTag.USER_ACTION_REQUIRED, 401);
export function wrongCode(left: number): AppException {
  const message = `That code is not right. You have ${left} ${left === 1 ? 'try' : 'tries'} left.`;
  return Object.assign(new AppException('WRONG_CODE', message, RetryTag.USER_ACTION_REQUIRED, 401), { details: { fields: { code: message } } });
}

/** 'right', once per code, or how many tries are left. Counts first, so guesses that arrive together all count. */
export async function checkCode(owner: Owner, id: string, typed: string): Promise<'right' | number> {
  const { count } = await tries.add(`code:${id}`, TEN_MINUTES);
  if (count > 5) throw codeGone();
  // Someone who has the password could ask for letter after letter and guess on. A new password starts this at nothing.
  const guesses = `code-guesses:${owner.id}:${owner.password}`;
  const all = await tries.add(guesses, 12 * 3600);
  if (all.count > 20) throw new TooManyTriesError(all.until);
  if (!crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(codeOf(id)))) return 5 - count;
  if ((await tries.add(`code-used:${id}`, TEN_MINUTES)).count > 1) throw codeGone();
  await tries.undo(guesses);
  return 'right';
}
