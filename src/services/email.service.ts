import { Resend } from 'resend';
import type { Firm } from './firm.service';
import { showPhone } from '../domain/identity';
import { BUSINESS_TZ } from '../utils/follow-up.helper';

const resend = new Resend(process.env.RESEND_API_KEY || 're_placeholder');

// Sends happen wherever a working API key is configured — local included.
// Without a key we log the action link instead, so the auth flow still works end-to-end
// on a fresh checkout. Read at call time so config changes/tests don't require a restart.
export const emailCanSend = () => (process.env.RESEND_API_KEY ?? '').startsWith('re_');

export const site = () => process.env.FRONTEND_URL || 'http://localhost:5173';
const WAIT_MS = 5000;

/** One letter. Every field is plain text and gets escaped here, so nothing a person typed can become markup or a header. */
type Letter = {
  to: string;
  subject: string;
  title: string;
  lines: string[];
  /** To type on another page, so there is nothing to press. */
  code?: string;
  button?: { label: string; url: string };
  small?: string[];
  /** Whose letter it is. None, or a name that still waits for its review: HPX Eigen. */
  firm?: Firm;
  /** Clients see their firm only, and an answer goes to the firm. */
  forClient?: boolean;
  /** What the link or the code is called in the log of a computer without a mail key. */
  log: string;
};

export const esc = (text: string) => text.replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);
/** For a sender's name or a subject: one line, no quotes or brackets, no signs that turn text around. */
const header = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}"\\<>\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, ' ').replace(/ +/g, ' ').trim();
const day = (date: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TZ, dateStyle: 'short' }).format(date);
const time = (date: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TZ, timeStyle: 'short' }).format(date);

function contactLines({ name, contact: { phone, email, address } }: Firm): string[] {
  const ways = [phone && `call ${showPhone(phone)}`, email && 'reply to this email'].filter(Boolean).join(' or ');
  return [...(ways ? [`Questions? ${ways[0].toUpperCase()}${ways.slice(1)}.`] : []), address ? `${name}, ${address}` : name];
}

