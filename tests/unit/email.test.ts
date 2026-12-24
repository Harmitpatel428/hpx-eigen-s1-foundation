/** What really leaves for the mail service: only the network is replaced. */
import { EmailService } from '../../src/services/email.service';
import type { Firm } from '../../src/services/firm.service';

const V4UB: Firm = {
  id: '00000000-0000-4000-8000-000000000001', name: 'V4UB Solutions', color: '#1F4E5F', logoUrl: null, casePrefix: 'V4UB', portalUrl: '/p/v4ub',
  held: false, pendingName: null, closed: false, contact: { email: 'office@v4ub.test', phone: '+919825010001', address: '12 MG Road, Pune' },
  portal: { open: true, showExpected: true, showDocuments: true, showUpdates: true, welcome: null, language: 'en' },
};
const expiresAt = new Date('2026-12-31T20:00:00Z'); // already 1 January in India
const mandate = { clientName: 'Asha', mandateType: 'Engagement letter', uploadUrl: 'https://x.test/mandate/upload?token=t0k', expiresAt };

type Sent = { from: string; to: string; subject: string; html: string; text: string; reply_to?: string };
let sent: Sent[];
let answer: () => Promise<Response>;
const mail = new EmailService();
const realFetch = globalThis.fetch;
const saved = { key: process.env.RESEND_API_KEY, url: process.env.FRONTEND_URL, from: process.env.MAIL_FROM };

beforeEach(() => {
  process.env.RESEND_API_KEY = 're_test'; process.env.FRONTEND_URL = 'https://site.test';
  sent = [];
  answer = async () => new Response(JSON.stringify({ id: 'm1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => { sent.push(JSON.parse(init.body)); return answer(); }) as never;
});
afterEach(() => {
  globalThis.fetch = realFetch; jest.useRealTimers();
  for (const [name, value] of [['RESEND_API_KEY', saved.key], ['FRONTEND_URL', saved.url], ['MAIL_FROM', saved.from]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

const letters: [string, (firm: Firm) => Promise<void>][] = [
  ['the mandate request', (firm) => mail.sendMandateUploadEmail('asha@client.test', { ...mandate, firm })],
  ['the mandate refusal', (firm) => mail.sendMandateRejectedEmail('asha@client.test', { ...mandate, reason: 'The signature is missing.', firm })],
];

describe('letters to a firm’s clients', () => {
  it.each(letters)('%s shows the firm and nothing of HPX, and an answer reaches the firm', async (_what, send) => {
    await send(V4UB);
    const [m] = sent;
    expect(m.from).toBe('"V4UB Solutions" <noreply@hpxeigen.com>');
    expect(m.reply_to).toBe('office@v4ub.test');
    expect(`${m.subject} ${m.html} ${m.text}`).not.toMatch(/hpx|eigen/i);
    for (const body of [m.html, m.text]) {
      expect(body).toContain('V4UB Solutions');
      expect(body).toContain('+91 98250 10001');
      expect(body).toContain('01/01/2027');
      expect(body).toContain('https://x.test/mandate/upload?token=t0k');
    }
  });

  it.each(letters)('%s turns nothing that people typed into markup or a second header', async (_what, send) => {
    const evil = { ...V4UB, name: 'A" <x@evil.test>\r\nBcc: all@evil.test\n<script>alert(1)</script>', contact: { email: null, phone: null, address: '<img src=x>' } };
    mandate.clientName = '<img src=x onerror=alert(1)>'; mandate.mandateType = 'Letter\r\nBcc: all@evil.test <b>';
    await send(evil);
    mandate.clientName = 'Asha'; mandate.mandateType = 'Engagement letter';
    const [m] = sent;
    expect(m.html).not.toMatch(/<script|<img|<b>/);
    expect(m.from).toMatch(/^"[^"<>\r\n]+" <noreply@hpxeigen\.com>$/);
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.reply_to).toBeUndefined();
  });

  it('show an uploaded logo with the firm’s name for programs that block pictures', async () => {
    await letters[0][1]({ ...V4UB, logoUrl: '/api/v1/portal/logo/abc' });
    expect(sent[0].html).toMatch(/<img src="https:\/\/site\.test\/api\/v1\/portal\/logo\/abc"[^>]* alt="V4UB Solutions"/);
  });

  it('use the sending address the owner sets', async () => {
    process.env.MAIL_FROM = 'post@clientfiles.test';
    await letters[0][1](V4UB);
    expect(sent[0].from).toBe('"V4UB Solutions" <post@clientfiles.test>');
  });
});

describe('letters to staff', () => {
  it('an invitation leads with the firm and says who runs the software in one small line', async () => {
    await mail.sendInvitationEmail('ravi@v4ub.test', 'https://site.test/accept-invite?token=abc', 'Sales Manager', expiresAt, V4UB);
    const [m] = sent;
    expect(m.from).toBe('"V4UB Solutions" <noreply@hpxeigen.com>');
    expect(m.subject).toBe('Join V4UB Solutions');
    expect(m.text).toContain('Sales Manager');
    expect(m.text).toContain('01/01/2027');
    expect(m.text.match(/HPX Eigen/g)).toHaveLength(1);
  });

  it('a password reset leads to the reset page, with the time it really has', async () => {
    await mail.sendPasswordResetEmail('ravi@v4ub.test', 't0k', V4UB);
    expect(sent[0].text).toContain('https://site.test/reset-password?token=t0k');
    expect(sent[0].text).toContain('15 minutes');
  });

  it('a firm whose name waits for a review never appears as a sender', async () => {
    await mail.sendPasswordResetEmail('x@bank.test', 't0k', { ...V4UB, name: 'State Bank of India', held: true });
    expect(JSON.stringify(sent[0])).not.toContain('State Bank');
    expect(sent[0].from).toBe('"HPX Eigen" <noreply@hpxeigen.com>');
  });
});

describe('sign-up', () => {
  it('the confirmation holds a link and nothing a stranger could have typed', async () => {
    await mail.sendSignupEmail('new@firm.test', 't0k');
    expect(sent[0].text).toContain('https://site.test/verify-email?token=t0k');
    expect(sent[0].text).toContain('24 hours');
    expect(sent[0].from).toBe('"HPX Eigen" <noreply@hpxeigen.com>');
    expect(mail.sendSignupEmail).toHaveLength(2); // an address and a token: no way to hand it a name
  });

  it('someone who already has an account gets a letter that says so, instead of a second account', async () => {
    await mail.sendAccountExistsEmail('old@firm.test');
    expect(sent[0].text).toContain('https://site.test/login');
    expect(sent[0].text).toMatch(/already/);
  });
});

describe('when a mail does not go out, the caller hears about it', () => {
  it('refused by the mail service', async () => {
    answer = async () => new Response(JSON.stringify({ name: 'validation_error', message: 'domain is not verified', statusCode: 403 }), { status: 403, headers: { 'content-type': 'application/json' } });
    await expect(mail.sendSignupEmail('new@firm.test', 't0k')).rejects.toThrow(/domain is not verified/);
  });

  it('the network is down', async () => {
    answer = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
    await expect(mail.sendSignupEmail('new@firm.test', 't0k')).rejects.toThrow();
  });

  it('the mail service does not answer within 5 seconds', async () => {
    jest.useFakeTimers();
    answer = () => new Promise(() => {});
    const waiting = expect(mail.sendSignupEmail('new@firm.test', 't0k')).rejects.toThrow(/5 seconds/);
    await jest.advanceTimersByTimeAsync(5000);
    await waiting;
  });
});
