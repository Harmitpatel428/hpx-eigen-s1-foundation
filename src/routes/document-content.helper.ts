import { Response } from 'express';
import { AppException, ResourceNotFoundError, ExternalServiceUnavailableError } from '../types/exceptions';
import { DOCUMENT_POLICY } from '../domain/document-upload';

/**
 * Shared serve-time logic for the authenticated document-content endpoints
 * (documentation files and mandate uploads). One copy, two routers.
 *
 * The invariant these helpers exist to protect: possession of a URL grants nothing. Authorization
 * is the route's job; this module only makes sure that once a request IS authorized, the bytes
 * leave with headers that cannot be turned against the app origin.
 */

/** One safe filename segment: map every character illegal in a Windows filename
 *  (/ \ : * ? " < > |) to '_', the same set sanitizeFileName() applies to storage keys. The colon is
 *  not cosmetic: PowerShell's Expand-Archive throws "The given path's format is not supported" and aborts
 *  the WHOLE archive, so one odd originalFilename would break the download for every file in the case.
 *  Then strip control chars (CR/LF included \u2014 header-injection defence), collapse whitespace, reject a
 *  dot-only name (".", ".."), fall back if empty. A real filename and its extension pass through untouched. */
export function safeSegment(s: string, fallback: string): string {
  const cleaned = String(s ?? '').replace(/[/\\:*?"<>|]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+$/, '');
  return cleaned || fallback;
}

/**
 * Percent-encode for an RFC 5987 ext-value. encodeURIComponent leaves ! ' ( ) * unescaped, and
 * ' ( ) * are NOT attr-char, so a strict parser would mis-read the filename* value.
 *
 * Exported for direct unit testing: safeSegment() already turns `*` into `_`, so a route-level
 * test could never observe `*` reaching this function.
 */
export function rfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** RFC 6266 + RFC 5987 Content-Disposition. safeSegment removes CR/LF, quotes and path separators;
 *  the ASCII fold is for the `filename=` fallback, since an HTTP quoted-string is ASCII-only. */
export function contentDisposition(kind: 'inline' | 'attachment', fileName: string): string {
  const clean = safeSegment(fileName, 'document');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${rfc5987(clean)}`;
}

/**
 * Serve-time type decision. A stored mimeType is CLIENT-DECLARED at upload \u2014 the presigned PUT binds
 * ContentLength only, not ContentType (tests/unit/storage-presign.test.ts) \u2014 so it NEVER decides inline
 * rendering. Only this closed set renders in the browser; everything else downloads, and an
 * unrecognised type is not echoed back at all.
 *
 * text/html and image/svg+xml are absent by construction (and absent from
 * DOCUMENT_POLICY.ALLOWED_CONTENT_TYPES, so they cannot be stored either) \u2014 an inline HTML or SVG blob
 * on the authenticated app origin would be same-origin script execution. X-Content-Type-Options:
 * nosniff, already global in src/app.ts, stops a browser sniffing its way to one.
 *
 * Of the 9 types the upload policy accepts, only pdf/jpeg/png are inline-eligible today;
 * gif/webp/plain cost nothing and are the right default if the upload allowlist ever widens.
 */
const INLINE_CONTENT_TYPES = new Set<string>([
  'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain',
]);

/** The MIME essence: parameters stripped, trimmed, lowercased. A parameter must not smuggle a type
 *  past the whitelist, and "Application/PDF" must match. */
export function mimeEssence(v: string | null | undefined): string {
  return String(v ?? '').split(';')[0].trim().toLowerCase();
}

export function serveType(mimeType: string): { contentType: string; disposition: 'inline' | 'attachment' } {
  const essence = mimeEssence(mimeType);
  if (INLINE_CONTENT_TYPES.has(essence)) {
    // Without an explicit charset a browser sniffs the encoding of a text/plain body, and a
    // UTF-16-with-BOM payload can render as mojibake. Every other inline type is binary.
    return {
      contentType: essence === 'text/plain' ? 'text/plain; charset=utf-8' : essence,
      disposition: 'inline',
    };
  }
  return {
    // Never echo an unrecognised stored string into a Content-Type header.
    contentType: DOCUMENT_POLICY.ALLOWED_CONTENT_TYPES.includes(essence) ? essence : 'application/octet-stream',
    disposition: 'attachment',
  };
}

/**
 * Forward ONLY a single well-formed byte range. Anything else \u2014 multi-range, a foreign unit
 * (items=\u2026), trailing junk, whitespace, an empty spec \u2014 is STRIPPED, and the request becomes a plain
 * 200 full-body read (RFC 9110 \u00a714.2 permits ignoring a Range the server won't honour; \u00a715.3.7 makes
 * multipart/byteranges optional).
 *
 * This is a SYNTAX gate, not satisfiability: whether the range FITS is still R2's call, which
 * answers 206 or throws InvalidRange. Deliberately our decision rather than a bet on R2's parser
 * being lenient in exactly the same way.
 */
const SINGLE_BYTE_RANGE = /^bytes=(\d+-\d*|-\d+)$/;

export function singleByteRange(raw: string | string[] | undefined): string | undefined {
  return typeof raw === 'string' && SINGLE_BYTE_RANGE.test(raw) ? raw : undefined;
}

const isUnsatisfiableRangeErr = (e: { name?: string; $metadata?: { httpStatusCode?: number } }) =>
  e?.name === 'InvalidRange' || e?.$metadata?.httpStatusCode === 416;

const isMissingErr = (e: { name?: string; $metadata?: { httpStatusCode?: number } }) =>
  e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;

export function isUnsatisfiableRange(err: unknown): boolean {
  return isUnsatisfiableRangeErr(err as { name?: string; $metadata?: { httpStatusCode?: number } });
}

/**
 * 404 for an absent object; everything else 503. 416 is NOT handled here \u2014 it needs the row's
 * sizeBytes for its Content-Range, so it is answered at the call site before this is reached.
 * A missing key reads as the generic not-found message, never "key absent from bucket".
 */
export function mapR2Error(err: unknown): AppException {
  if (err instanceof AppException) return err; // ConfigurationError keeps its own 503
  return isMissingErr(err as { name?: string; $metadata?: { httpStatusCode?: number } })
    ? new ResourceNotFoundError()
    : new ExternalServiceUnavailableError();
}

/**
 * Grant-window dedupe, shared by the audit trail and the rate limiter.
 *
 * AuditService.log() takes a per-tenant advisory lock (pg_advisory_xact_lock(hashtext(tenantId)))
 * inside a 15s transaction. A PDF viewer issues dozens of 206 Range requests per open, so auditing
 * every one would serialize a tenant's ENTIRE audit chain behind document reads and could time out
 * unrelated writes. Returns true only on the first touch of a key within the window: one audit row
 * and one rate-limit count per document-open.
 *
 * Denials and failures are NEVER routed through here \u2014 only grants.
 *
 * ponytail: per-process Map, so N app instances yield up to N grant rows per window; bounded and
 * swept so a long-lived process cannot leak. Move to the database if cross-instance exactness is ever needed.
 */
const GRANT_WINDOW_MS = 60_000;
const GRANT_MAX_ENTRIES = 5_000;
const grantSeen = new Map<string, number>();

export function consumeGrantWindow(key: string, now: number = Date.now()): boolean {
  const seen = grantSeen.get(key);
  if (seen !== undefined && now - seen < GRANT_WINDOW_MS) return false;

  // Sweep expired entries, then bound by insertion order (Map preserves it) so a flood of
  // distinct keys cannot grow this without limit.
  if (grantSeen.size >= GRANT_MAX_ENTRIES) {
    for (const [k, t] of grantSeen) {
      if (now - t >= GRANT_WINDOW_MS) grantSeen.delete(k);
    }
    while (grantSeen.size >= GRANT_MAX_ENTRIES) {
      const oldest = grantSeen.keys().next();
      if (oldest.done) break;
      grantSeen.delete(oldest.value);
    }
  }
  grantSeen.set(key, now);
  return true;
}

/**
 * Read-only twin of consumeGrantWindow: true when `key` already has a recorded GRANT inside the current
 * window. Never marks. The content route peeks first and marks only after a SUCCESSFUL read — marking
 * up front let a refused (429) or failed (416/503) open consume the window, so its retry skipped both
 * the rate limiter and the GRANTED audit.
 */
export function grantWindowOpen(key: string, now: number = Date.now()): boolean {
  const seen = grantSeen.get(key);
  return seen !== undefined && now - seen < GRANT_WINDOW_MS;
}

/** Test seam: reset the dedupe window between cases. */
export function __resetGrantWindow(): void {
  grantSeen.clear();
}

/** Audit outcomes. Distinguishing these lets the trail answer "was this refused, or did storage
 *  fail?" \u2014 404 deliberately looks identical to the caller but is distinguishable here. */
export const CONTENT_OUTCOME = {
  GRANTED: 'GRANTED',
  DENIED_PERMISSION: 'DENIED_PERMISSION',
  DENIED_SCOPE: 'DENIED_SCOPE',
  RANGE_UNSATISFIABLE: 'RANGE_UNSATISFIABLE',
  STORAGE_MISSING: 'STORAGE_MISSING',
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
} as const;

/**
 * Headers shared by HEAD and GET. Cache-Control: private, no-store keeps a tenant's document out of
 * every shared cache and off disk.
 *
 * X-Content-Type-Options, Referrer-Policy, X-Frame-Options and HSTS are NOT set here \u2014 src/app.ts
 * already sets them globally. Access-Control-Expose-Headers IS required: dev is cross-origin and the
 * viewer reads the filename back off the response.
 */
export function setServeHeaders(
  res: Response,
  doc: { originalFilename: string; mimeType: string },
  etag?: string,
): void {
  const { contentType, disposition } = serveType(doc.mimeType);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', contentDisposition(disposition, doc.originalFilename));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  if (etag) res.setHeader('ETag', etag);
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Range, Accept-Ranges, ETag');
}