function asHtml({ title, lines, code, button, small = [] }: Letter, name: string, foot: string[], look: Firm | undefined): string {
  const p = (text: string, style: string) => `<p style="margin:0 0 12px;${style}">${esc(text)}</p>`;
  const top = look?.logoUrl
    ? `<img src="${esc(site() + look.logoUrl)}" height="32" alt="${esc(name)}" style="display:block;height:32px;width:auto;max-width:240px;border:0;font-size:16px;font-weight:600;color:#111111">`
    : `<span style="font-size:16px;font-weight:600">${esc(name)}</span>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#ffffff">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;text-align:left;color:#111111;font-family:Inter,-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
<tr><td style="border-top:2px solid ${esc(look?.color ?? '#111111')};padding:16px 0 32px">${top}</td></tr>
<tr><td style="padding:0 0 32px"><h1 style="margin:0 0 16px;font-size:28px;line-height:1.2;font-weight:600;letter-spacing:-0.02em">${esc(title)}</h1>
${lines.map((line) => p(line, 'font-size:16px;line-height:1.5')).join('\n')}
${code ? `<p style="margin:24px 0;font-size:40px;line-height:1.2;font-weight:600;letter-spacing:0.08em;font-variant-numeric:tabular-nums">${esc(code)}</p>` : ''}${button ? `<p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;padding:12px 24px;border-radius:8px;background:#111111;color:#ffffff;font-size:16px;font-weight:500;text-decoration:none">${esc(button.label)}</a></p>` : ''}
${small.map((line) => p(line, 'font-size:14px;line-height:1.5;color:#4b5563')).join('\n')}
${button ? `<p style="margin:0;font-size:14px;line-height:1.5;color:#4b5563">If the button does not open, copy this address into your browser:<br><span style="word-break:break-all">${esc(button.url)}</span></p>` : ''}</td></tr>
<tr><td style="border-top:1px solid #e5e7eb;padding:16px 0 0">${foot.map((line) => p(line, 'font-size:13px;line-height:1.5;color:#4b5563')).join('\n')}</td></tr>
</table></td></tr></table></body></html>`;
}

const asText = ({ title, lines, code, button, small = [] }: Letter, name: string, foot: string[]) =>
  [name, title, ...lines, ...(code ? [code] : []), ...(button ? [`${button.label}: ${button.url}`] : []), ...small, '--', ...foot].join('\n\n');

/**
 * Without a key: log the link and carry on, except in production, where that would make a mail look sent.
 * Ops alerting keys off the [EMAIL_CONFIG_ERROR] marker. Do not soften or remove it.
 */
function sendingIsOff(devLog: string): boolean {
  if (emailCanSend()) return false;
  if ((process.env.NODE_ENV ?? '') === 'production') {
    console.error(
      '[EMAIL_CONFIG_ERROR] RESEND_API_KEY is missing or invalid in production — ' +
      'password-reset / verification / invitation emails are NOT being delivered. ' +
      'Set a valid re_… key and verify the sender domain (SPF/DKIM) in the Resend dashboard.',
    );
    throw new Error('Mail is not set up on this server.');
  }
  console.log(`\n${devLog}\n`);
  return true;
}

/** Rejects when the letter did not go out. The library itself never throws: it hands back the error. */
async function deliver(letter: Letter): Promise<void> {
  if (letter.forClient && (!letter.firm || letter.firm.held)) throw new Error('A firm can write to its clients once its name is approved.');
  if (sendingIsOff(`[DEV MODE] ${letter.log}: ${letter.code ?? letter.button?.url}`)) return;

  const look = letter.firm?.held ? undefined : letter.firm;
  const name = look?.name ?? 'HPX Eigen';
  const foot = letter.forClient ? contactLines(look!) : [look ? `${name} uses HPX Eigen.` : 'HPX Eigen'];
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The mail service did not answer within 5 seconds.')), WAIT_MS); });
  try {
    const { error } = await Promise.race([tooSlow, resend.emails.send({
      from: `"${header(name)}" <${process.env.MAIL_FROM || 'noreply@hpxeigen.com'}>`,
      to: letter.to,
      subject: header(letter.subject),
      html: asHtml(letter, name, foot, look),
      text: asText(letter, name, foot),
      ...(letter.forClient && look?.contact.email && { replyTo: look.contact.email }),
    })]);
    if (error) throw new Error(`The mail service refused the letter: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

type MandateLetter = { clientName?: string; mandateType: string; uploadUrl: string; expiresAt: Date; firm: Firm };
const hello = (clientName?: string) => (clientName ? `Hello ${clientName},` : 'Hello,');
const uploadRules = (expiresAt: Date) => ['PDF, JPEG or PNG, up to 5 MB.', `The link works until ${day(expiresAt)}.`];

export class EmailService {
  /** Carries nothing the visitor typed, so the form cannot be used to send a stranger someone else's words. */
  async sendSignupEmail(to: string, token: string): Promise<void> {
    await deliver({
      to, subject: 'Confirm your email', title: 'Confirm your email', log: 'Sign-up URL',
      lines: ['Open this link to choose a password. Your firm’s account opens right after.'],
      button: { label: 'Confirm email', url: `${site()}/welcome?token=${token}` },
      small: ['The link works for 24 hours, on any device.', 'If you did not ask for this, ignore it. Nothing is created until a password is chosen.'],
    });
  }

  /** The sign-up form answers the same for a new and a known address. Only the owner of the address learns the difference. */
  async sendAccountExistsEmail(to: string): Promise<void> {
    await deliver({
      to, subject: 'You already have an account', title: 'You already have an account', log: 'Sign-in URL',
      lines: ['Someone, probably you, used this address to sign up. It already has an account, so nothing was changed.'],
      button: { label: 'Sign in', url: `${site()}/login` },
      small: ['Forgot the password? Choose “Forgot password?” on that page.', 'If this was not you, ignore this email.'],
    });
  }

  /** To HPX Eigen, whose address is a setting. Without it nothing is sent, and the list in scripts/review-firm-names.ts still holds the name. */
  async sendNameWaitsEmail({ firmId, asked, now }: { firmId: string; asked: string; now: string | null }): Promise<void> {
    const to = process.env.NAME_REVIEW_EMAIL;
    if (!to) return;
    await deliver({
      to, subject: 'A company name waits for your answer', title: 'A company name waits for your answer', log: `Waiting name of ${firmId}`,
      lines: [`Asked for: ${asked}`, now ? `The firm is called ${now} until you answer.` : 'This firm is new. Its client portal stays closed until you answer.', `Firm id: ${firmId}`],
      small: ['In the server’s Shell on Render, this lists all waiting names and shows how to approve or refuse one: npx tsx scripts/review-firm-names.ts'],
    });
  }

  /** For an account that exists but whose address was never confirmed. */
  async sendVerificationEmail(to: string, token: string): Promise<void> {
    await deliver({
      to, subject: 'Confirm your email', title: 'Confirm your email', log: 'Verification URL',
      lines: ['Open this link to confirm your address and use your account.'],
      button: { label: 'Confirm email', url: `${site()}/verify-email?token=${token}` },
      small: ['The link works for 24 hours, on any device.', 'If you did not ask for this, ignore it.'],
    });
  }

  /** `oneOfMany`: this address has an account in other firms too, and each gets its own letter. */
  async sendPasswordResetEmail(to: string, token: string, firm?: Firm, oneOfMany = false): Promise<void> {
    await deliver({
      to, firm, subject: 'Choose a new password', title: 'Choose a new password', log: 'Password Reset URL',
      lines: ['Open this link to choose a new password for your account.', ...(oneOfMany && firm ? [`This is for your account at ${firm.name}. Your other firms keep their own password.`] : [])],
      button: { label: 'Choose a new password', url: `${site()}/reset-password?token=${token}` },
      small: ['The link works for 15 minutes.', 'If you did not ask for this, ignore it. Your password stays the same.'],
    });
  }

  async sendPasswordChangedEmail(to: string, firm?: Firm): Promise<void> {
    const now = new Date();
    await deliver({
      to, firm, subject: 'Your password was changed', title: 'Your password was changed', log: `Password changed notice for ${to}`,
      lines: [`The password of your account was changed on ${day(now)} at ${time(now)} (India time).`, 'If that was not you, choose a new one now and tell your administrator.'],
      button: { label: 'Choose a new password', url: `${site()}/forgot-password` },
    });
  }

  /** The code stays out of the subject: a locked phone shows that to anyone. */
  async sendSignInCodeEmail(to: string, code: string, firm?: Firm): Promise<void> {
    await deliver({
      to, firm, subject: 'Your sign-in code', title: 'Your sign-in code', log: 'Sign-in code',
      lines: ['Type this code on the new device to finish signing in.'],
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
      small: ['The code works once, for 10 minutes.', 'Not signing in right now? Then someone knows your password. Do not share this code, and choose a new password.'],
    });
  }

  // acceptUrl holds the raw token: logged only where no mail key is set, never returned by the API once sent.
  async sendInvitationEmail(to: string, acceptUrl: string, roleName: string, expiresAt: Date, firm?: Firm): Promise<void> {
    const team = firm?.name ?? 'HPX Eigen';
    await deliver({
      to, firm, subject: `Join ${team}`, title: `Join ${team}`, log: 'Invitation URL',
      lines: [`You are invited to work with ${team} as ${roleName}.`],
      button: { label: 'Accept invitation', url: acceptUrl },
      small: [`The invitation ends on ${day(expiresAt)}.`, `If you do not know ${team}, ignore this email.`],
    });
  }

  async sendMandateUploadEmail(to: string, { clientName, mandateType, uploadUrl, expiresAt, firm }: MandateLetter): Promise<void> {
    await deliver({
      to, firm, forClient: true, subject: `${firm.name} needs your ${mandateType}`, title: `Please send your ${mandateType}`, log: 'Mandate upload URL',
      lines: [hello(clientName), `${firm.name} needs your signed ${mandateType} to continue with your file.`],
      button: { label: 'Upload the document', url: uploadUrl },
      small: uploadRules(expiresAt),
    });
  }

  async sendMandateRejectedEmail(to: string, { clientName, mandateType, reason, uploadUrl, expiresAt, firm }: MandateLetter & { reason: string }): Promise<void> {
    await deliver({
      to, firm, forClient: true, subject: `Please send your ${mandateType} again`, title: `Please send your ${mandateType} again`, log: 'Mandate upload URL',
      lines: [hello(clientName), `${firm.name} could not accept the ${mandateType} you sent.`, `Reason: ${reason}`],
      button: { label: 'Upload the document', url: uploadUrl },
      small: uploadRules(expiresAt),
    });
  }
}

export const emailService = new EmailService();
