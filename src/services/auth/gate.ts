import type { Request } from 'express';
import { CaptchaRequiredError, TooManyTriesError } from '../../types/exceptions';
import { logger } from '../../utils/logger';
import { tries } from './RateLimitService';

/**
 * Whose tries these are. One IPv6 connection has a whole network (/64) of addresses to itself, so those count
 * as one visitor. For the limits only: the logs keep the full address.
 */
export function addressOf(req: Request): string {
  const ip = (req.ip ?? 'unknown').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ip.includes(':')) return ip;
  const [front, back] = ip.split('%')[0].split('::').map((half) => half.split(':').filter(Boolean));
  const groups = back ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back] : front;
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/** Cloudflare Turnstile. 'off': no key is set. 'down': it did not answer, or our own key is wrong. */
async function askCloudflare(token: unknown, ip: string): Promise<'off' | 'pass' | 'fail' | 'absent' | 'down'> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return 'off';
  if (token === undefined || token === null || token === '') return 'absent';
  if (typeof token !== 'string' || token.length > 2048) return 'fail';
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret, response: token, remoteip: ip }), signal: AbortSignal.timeout(3000),
    });
    const said = await res.json() as { success?: boolean; 'error-codes'?: string[] };
    if (said.success) return 'pass';
    if (said['error-codes']?.some((code) => code === 'invalid-input-response' || code === 'timeout-or-duplicate')) return 'fail';
    throw new Error(`Turnstile: ${said['error-codes']?.join(', ') || res.status}`);
  } catch (err) {
    logger.error({ err }, 'The CAPTCHA service did not answer; limits are cut to a third');
    return 'down';
  }
}

type Limit = { key: string; most: number; seconds: number };

/**
 * Stands before every public form. Counts the try first; the caller calls undo() when it turns out to be a right one.
 *
 * Within the limits a visitor notices nothing. Past them each try needs a passed CAPTCHA, and where none can be
 * asked for (no key, or the service is down) the visitor waits. Without a passed CAPTCHA only a third of the tries
 * is free. `askFirst`: ask from the first try, because the thing behind the form is under attack.
 */
export async function gate(req: Request, limits: Limit[], { askFirst = false } = {}): Promise<{ undo: () => Promise<unknown> }> {
  const captcha = await askCloudflare(req.body?.captcha, req.ip ?? 'unknown');
  if (captcha === 'fail') throw new CaptchaRequiredError();
  const counted = await Promise.all(limits.map(({ key, seconds }) => tries.add(key, seconds)));
  const share = captcha === 'absent' || captcha === 'down' ? 3 : 1;
  const over = counted.filter(({ count }, i) => count > Math.ceil(limits[i].most / share));
  if (captcha === 'absent' && (over.length || askFirst)) throw new CaptchaRequiredError();
  if (captcha !== 'pass' && over.length) throw new TooManyTriesError(new Date(Math.max(...over.map(({ until }) => +until))));
  return { undo: () => Promise.all(limits.map(({ key }) => tries.undo(key))) };
}

/** For letters: over the limit nothing helps but time, or the form could be used to flood someone's inbox. */
export async function mayWriteTo(email: string, letter: 'signup' | 'reset' | 'confirm' | 'name'): Promise<{ allowed: boolean; until: Date }> {
  const { count, until } = await tries.add(`letter:${letter}:${email}`, 3600);
  return { allowed: count <= 3, until };
}
