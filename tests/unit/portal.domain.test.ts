import { DocCaseStatus } from '@prisma/client';
import {
  generateSessionToken,
  hashSessionToken,
  sessionExpiry,
  safeCompareDigits,
  samePhone,
  isPortalEligibleStatus,
  toClientDocStatus,
  progressStageFor,
  PORTAL_AUTH,
} from '../../src/domain/portal';
import { caseCodeOf, newCaseCode, phoneLast4, writeCaseNumber } from '../../src/domain/caseNumber';

describe('case number', () => {
  it.each([
    ['V4UB-7K3M-92QD', 'as printed'],
    ['HPX-7K3M-92QD', 'as printed before the firm chose its own letters'],
    ['v4ub 7k3m 92qd', 'small letters and spaces'],
    [' V4UB7K3M92QD ', 'no dashes'],
    ['7K3M-92QD', 'without the letters in front'],
    ['V4UB–7K3M–92QD', 'dashes from a word processor'],
    ['Ｖ４ＵＢ－７Ｋ３Ｍ－９２ＱＤ', 'full-width letters'],
    ['Case ID: V4UB-7K3M-92QD.', 'pasted with words around it'],
  ])('%s is file 7K3M92QD (%s)', (typed) => {
    expect(caseCodeOf(typed)).toBe('7K3M92QD');
  });

  // The ambiguous-glyph exclusion is a real requirement: clients read these aloud.
  it.each(['V4UB-I23M-92QD', 'V4UB-O23M-92QD', 'V4UB-023M-92QD', 'V4UB-123M-92QD', 'HPX-7K3M', '7K3M92Q', '', '--------', 'x'.repeat(5000), null, 12345678, ['V4UB-7K3M-92QD'], { length: 8 }])(
    'refuses %j', (typed) => {
      expect(caseCodeOf(typed)).toBeNull();
    });

  it('writes an ID the way it is printed', () => {
    expect(writeCaseNumber('V4UB', '7K3M92QD')).toBe('V4UB-7K3M-92QD');
  });

  it('makes codes that never contain I, O, 0 or 1 and do not repeat', () => {
    const codes = Array.from({ length: 2000 }, newCaseCode);
    expect(new Set(codes).size).toBe(2000);
    for (const code of codes) expect(caseCodeOf(`V4UB${code}`)).toBe(code);
  });
});

