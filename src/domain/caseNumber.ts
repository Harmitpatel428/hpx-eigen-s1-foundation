/**
 * The ID a client types to find a file: the firm's letters, then 8 characters, as in V4UB-7K3M-92QD.
 * Only the 8 characters count. A firm may change its letters, so any letters in front find the file.
 *
 * The alphabet leaves out I, O, 0 and 1, which people confuse when they read an ID aloud.
 */
import crypto from 'crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE = /^[A-HJ-NP-Z2-9]{8}$/;

/** The 8 characters, out of whatever was typed or pasted. null when there are none. */
export function caseCodeOf(typed: unknown): string | null {
  if (typeof typed !== 'string' || typed.length > 200) return null;
  const code = typed.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(-8);
  return CODE.test(code) ? code : null;
}

export const writeCaseNumber = (letters: string, code: string) => `${letters}-${code.slice(0, 4)}-${code.slice(4)}`;

/** randomInt is uniform, which matters: this code is half of what opens a file in the client portal. */
export const newCaseCode = () => Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

/** For a query. The second half finds a file made by the previous release while this one was being installed: it has no code yet. */
export const fileWithCode = (code: string) => [{ caseCode: code }, { caseNumber: writeCaseNumber('HPX', code) }];

/** Digits-only last 4 of a phone number: what staff see of the number that opens the portal. */
export function phoneLast4(phone: string): string {
  return phone.replace(/\D/g, '').slice(-4);
}

/** Normalise a phone to digits for comparison — ignores formatting differences. */
export function normalisePhone(phone: string): string {
  return phone.replace(/\D/g, '');
}
