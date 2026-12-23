import { Router, Request, Response, NextFunction } from 'express';
import { pipeline } from 'stream/promises';
import archiver from 'archiver';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import type { DocumentService } from '../services/document.service';
import { checkDocumentContentAttempts } from '../services/auth/RateLimitService';
import { storageService } from '../services/storage.service';
import { AppException, ResourceNotFoundError, ValidationError } from '../types/exceptions';
import { logger } from '../utils/logger';
import {
  singleByteRange,
  isUnsatisfiableRange,
  mapR2Error,
  setServeHeaders,
  consumeGrantWindow,
  grantWindowOpen,
  CONTENT_OUTCOME,
  contentDisposition,
  safeSegment,
} from './document-content.helper';

type ContentRow = Awaited<ReturnType<DocumentService['getForContent']>>;

/**
 * HEAD and GET `/files/:id/content` on `router`: the one way document bytes leave the server.
 * Documentation and Process each mount it with their own permission and their own `load`, which
 * must throw ResourceNotFoundError for any file the caller may not see.
 */
export function mountDocumentContent(
  router: Router,
  docFiles: DocumentService,
  permission: string,
  load: (ctx: { tenantId: string; userId: string }, req: Request) => Promise<ContentRow>,
): void {
  const auditCtx = (req: Request) => {
    const ua = req.headers['user-agent'];
    return { actorIp: req.ip, actorUserAgent: Array.isArray(ua) ? ua[0] : ua };
  };

  /** Record a refused or failed content read. NEVER deduped — a denial is the thing you most need
   *  to see repeated. The caller still receives the uniform 404/403; only the trail distinguishes. */
  const auditDenial = async (
    ctx: { tenantId: string; userId: string }, req: Request, err: unknown,
  ): Promise<void> => {
    const status = err instanceof AppException ? err.httpStatus : 500;
    const outcome =
      status === 403 ? CONTENT_OUTCOME.DENIED_PERMISSION
      : status === 404 ? CONTENT_OUTCOME.DENIED_SCOPE
      : status === 503 ? CONTENT_OUTCOME.STORAGE_UNAVAILABLE
      : null;
    if (!outcome) return; // 400 (bad uuid) / 429 are not access decisions
    await docFiles.auditContentRead(ctx, req.params.id, outcome, { ...auditCtx(req), status });
  };

  /** HEAD …/files/:id/content — metadata only, via HeadObjectCommand.
   *  MUST be registered BEFORE the GET below: router/lib/route.js answers HEAD from a GET-only
   *  route, which would pull the WHOLE body out of R2 for Node to discard — full egress for a
   *  header read. Runs the identical authenticate → tenant → ACL pipeline and audits on the same
   *  dedupe key as GET. A Range on HEAD is ignored (RFC 9110 permits it): no Content-Range, no 206. */
  router.head('/files/:id/content', authMiddleware, permissionMiddleware(permission),
    async (req: Request, res: Response, next: NextFunction) => {
      const { tenantId, userId } = (req as AuthenticatedRequest).user;
      const ctx = { tenantId, userId };
      try {
        const doc = await load(ctx, req);
        const head = await storageService.headObject(doc.storageKey).catch((err) => { throw mapR2Error(err); });
        if (!head.exists) {
          await docFiles.auditContentRead(ctx, req.params.id, CONTENT_OUTCOME.STORAGE_MISSING, auditCtx(req)).catch(() => {});
          throw new ResourceNotFoundError();
        }
        if (consumeGrantWindow(`${tenantId}:${userId}:${req.params.id}`)) {
          await docFiles.auditContentRead(ctx, req.params.id, CONTENT_OUTCOME.GRANTED, { ...auditCtx(req), method: 'HEAD' }).catch(() => {});
        }
        setServeHeaders(res, doc, head.etag);
        res.setHeader('Content-Length', String(head.contentLength ?? doc.sizeBytes));
        res.status(200).end();
      } catch (err) {
        await auditDenial(ctx, req, err).catch(() => {});
        next(err);
      }
    }
  );

  /** GET …/files/:id/content — stream one stored document.
   *  Nothing is buffered: the R2 Readable goes straight to the
   *  socket under stream.pipeline, which propagates backpressure and owns teardown in both
   *  directions (plain .pipe() would unpipe on client abort and leak the upstream R2 socket). */
  router.get('/files/:id/content', authMiddleware, permissionMiddleware(permission),
    async (req: Request, res: Response, next: NextFunction) => {
      const { tenantId, userId } = (req as AuthenticatedRequest).user;
      const ctx = { tenantId, userId };

      // ── Phase 1: everything that may still answer with JSON. No byte written yet. ──
      let doc: ContentRow;
      let obj: Awaited<ReturnType<typeof storageService.getObject>>;
      try {
        doc = await load(ctx, req);

        const range = singleByteRange(req.headers.range);

        // Count document-OPENS, not requests: a Range storm must not 429 a legitimate viewer. Same
        // key as the audit dedupe, so the two can never disagree about what "one view" is.
        // PEEK only — the window is marked further down, once the read has SUCCEEDED. Marking it here
        // let a refused (429) or failed (416/503) open consume the window, so the retry inside 60 s
        // skipped both the limiter and the GRANTED audit: unlimited, unaudited opens in two requests.
        const grantKey = `${tenantId}:${userId}:${req.params.id}`;
        const alreadyGranted = grantWindowOpen(grantKey);

        // The limiter's round trip and the R2 read run CONCURRENTLY: awaited back-to-back they put
        // the limiter in front of the first byte on every first open (measured in prod). Its verdict
        // is still settled BEFORE a single header is written, and it still wins over any storage
        // outcome, so an over-limit open is refused with 429 and no bytes — same as before.
        const [limit, read] = await Promise.allSettled([
          alreadyGranted ? Promise.resolve() : checkDocumentContentAttempts(userId, tenantId, req.ip ?? 'unknown'),
          storageService.getObject(doc.storageKey, range),
        ]);
        if (limit.status === 'rejected') {
          if (read.status === 'fulfilled') read.value.body.destroy(); // opened for nothing: release the R2 socket
          throw limit.reason;
        }

        try {
          if (read.status === 'rejected') throw read.reason;
          obj = read.value;
        } catch (err) {
          // Syntactically valid but unsatisfiable. MUST precede mapR2Error, which has no 416
          // branch. sizeBytes comes from the row already loaded — no extra R2 call.
          if (isUnsatisfiableRange(err)) {
            await docFiles.auditContentRead(ctx, req.params.id, CONTENT_OUTCOME.RANGE_UNSATISFIABLE,
              { ...auditCtx(req), range }).catch(() => {});
            // No body, so no Content-Type and no Content-Disposition — but Cache-Control still
            // applies: Content-Range discloses the exact object size, and without this the
            // framework default (public, max-age=0, must-revalidate) lets a shared cache keep it.
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Range', `bytes */${doc.sizeBytes ?? '*'}`);
            res.status(416).end();
            return;
          }
          throw mapR2Error(err);
        }

        // The read succeeded: NOW mark the window, atomically (only one of several racing first opens
        // gets `true`), and audit the grant — fired HERE, before any "client gone?" early return
        // below, but NOT awaited. Awaited, AuditService.log (a transaction holding a per-tenant
        // advisory lock) held back the first byte of every first open by ~0.66 s (measured in prod).
        // Firing it only once headers went out would let a client abort the first open (window
        // consumed, no row), re-open inside the window, and get the bytes deduped out of the audit
        // trail. So: a consumed window ALWAYS has a GRANTED row behind it. A failure is logged, not
        // swallowed. Denial, 416 and HEAD audits are unchanged.
        const firstTouch = consumeGrantWindow(grantKey);
        if (firstTouch) {
          docFiles.auditContentRead(ctx, req.params.id, CONTENT_OUTCOME.GRANTED, { ...auditCtx(req), ranged: !!range })
            .catch((e) => logger.warn({ documentId: req.params.id, err: (e as Error).message }, 'Content grant audit failed'));
        }
      } catch (err) {
        await auditDenial(ctx, req, err).catch(() => {});
        next(err);
        return;
      }

      // ── Phase 2: headers + body. obj.body is live but unowned until pipeline() takes it. ──
      try {
        if (res.destroyed || res.writableEnded) { obj.body.destroy(); return; }
        res.once('close', () => { if (!res.writableFinished) obj.body.destroy(); });

        setServeHeaders(res, doc, obj.etag);
        if (obj.contentLength !== undefined) res.setHeader('Content-Length', String(obj.contentLength));
        if (obj.contentRange) res.setHeader('Content-Range', obj.contentRange);
        res.status(obj.contentRange ? 206 : 200);

        await pipeline(obj.body, res);
      } catch (err) {
        // Never leave the R2 stream alive. destroy() is idempotent, so calling it after pipeline
        // has already torn down is harmless.
        obj.body.destroy();

        // Nothing flushed yet? A clean JSON error is still possible, and silently truncating an
        // empty response would hand the client an unexplained zero-length 200. Reachable: a
        // setHeader rejection happens before the first byte. Only once headers are out is
        // destroy-and-truncate the only option (app.ts's handler would throw ERR_HTTP_HEADERS_SENT).
        if (!res.headersSent) { next(err); return; }

        const code = (err as { code?: string }).code;
        if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'ERR_STREAM_DESTROYED') {
          logger.error({ documentId: req.params.id, err: (err as Error).message }, 'Document content stream failed');
        }
      }
    }
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Dedupe a filename within a set by inserting " (n)" before the extension; tracks lowercased names. */
function dedupeName(used: Set<string>, name: string): string {
  const take = (n: string) => { used.add(n.toLowerCase()); return n; };
  if (!used.has(name.toLowerCase())) return take(name);
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (used.has(`${base} (${n})${ext}`.toLowerCase())) n++;
  return take(`${base} (${n})${ext}`);
}

/**
 * GET `/cases/:caseId/documents/download-all` on `router`: a case's documents as one streamed ZIP,
 * never buffered or staged to disk. `load` is the one authorization point, as in mountDocumentContent.
 */
export function mountDownloadAll(
  router: Router,
  docFiles: DocumentService,
  permission: string,
  load: (ctx: { tenantId: string; userId: string }, req: Request) => ReturnType<DocumentService['listCaseDocumentsForDownload']>,
): void {
  router.get('/cases/:caseId/documents/download-all', authMiddleware, permissionMiddleware(permission),
    async (req: Request, res: Response, next: NextFunction) => {
      const { tenantId, userId } = (req as AuthenticatedRequest).user;
      const caseId = req.params.caseId;
      const ctx = { tenantId, userId };
      try {
        if (!UUID_RE.test(caseId)) throw new ValidationError('Invalid case id.');
        // Preflight ALL validation before a byte is sent: case within tenant/scope (404 if not), ≥1 doc (else 409).
        const { company, documents } = await load(ctx, req);
        if (documents.length === 0) {
          res.status(409).json({ code: 'NO_DOCUMENTS', message: 'This case has no documents to download.' });
          return;
        }

        const folder = safeSegment(company, 'Documents');
        const totalBytes = documents.reduce((n, d) => n + (d.sizeBytes || 0), 0);
        await docFiles.auditDownloadAll(ctx, caseId, 'started', { count: documents.length, totalBytes });

        // Headers before the first byte. X-Total-Bytes drives the client's determinate progress.
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', contentDisposition('attachment', `${folder}-documents.zip`));
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Total-Bytes', String(totalBytes));
        res.setHeader('Access-Control-Expose-Headers', 'X-Total-Bytes, Content-Disposition');

        const archive = archiver('zip', { zlib: { level: 6 } });
        let aborted = false;
        archive.on('error', (err: Error) => {
          aborted = true;
          logger.error({ caseId, err: err.message }, 'Download-all archive error');
          res.destroy(err); // truncate the response so the client detects failure
        });
        archive.pipe(res);

        const used = new Set<string>();
        const missing: string[] = [];
        for (const doc of documents) {
          const name = dedupeName(used, safeSegment(doc.originalFilename, 'document'));
          try {
            archive.append(await docFiles.streamDocument(doc.storageKey), { name: `${folder}/${name}` });
          } catch (err) {
            // One lost object must not cost the user every other file. Storage being down still fails.
            const mapped = mapR2Error(err);
            if (!(mapped instanceof ResourceNotFoundError)) throw mapped;
            missing.push(name);
          }
        }
        if (missing.length > 0) {
          archive.append(`These files are listed on the case but are missing from storage:\r\n\r\n${missing.join('\r\n')}\r\n`,
            { name: `${folder}/${dedupeName(used, 'Missing files.txt')}` });
        }
        await archive.finalize();

        await docFiles.auditDownloadAll(ctx, caseId, aborted ? 'failed' : 'completed',
          { count: documents.length, totalBytes, ...(missing.length > 0 ? { missing: missing.length } : {}) });
      } catch (err) {
        if (!res.headersSent) { // nothing sent yet → normal pipeline (400/403/404/503), without the ZIP's headers
          for (const h of ['Content-Type', 'Content-Disposition', 'X-Total-Bytes']) res.removeHeader(h);
          next(err);
          return;
        }
        logger.error({ caseId, err: (err as Error).message }, 'Download-all failed mid-stream');
        await docFiles.auditDownloadAll(ctx, caseId, 'failed', { mid: true }).catch(() => {});
        res.destroy(err as Error);
      }
    }
  );
}