describe('portal session tokens', () => {
  it('generates a token with at least 32 bytes of entropy', () => {
    const token = generateSessionToken();
    expect(Buffer.from(token, 'base64url').length).toBe(PORTAL_AUTH.TOKEN_BYTES);
    expect(PORTAL_AUTH.TOKEN_BYTES).toBeGreaterThanOrEqual(32);
  });

  it('never repeats', () => {
    const tokens = new Set(Array.from({ length: 1000 }, () => generateSessionToken()));
    expect(tokens.size).toBe(1000);
  });

  it('hashes to a 64-char sha256 hex digest', () => {
    expect(hashSessionToken('abc')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hashes deterministically', () => {
    const t = generateSessionToken();
    expect(hashSessionToken(t)).toBe(hashSessionToken(t));
  });

  // The raw token must not be derivable from what is stored.
  it('produces a hash that differs from the token', () => {
    const t = generateSessionToken();
    expect(hashSessionToken(t)).not.toBe(t);
  });

  it('expires 15 minutes out', () => {
    const from = new Date('2026-08-01T10:00:00.000Z');
    expect(sessionExpiry(from).toISOString()).toBe('2026-08-01T10:15:00.000Z');
    expect(PORTAL_AUTH.SESSION_MINUTES).toBe(15);
  });
});

describe('safeCompareDigits', () => {
  it('matches identical digits', () => {
    expect(safeCompareDigits('3210', '3210')).toBe(true);
  });

  it('rejects different digits', () => {
    expect(safeCompareDigits('3210', '3211')).toBe(false);
  });

  // timingSafeEqual throws on length mismatch; hashing first must prevent that.
  it('rejects a length mismatch without throwing', () => {
    expect(() => safeCompareDigits('3210', '321')).not.toThrow();
    expect(safeCompareDigits('3210', '321')).toBe(false);
    expect(safeCompareDigits('', '3210')).toBe(false);
  });
});

describe('samePhone', () => {
  it.each([
    ['+919825022001', '98250 22001'], ['+919825022001', '098250-22001'], ['+919825022001', '0091 98250 22001'], ['+919825022001', '९८२५०२२००१'],
    ['98250 22001', '+91 98250 22001'], ['+45 20 12 34 56', '0045 20123456'], ['+677 12345', '00677 12345'],
  ])('%s is %s', (registered, typed) => expect(samePhone(registered, typed)).toBe(true));

  it.each<[unknown, unknown]>([
    ['+919825022001', '9825022002'], ['+919825022001', '2001'], ['+919825022001', '825022001'], ['+919825022001', ''], ['', ''], [null, null], ['', '0'],
    ['+677 12345', '12345'], ['+919825022001', 9825022001], ['+919825022001', ['+919825022001']], ['+919825022001', { contains: '9' }], ['+919825022001', '1'.repeat(500) + '9825022001'],
  ])('%s is not %s', (registered, typed) => expect(samePhone(registered, typed)).toBe(false));
});

// Override 11. CLOSED_NO_DOCS counts as closed: no activation may switch such a portal on again.
it('a file has a portal in every status but the closed ones', () => {
  expect(Object.values(DocCaseStatus).filter((status) => !isPortalEligibleStatus(status)).sort()).toEqual(['CANCELLED', 'CLOSED', 'CLOSED_NO_DOCS']);
});

// Override 15 — the client sees a 3-category abstraction of the 11 internal statuses;
// rejection reasons and internal verification judgements never leak (REJECTED folds into
// ACTION_REQUIRED with no reason). NOT_APPLICABLE/WAIVED convey nothing actionable → not delivered.
describe('client-facing document status (3 categories)', () => {
  it.each([
    ['REQUESTED', 'ACTION_REQUIRED'],
    ['PENDING_COLLECTION', 'ACTION_REQUIRED'],
    ['REJECTED', 'ACTION_REQUIRED'],
    ['RE_REQUESTED', 'ACTION_REQUIRED'],
    ['EXPIRED', 'ACTION_REQUIRED'],
    ['RECEIVED', 'AWAITING_REVIEW'],
    ['UNDER_VERIFICATION', 'AWAITING_REVIEW'],
    ['APPROVED', 'APPROVED'],
    ['MANAGER_APPROVED', 'APPROVED'],
  ])('%s → %s', (status, expected) => {
    expect(toClientDocStatus(status)).toBe(expected);
  });

  it.each(['NOT_APPLICABLE', 'WAIVED'])('%s → null (not delivered to the client)', (status) => {
    expect(toClientDocStatus(status)).toBeNull();
  });

  it('maps an unknown/future status to ACTION_REQUIRED (safe default, never crashes)', () => {
    expect(toClientDocStatus('SOME_FUTURE_STATUS')).toBe('ACTION_REQUIRED');
  });

  it('never surfaces REJECTED as its own client label', () => {
    expect(toClientDocStatus('REJECTED')).toBe('ACTION_REQUIRED');
  });
});

describe('progress stage mapping', () => {
  it.each([
    [DocCaseStatus.INCOMING, 'RECEIVED'],
    [DocCaseStatus.RETURNED, 'RECEIVED'],
    [DocCaseStatus.ACTIVE, 'IN_REVIEW'],
    [DocCaseStatus.DOCUMENTATION_READY, 'VERIFIED'],
    [DocCaseStatus.PENDING_PROCESS_REVIEW, 'PROCESSING'],
    [DocCaseStatus.RETURNED_TO_DOCUMENTATION, 'IN_REVIEW'],
    [DocCaseStatus.TRANSFERRED_TO_PROCESS, 'PROCESSING'],
    [DocCaseStatus.CLOSED, 'COMPLETED'],
  ])('%s → %s', (status, expected) => {
    expect(progressStageFor(status)).toBe(expected);
  });
});

it('enforces a 5-attempt / 30-minute lockout policy', () => {
  expect(PORTAL_AUTH.MAX_ATTEMPTS).toBe(5);
  expect(PORTAL_AUTH.LOCKOUT_MINUTES).toBe(30);
});
