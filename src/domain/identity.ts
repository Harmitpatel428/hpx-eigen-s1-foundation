/**
 * What a firm or a person may be called, and how we keep it.
 *
 * Every public form goes through here. A parser returns the tidy value, or null when we refuse the
 * input; it never throws and never trusts the type. The frontend holds the same rules in
 * src/domain/identity.ts, and both run against the same identity.cases.json.
 */

const MAX_INPUT = 400; // nothing below accepts more, so longer input is refused before any work is done

/** NFKC folds look-alike forms (full-width letters, ligatures). Typed apostrophes and dashes become plain ones. */
function tidy(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_INPUT) return null;
  return value.normalize('NFKC').replace(/[‘’ʼ]/g, "'").replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').trim();
}

/** Digits of any script as 0-9: a Hindi keyboard types ९८२५०. Every script keeps its ten digits in one run. */
export const asciiDigits = (text: string) => text.replace(/\p{Nd}/gu, (digit) => {
  let steps = 0;
  while (steps < 9 && /\p{Nd}/u.test(String.fromCodePoint(digit.codePointAt(0)! - steps - 1))) steps++;
  return String(steps);
});

const seen = (text: string) => [...text].length;

/** U+200C and U+200D join letters in Hindi, Marathi, Malayalam and Persian names. No other invisible character passes. */
const COMPANY = /^[\p{L}\p{M}\p{N}\u200c\u200d .,'&()/+!-]+$/u;
const PERSON = /^[\p{L}\p{M}\p{N}\u200c\u200d .,'()-]+$/u;
const LOOKS_LIKE_LINK = /\/\/|www\./i;

function companyName(value: unknown): string | null {
  const name = tidy(value);
  if (!name || seen(name) < 2 || seen(name) > 100 || !COMPANY.test(name) || !/[\p{L}\p{N}]/u.test(name) || LOOKS_LIKE_LINK.test(name)) return null;
  return name;
}

function personName(value: unknown): string | null {
  const name = tidy(value);
  if (!name || seen(name) < 2 || seen(name) > 80 || !PERSON.test(name) || !/\p{L}/u.test(name)) return null;
  return name;
}

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

function email(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 254) return null;
  const address = value.trim().toLowerCase();
  return EMAIL.test(address) ? address : null;
}

/** Kept as +<country code><number>. Without a country code we take it as Indian if it can be an Indian mobile. */
function phone(value: unknown): string | null {
  const typed = tidy(value);
  if (!typed || typed.length > 40) return null;
  const text = asciiDigits(typed);
  if (!/^[\d\s+().-]+$/.test(text) || text.lastIndexOf('+') > text.search(/\d/)) return null;
  let digits = text.replace(/\D/g, '');
  const international = text.includes('+') || digits.startsWith('00');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!international && /^0?[6-9]\d{9}$/.test(digits)) digits = `91${digits.slice(-10)}`;
  else if (!international && !/^91[6-9]\d{9}$/.test(digits)) return null;
  if (digits.startsWith('91')) return /^910?[1-9]\d{9}$/.test(digits) ? `+91${digits.slice(-10)}` : null;
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}

function age(value: unknown): number | null {
  const typed = typeof value === 'number' ? String(value) : typeof value === 'string' && value.length < 20 ? asciiDigits(value.trim()) : '';
  const years = /^\d{1,3}$/.test(typed) ? Number(typed) : 0;
  return years >= 18 && years <= 100 ? years : null;
}

const color = (value: unknown): string | null => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toUpperCase() : null);

/** Letters in front of a firm's Case IDs. HPX stays with the IDs we gave out before firms could choose. */
function casePrefix(value: unknown): string | null {
  const prefix = typeof value === 'string' && value.length < 40 ? value.trim().toUpperCase() : '';
  return /^(?=.*[A-Z])[A-Z0-9]{2,6}$/.test(prefix) && prefix !== 'HPX' ? prefix : null;
}

const RESERVED = new Set(['about', 'account', 'admin', 'api', 'app', 'assets', 'billing', 'blog', 'client', 'client-portal', 'contact', 'crm', 'dashboard', 'demo', 'eigen', 'firm', 'help', 'home', 'login', 'mail', 'mandate', 'overview', 'portal', 'root', 'security', 'settings', 'signup', 'static', 'status', 'support', 'system', 'test', 'www']);

/** The last part of a firm's portal address, /p/<slug>. */
function slug(value: unknown): string | null {
  const text = typeof value === 'string' && value.length < 60 ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text) || text.length < 3 || text.length > 40) return null;
  return RESERVED.has(text) || isHeldName(text) ? null : text;
}

/** One line that clients read, such as an address or a welcome. Any language and sign, but no tags and nothing invisible. */
export function plainLine(value: unknown, longest: number): string | null {
  const line = tidy(value);
  return line && seen(line) <= longest && /^[\p{L}\p{M}\p{N}\p{P}\p{S}\u200c\u200d ]+$/u.test(line) && !/[<>]/.test(line) ? line : null;
}

/** +919825010001 as people read it: +91 98250 10001. Other countries group their digits in their own ways, so those stay as they are. */
export const showPhone = (phone: string) => phone.replace(/^\+91(\d{5})(\d{5})$/, '+91 $1 $2');

export const parse = { companyName, name: personName, email, phone, age, color, casePrefix, slug };

export const SAY: Record<keyof typeof parse, string> = {
  companyName: 'Enter your company name: 2 to 100 letters or numbers, without a web link.',
  name: 'Enter your full name: letters only, up to 80.',
  email: 'Enter an email address like name@company.com.',
  phone: 'Enter the number with its country code, like +91 98250 12345.',
  age: 'Enter your age as a whole number from 18 to 100.',
  color: 'Choose a colour like #1F4E5F.',
  casePrefix: 'Use 2 to 6 letters or numbers, with at least one letter. HPX is taken.',
  slug: 'Use 3 to 40 small letters, numbers and single hyphens. Some words are reserved.',
};

