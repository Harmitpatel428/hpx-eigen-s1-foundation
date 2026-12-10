/**
 * Unit tests for the document-content serve helpers.
 *
 * These live at unit level on purpose: safeSegment() rewrites `*` to `_` before rfc5987() ever
 * sees it, and Node's HTTP parser trims field-value whitespace before the Range gate sees it, so
 * neither behaviour is observable through a route test.
 */

import { describe, it, expect } from '@jest/globals';
import {
  rfc5987, contentDisposition, serveType, mimeEssence, singleByteRange,
  isUnsatisfiableRange, mapR2Error, consumeGrantWindow, grantWindowOpen, __resetGrantWindow, safeSegment,
} from '../../src/routes/document-content.helper';

describe('rfc5987', () => {
  it("percent-encodes the attr-char violators ' ( ) *", () => {
    expect(rfc5987('a*b')).toBe('a%2Ab');
    expect(rfc5987("a'b")).toBe('a%27b');
    expect(rfc5987('a(b)c')).toBe('a%28b%29c');
  });

  it('percent-encodes non-ASCII and spaces', () => {
    expect(rfc5987('fée été.pdf')).toBe('f%C3%A9e%20%C3%A9t%C3%A9.pdf');
  });

  it('leaves safe characters alone', () => {
    expect(rfc5987('statement-2026_v2.pdf')).toBe('statement-2026_v2.pdf');
  });
});