type Kept = { [K in keyof typeof parse]: NonNullable<ReturnType<(typeof parse)[K]>> };

/** Reads only the named fields. Anything else in the body (a role, a firm ID) is never looked at. */
export function check<K extends keyof Kept>(body: unknown, fields: readonly K[]): { values: Partial<Pick<Kept, K>>; errors: Partial<Record<K, string>> } {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const values: Partial<Pick<Kept, K>> = {};
  const errors: Partial<Record<K, string>> = {};
  for (const field of fields) {
    const kept = parse[field](input[field]) as Kept[K] | null;
    if (kept === null) errors[field] = SAY[field];
    else values[field] = kept;
  }
  return { values, errors };
}

// ─── Names that wait for a review ────────────────────────────────────────────

/** Cyrillic and Greek letters that look like Latin ones. */
const LOOKALIKE: Record<string, string> = {
  а: 'a', в: 'b', с: 'c', ԁ: 'd', е: 'e', һ: 'h', н: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', р: 'p', ԛ: 'q', ѕ: 's', т: 't', у: 'y', ԝ: 'w', х: 'x',
  α: 'a', β: 'b', ε: 'e', η: 'h', ι: 'i', κ: 'k', μ: 'm', ν: 'n', ο: 'o', ρ: 'p', τ: 't', υ: 'y', χ: 'x', ı: 'i', ø: 'o', ł: 'l', đ: 'd',
};
const DIGIT: Record<string, string> = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b' };

const HELD_WORDS = new Set(['bank', 'banks', 'sbi', 'rbi', 'pnb', 'hdfc', 'icici', 'idbi', 'hsbc', 'kotak', 'indusind', 'nabard', 'sidbi', 'government', 'govt', 'ministry', 'police', 'uidai', 'aadhaar', 'aadhar', 'epfo', 'gstn', 'sebi', 'irdai', 'embassy', 'consulate', 'hpx', 'सरकारी', 'बैंक', 'मंत्रालय', 'पुलिस', 'આરબીઆઈ', 'બેંક', 'મંત્રાલય']);
const HELD_PHRASES = ['income tax department', 'income tax office', 'gst department', 'tax department', 'registrar of companies', 'high court', 'supreme court', 'district court', 'municipal corporation', 'nagar nigam', 'india post', 'indian railways', 'passport office', 'passport seva', 'election commission', 'life insurance corporation', 'eigen crm', 'भारत सरकार', 'भारतीय स्टेट', 'ભારત સરકાર'];
/** Written without spaces. Only spellings no honest name contains: "riverbank" must pass. */
const HELD_JOINED = /hpx|eigencrm|(?:hdfc|icici|sbi|state|reserve|axis|yes|kotak|union|canara|idbi|federal|punjabnational)bank|governmentof|incometaxdepartment/;

/**
 * A bank, a government body or HPX Eigen, look-alike letters included. Such a firm can use the CRM,
 * but its portal, invites and client emails wait until someone at HPX Eigen has looked.
 */
export function isHeldName(name: string): boolean {
  const plain = [...name.normalize('NFKD').replace(/[\u0300-\u036f\u200b-\u200d\u2060\ufeff]/g, '').toLowerCase()].map((c) => LOOKALIKE[c] ?? c).join('');
  const undigit = plain.replace(/[013-578]/g, (d) => DIGIT[d]);
  return [plain, undigit, undigit.replace(/i/g, 'l')].some((text) => {
    const words = text.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
    const spaced = words.join(' ').replace(/(?<=^| )(\S)(?: (?=\S(?: |$)))/gu, '$1'); // "s b i loans" → "sbi loans"
    return spaced.split(' ').some((word) => HELD_WORDS.has(word))
      || HELD_PHRASES.some((phrase) => ` ${spaced} `.includes(` ${phrase} `))
      || HELD_JOINED.test(words.join(''));
  });
}

// ─── What a name suggests ────────────────────────────────────────────────────

/** Latin words of a name, accents removed: "O'Brien & Søn" → ["obrien", "son"]. */
const latinWords = (name: string) =>
  [...name.normalize('NFKD').replace(/[\u0300-\u036f']/g, '').toLowerCase()].map((c) => LOOKALIKE[c] ?? c).join('').match(/[a-z0-9]+/g) ?? [];

export function prefixFrom(name: string): string {
  const words = latinWords(name);
  const initials = words.map((w) => w[0]).join('').slice(0, 6);
  return [words[0] ?? '', words.length > 1 ? initials : '', (words[0] ?? '').slice(0, 6)].map(casePrefix).find(Boolean) ?? 'CASE';
}

/** Words that many firms share. "V4UB Solutions" should get /p/v4ub, not fight over "solutions". */
const COMMON = /^(?:and|associates|co|company|consultancy|consultants?|consulting|enterprises?|group|limited|llp|ltd|private|pvt|services|solutions)$/;

/** Best address first. The caller takes the first free one and adds a number when none is. */
export function slugsFrom(name: string): string[] {
  const words = latinWords(name);
  const common = words.findIndex((w, i) => i > 0 && COMMON.test(w));
  const own = common < 0 ? words : words.slice(0, common);
  const fit = (list: string[]) => slug(list.join('-').slice(0, 40).replace(/-+$/, ''));
  return [...new Set([fit(own), fit(words)])].filter((s): s is string => s !== null);
}

export function splitName(name: string): { firstName: string; lastName: string | null } {
  const [first, ...rest] = name.split(' ');
  return { firstName: first, lastName: rest.join(' ') || null };
}