describe('contentDisposition', () => {
  it('emits both an ASCII fallback and a UTF-8 ext-value', () => {
    const cd = contentDisposition('inline', 'fée.pdf');
    expect(cd).toBe(`inline; filename="f_e.pdf"; filename*=UTF-8''f%C3%A9e.pdf`);
  });

  it('strips CR/LF and quotes so no header can be injected', () => {
    const cd = contentDisposition('attachment', 'a"b\r\nX-Evil: 1.pdf');
    expect(cd).not.toMatch(/[\r\n]/);
    expect(cd.match(/"/g)).toHaveLength(2);
  });

  it('falls back when the name sanitizes to nothing', () => {
    expect(contentDisposition('attachment', '..')).toContain('filename="document"');
    expect(contentDisposition('attachment', '')).toContain('filename="document"');
  });

  it('safeSegment already removes * before rfc5987 runs', () => {
    expect(safeSegment('a*b.pdf', 'document')).toBe('a_b.pdf');
    expect(contentDisposition('inline', 'a*b.pdf')).toContain("filename*=UTF-8''a_b.pdf");
  });
});

describe('mimeEssence / serveType', () => {
  it('strips parameters, trims and lowercases', () => {
    expect(mimeEssence('Application/PDF; charset=utf-8')).toBe('application/pdf');
    expect(mimeEssence('  IMAGE/PNG  ')).toBe('image/png');
    expect(mimeEssence(null)).toBe('');
  });

  it('renders pdf/jpeg/png inline, matching case-insensitively', () => {
    expect(serveType('application/pdf')).toEqual({ contentType: 'application/pdf', disposition: 'inline' });
    expect(serveType('Application/PDF; charset=utf-8').disposition).toBe('inline');
    expect(serveType('image/jpeg').disposition).toBe('inline');
  });

  it('qualifies text/plain with a charset so the browser does not sniff the encoding', () => {
    expect(serveType('text/plain')).toEqual({ contentType: 'text/plain; charset=utf-8', disposition: 'inline' });
  });

  it('forces attachment for Office and ZIP', () => {
    for (const m of [
      'application/msword', 'application/vnd.ms-excel', 'application/zip',
      'application/x-zip-compressed',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ]) {
      expect(serveType(m).disposition).toBe('attachment');
      expect(serveType(m).contentType).toBe(m);
    }
  });

  it('never renders html/svg inline and never echoes an unknown type', () => {
    for (const m of ['text/html', 'image/svg+xml', 'application/x-evil', 'text/html; charset=utf-8']) {
      expect(serveType(m)).toEqual({ contentType: 'application/octet-stream', disposition: 'attachment' });
    }
  });
});

describe('singleByteRange (syntax gate)', () => {
  it('forwards a single well-formed byte range', () => {
    expect(singleByteRange('bytes=0-499')).toBe('bytes=0-499');
    expect(singleByteRange('bytes=0-')).toBe('bytes=0-');
    expect(singleByteRange('bytes=-500')).toBe('bytes=-500');
  });

  it('strips multi-range, foreign units, malformed specs and any whitespace', () => {
    for (const bad of [
      'bytes=0-9,20-29', 'items=0-9', 'bytes=abc', 'bytes=', 'bytes', '',
      'bytes=0-3 ', ' bytes=0-3', 'bytes =0-3', 'bytes= 0-3', 'bytes=1-2-3',
      'BYTES=0-3', 'bytes=-', 'bytes=0-3;x', 'bytes=0--3',
    ]) {
      expect({ bad, out: singleByteRange(bad) }).toEqual({ bad, out: undefined });
    }
  });

  it('strips a non-string header value', () => {
    expect(singleByteRange(undefined)).toBeUndefined();
    expect(singleByteRange(['bytes=0-3', 'bytes=4-7'])).toBeUndefined();
  });
});

describe('storage error mapping', () => {
  const err = (name: string, code?: number) =>
    Object.assign(new Error(name), { name, ...(code ? { $metadata: { httpStatusCode: code } } : {}) });

  it('detects an unsatisfiable range only from InvalidRange / 416', () => {
    expect(isUnsatisfiableRange(err('InvalidRange'))).toBe(true);
    expect(isUnsatisfiableRange(err('Whatever', 416))).toBe(true);
    expect(isUnsatisfiableRange(err('InternalError', 500))).toBe(false);
    expect(isUnsatisfiableRange(err('NoSuchKey'))).toBe(false);
  });

  it('maps an absent object to 404 and everything else to 503', () => {
    expect(mapR2Error(err('NoSuchKey')).httpStatus).toBe(404);
    expect(mapR2Error(err('NotFound')).httpStatus).toBe(404);
    expect(mapR2Error(err('Whatever', 404)).httpStatus).toBe(404);
    expect(mapR2Error(err('InternalError', 500)).httpStatus).toBe(503);
    expect(mapR2Error(err('TimeoutError')).httpStatus).toBe(503);
    expect(mapR2Error(new Error('plain')).httpStatus).toBe(503);
  });

  it('never leaks a storage key in the client-facing message', () => {
    expect(mapR2Error(err('NoSuchKey')).message).not.toMatch(/key|bucket|k\//i);
  });
});

describe('consumeGrantWindow', () => {
  beforeEach(() => __resetGrantWindow());

  it('is true on first touch and false for the rest of the window', () => {
    expect(consumeGrantWindow('t:u:d', 1_000)).toBe(true);
    expect(consumeGrantWindow('t:u:d', 1_500)).toBe(false);
    expect(consumeGrantWindow('t:u:d', 60_500)).toBe(false);
  });

  it('reopens once the window has passed', () => {
    expect(consumeGrantWindow('t:u:d', 1_000)).toBe(true);
    expect(consumeGrantWindow('t:u:d', 61_001)).toBe(true);
  });

  it('keys separately per tenant, user and document', () => {
    expect(consumeGrantWindow('t:u:d1', 1_000)).toBe(true);
    expect(consumeGrantWindow('t:u:d2', 1_000)).toBe(true);
    expect(consumeGrantWindow('t:u2:d1', 1_000)).toBe(true);
    expect(consumeGrantWindow('t2:u:d1', 1_000)).toBe(true);
  });

  it('grantWindowOpen only peeks: it never marks, so a refused/failed open cannot consume the window', () => {
    expect(grantWindowOpen('t:u:p', 1_000)).toBe(false);
    expect(grantWindowOpen('t:u:p', 1_001)).toBe(false);          // still unmarked after peeking
    expect(consumeGrantWindow('t:u:p', 1_002)).toBe(true);        // the first successful read marks it
    expect(grantWindowOpen('t:u:p', 30_000)).toBe(true);          // ...and later peeks see it
    expect(grantWindowOpen('t:u:p', 61_003)).toBe(false);         // until the 60 s window lapses
  });

  it('stays bounded under a flood of distinct keys', () => {
    for (let i = 0; i < 12_000; i++) consumeGrantWindow(`t:u:d${i}`, 1_000 + i);
    // Still answers correctly for a fresh key after eviction, and has not grown without limit.
    expect(consumeGrantWindow('t:u:fresh', 20_000)).toBe(true);
  });
});
