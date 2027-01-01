import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, ProcessReturnReason } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { ProcessHandoffService, ProcessBucket } from '../services/process-handoff.service';
import { ProcessActivitiesService, ProcessActivityFilter } from '../services/process-activities.service';
import { ProcessComponentService, readShown } from '../services/process-component.service';
import { ComponentFilingService } from '../services/component-filing.service';
import { readChoice, readVersion, StatusChangeService } from '../services/status-change.service';
import type { ComponentAction } from '../domain/component-status';
import { calendarFor, deadlinesOn } from '../services/component-deadline.service';
import { loadSafety } from '../services/component-holder.service';
import { DeadlineCheckService, LISTS, ListName } from '../services/deadline-check.service';
import { BoardAsk, BUCKETS as BOARD_BUCKETS, ComponentBoardService, SORTS, STATES } from '../services/component-board.service';
import { listFilters, ProcessFiltersService, readRule } from '../services/process-filters.service';
import { ProcessReportsService } from '../services/process-reports.service';
import { DocumentService } from '../services/document.service';
import { checkFirmUploadUrlAttempts } from '../services/auth/RateLimitService';
import { mountDocumentContent, mountDownloadAll } from './document-content.handler';
import { requireCaseEngineEnabled } from '../middleware/case-engine.middleware';
import { ResourceNotFoundError, ValidationError } from '../types/exceptions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BULK_COMPONENTS = 200;
const BUCKETS: readonly ProcessBucket[] = ['incoming', 'processing', 'completed', 'returned', 'overdue', 'late-components', 'needs-dates'];

/** A uuid from the request, in the lowercase form Postgres returns (ids are compared as strings). */
function uuid(v: unknown, message: string): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new ValidationError(message);
  return v.toLowerCase();
}
/** An optional text field; anything but a string is the caller's mistake. */
function text(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ValidationError(`${field} must be text.`);
  return v;
}
/** New dates of several components: one entry each, only for components of this request. */
function datesById(v: unknown, ids: string[]): Map<string, unknown> {
  if (v === undefined || v === null) return new Map();
  if (!Array.isArray(v)) throw new ValidationError('dates must be a list.');
  const byId = new Map(v.map(d => [uuid(d?.selectionId, 'Invalid component id.'), d as unknown]));
  if (byId.size !== v.length || [...byId.keys()].some(id => !ids.includes(id))) throw new ValidationError('Send dates once for each selected component.');
  return byId;
}
/** app.ts refuses unusable values; these only default and cap. */
const pageOf = (v: unknown) => Math.max(1, Math.trunc(Number(v)) || 1);
const pageSizeOf = (v: unknown) => Math.min(100, Math.max(1, Math.trunc(Number(v)) || 50));

/** True iff the caller may see the full Process queue (else restricted to self). */
function canViewAll(req: Request): boolean {
  return !!(req as AuthenticatedRequest).user.permissions['process:case:view-all'];
}
/** processAssignedTo-self restriction for non-view-all callers (undefined = full queue). */
function restrictTo(req: Request): string | undefined {
  return canViewAll(req) ? undefined : (req as AuthenticatedRequest).user.userId;
}

/** Cases still in Documentation are open to who sees them all there; Process rights alone stop at what was handed over. */
const seesDocumentation = (req: Request) => !!(req as AuthenticatedRequest).user.permissions['doc:case:view-all'];

const mayOf = (req: Request) => ({ viewAll: canViewAll(req), documentation: seesDocumentation(req) });

/** Mounted at /api/v1/process — the Process department queue + accept/return. */
export function createProcessRouter(prisma: PrismaClient): Router {
  const router = Router();
  const svc = new ProcessHandoffService(prisma);
  const activities = new ProcessActivitiesService(prisma);
  const reports = new ProcessReportsService(prisma);
  const components = new ProcessComponentService(prisma);
  const statuses = new StatusChangeService(prisma, components);
  const files = new DocumentService(prisma);
  const filings = new ComponentFilingService(prisma);
  const deadlines = new DeadlineCheckService(prisma);
  const board = new ComponentBoardService(prisma);
  const filters = new ProcessFiltersService(prisma);

  /**
   * GET /api/v1/process/cases — Process case queue (the three Process statuses).
   * Query: status?, search?, page?, pageSize? (default 50). View-all/self scoped.
   */
  router.get('/cases', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const q = req.query as Record<string, string | undefined>;
        if (q.status && !BUCKETS.includes(q.status as ProcessBucket)) {
          throw new ValidationError('Invalid status filter.');
        }
        const data = await svc.listCasesForProcess(
          { tenantId, userId },
          {
            bucket: q.status as ProcessBucket | undefined,
            search: q.search?.trim() || undefined,
            page: pageOf(q.page),
            pageSize: pageSizeOf(q.pageSize),
            restrictToUserId: restrictTo(req),
          },
        );
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/cases/:id — Process case detail (view-all/self scoped; 404 if out of scope). */
  router.get('/cases/:id', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid case id.');
        const data = await svc.getCaseForProcess({ tenantId, userId }, req.params.id, { restrictToUserId: restrictTo(req) });
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  // HEAD|GET /api/v1/process/files/:id/content — a file the case detail lists (same case scope; read-only), or the proof of a filing
  mountDocumentContent(router, files, 'process:view', async (ctx, req) => {
    const id = uuid(req.params.id, 'Invalid document id.');
    try { return await files.getForProcessContent(ctx, id, { restrictToUserId: restrictTo(req) }); } catch (err) {
      if (!(err instanceof ResourceNotFoundError)) throw err;
      return filings.proof(ctx, id, mayOf(req));
    }
  });
  // GET /api/v1/process/cases/:caseId/documents/download-all — those same files as one ZIP
  mountDownloadAll(router, files, 'process:view',
    (ctx, req) => files.listProcessDocumentsForDownload(ctx, req.params.caseId, { restrictToUserId: restrictTo(req) }));

  /** GET /api/v1/process/calendar — office days, holidays and safety days, to count days on a page; null while deadlines are off. */
  router.get('/calendar', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: (await deadlinesOn(prisma, tenantId)) ? await calendarFor(prisma, tenantId, await loadSafety(prisma, tenantId)) : null });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/deadlines?list=decide|soon|undated|closed&page= — the list of the day, 50 lines a page. View-all only. */
  router.get('/deadlines', authMiddleware, permissionMiddleware('process:view'), permissionMiddleware('process:case:view-all'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const list = (req.query.list as string | undefined) ?? 'decide';
        if (!LISTS.includes(list as ListName)) throw new ValidationError('Invalid list.');
        res.json({ success: true, data: await deadlines.list({ tenantId, userId }, { list: list as ListName, page: pageOf(req.query.page), documentation: seesDocumentation(req) }) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/deadlines/close — body { day, total } as the reader saw them. The service knows whose turn it is. */
  router.post('/deadlines/close', authMiddleware, permissionMiddleware('process:view'), permissionMiddleware('process:case:view-all'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await deadlines.close({ tenantId, userId }, (req.body ?? {}) as Record<string, unknown>) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:id/assign — assign a Process case to a Process Executive. */
  router.post('/cases/:id/assign', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const caseId = uuid(req.params.id, 'Invalid case id.');
        const assignee = uuid(req.body.assigneeUserId, 'assigneeUserId must be a valid uuid.');
        res.json({ success: true, data: await svc.assign({ tenantId, userId }, caseId, assignee) });
      } catch (err) { next(err); }
    });

  /**
   * GET /api/v1/process/components: one line for each component, the most urgent first, with the figures beside the list.
   * Query, all optional: mine=1, bucket, state, filterId, person (an id, or none), componentId, caseId, search, sort, page, pageSize,
   * folded (sections to count but not list, as in folded=4,6).
   * Without process:case:view-all it is always the caller's own components, whatever is asked.
   */
  const one = <T extends string>(v: unknown, of: readonly T[], what: string): T | undefined => {
    if (v === undefined || v === '') return undefined;
    if (!of.includes(v as T)) throw new ValidationError(`Invalid ${what}.`);
    return v as T;
  };
  const foldedOf = (v: unknown): number[] | undefined => {
    if (v === undefined || v === '') return undefined;
    if (typeof v !== 'string' || !/^[0-7](,[0-7]){0,7}$/.test(v)) throw new ValidationError('Invalid folded sections.');
    return v.split(',').map(Number);
  };
  router.get('/components', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user, q = req.query, id = (v: unknown, what: string) => (v === undefined || v === '' ? undefined : uuid(v, `Invalid ${what}.`));
        const search = text(q.search, 'search')?.trim();
        if (search && (search.length > 200 || search.includes('\0'))) throw new ValidationError('Search for at most 200 characters.');
        const ask: BoardAsk = {
          mine: !canViewAll(req) || q.mine === '1', bucket: one(q.bucket, BOARD_BUCKETS, 'bucket'), state: one(q.state, STATES, 'state'), filterId: id(q.filterId, 'filter id'),
          person: q.person === 'none' ? null : id(q.person, 'person'), componentId: id(q.componentId, 'component id'), caseId: id(q.caseId, 'case id'),
          search: search || undefined, sort: one(q.sort, SORTS, 'sort') ?? 'urgent', page: pageOf(q.page), pageSize: pageSizeOf(q.pageSize), folded: foldedOf(q.folded),
        };
        res.json({ success: true, data: await board.list({ tenantId, userId }, ask) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/components/tracking: how the work stands, by person and by component. View-all only. */
  router.get('/components/tracking', authMiddleware, permissionMiddleware('process:view'), permissionMiddleware('process:case:view-all'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await board.tracking({ tenantId, userId }) });
      } catch (err) { next(err); }
    });

  /**
   * /api/v1/process/filters: the caller's own filters over components. Another person's, or another firm's, reads as not there.
   * names: the components that can be ticked. try: what a filter would show, before it is saved. order: all ids in their new order.
   */
  const own: [method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, run: (ctx: { tenantId: string; userId: string }, req: Request) => Promise<unknown>, status?: number][] = [
    ['get', '/names', async ctx => { // one that is switched off is offered only to who has ticked it, to take the tick away
      const [names, had] = await Promise.all([board.names(ctx.tenantId), listFilters(prisma, ctx)]), ticked = new Set(had.flatMap(f => f.picks));
      return names.filter(n => !n.off || ticked.has(n.id)).map(({ id, name, policyName }) => ({ id, name, policyName }));
    }],
    ['post', '/try', (ctx, req) => board.tryFilter(ctx, readRule(req.body ?? {}, uuid, true), !canViewAll(req) || req.body?.mine === true)],
    ['post', '', (ctx, req) => filters.create(ctx, readRule(req.body ?? {}, uuid)), 201],
    ['put', '/order', (ctx, req) => { if (!Array.isArray(req.body?.ids)) throw new ValidationError('ids must be a list.'); return filters.order(ctx, (req.body.ids as unknown[]).map(v => uuid(v, 'Invalid filter id.'))); }],
    ['patch', '/:id', (ctx, req) => filters.update(ctx, uuid(req.params.id, 'Invalid filter id.'), readRule(req.body ?? {}, uuid))],
    ['delete', '/:id', (ctx, req) => filters.remove(ctx, uuid(req.params.id, 'Invalid filter id.'))],
  ];
  for (const [method, path, run, status = 200] of own) {
    router[method](`/filters${path}`, authMiddleware, permissionMiddleware('process:view'), async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.status(status).json({ success: true, data: await run({ tenantId, userId }, req) });
      } catch (err) { next(err); }
    });
  }

  /** GET /api/v1/process/components/mine — the caller's assigned components (Window or Frozen). */
  router.get('/components/mine', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await components.listMine({ tenantId, userId }) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/components/:selectionId — component detail (assignee or view-all; else 404). */
  router.get('/components/:selectionId', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.selectionId)) throw new ValidationError('Invalid component id.');
        res.json({ success: true, data: await components.getComponent({ tenantId, userId }, req.params.selectionId, canViewAll(req)) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/components/:selectionId/assign — assign/reassign a component to a Process user. */
  router.post('/components/:selectionId/assign', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const selectionId = uuid(req.params.selectionId, 'Invalid component id.');
        const assignee = uuid(req.body.assigneeUserId, 'assigneeUserId must be a valid uuid.');
        res.json({ success: true, data: await components.assign({ tenantId, userId }, selectionId, assignee, req.body.dates, readShown(req.body.onlyDates)) });
      } catch (err) { next(err); }
    });

  /** PATCH /api/v1/process/components/:selectionId/deadline — move the Proposed Date, or both dates, with a reason. */
  router.patch('/components/:selectionId/deadline', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const selectionId = uuid(req.params.selectionId, 'Invalid component id.');
        res.json({ success: true, data: await components.changeDates({ tenantId, userId }, selectionId, req.body ?? {}, canViewAll(req) && seesDocumentation(req)) });
      } catch (err) { next(err); }
    });

  /**
   * POST /api/v1/process/components/:selectionId/… — the answers to "what happens with this one?".
   * accept and more-days: its assignee. next-step: its assignee while holding it, or view-all.
   * status: its assignee, or view-all. status/reverse (a claim cycle started by mistake): process:assign with view-all.
   * more-days/refuse and the first dates (deadline): process:assign. filing: its assignee, or view-all. filing/check:
   * process:case:complete with view-all, and never who filed it. stop and round (a new government date): process:assign; stop/answer: as filing/check, never who asked.
   */
  type Body = Record<string, unknown>;
  const answers: [path: string, permission: string | string[], run: (ctx: { tenantId: string; userId: string }, id: string, body: Body, req: Request) => Promise<unknown>][] = [
    ['status', 'process:view', (ctx, id, body, req) => statuses.choose(ctx, id, readChoice(body, uuid), canViewAll(req))],
    ['status/reverse', ['process:assign', 'process:case:view-all'], (ctx, id, body) => statuses.reverse(ctx, id, readVersion(body.version), body.reason)],
    ['accept', 'process:view', (ctx, id) => components.accept(ctx, id)],
    ['next-step', 'process:view', (ctx, id, body, req) => components.nextStep(ctx, id, body, mayOf(req))],
    ['more-days', 'process:view', (ctx, id, body) => components.askMoreDays(ctx, id, body)],
    ['more-days/refuse', 'process:assign', (ctx, id, body, req) => components.refuseMoreDays(ctx, id, body, mayOf(req))],
    ['deadline', 'process:assign', (ctx, id, body, req) => components.firstDates(ctx, id, body, canViewAll(req) && seesDocumentation(req))],
    ['filing/upload-url', 'process:view', async (ctx, id, body, req) => { await checkFirmUploadUrlAttempts(ctx.userId, ctx.tenantId); return filings.uploadUrl(ctx, id, body, mayOf(req)); }],
    ['filing', 'process:view', (ctx, id, body, req) => filings.file(ctx, id, body, mayOf(req))],
    ['filing/check', ['process:case:complete', 'process:case:view-all'], (ctx, id, body, req) => filings.check(ctx, id, body, mayOf(req))],
    ['stop', 'process:assign', (ctx, id, body, req) => filings.askToStop(ctx, id, body, mayOf(req))],
    ['round', 'process:assign', (ctx, id, body, req) => filings.newRound(ctx, id, body, mayOf(req))],
    ['stop/answer', ['process:case:complete', 'process:case:view-all'], (ctx, id, body, req) => filings.answerStop(ctx, id, body, mayOf(req))],
  ];
  for (const [path, permission, run] of answers) {
    router.post(`/components/:selectionId/${path}`, authMiddleware, ...[permission].flat().map(p => permissionMiddleware(p)),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const { tenantId, userId } = (req as AuthenticatedRequest).user;
          res.json({ success: true, data: await run({ tenantId, userId }, uuid(req.params.selectionId, 'Invalid component id.'), (req.body ?? {}) as Body, req) });
        } catch (err) { next(err); }
      });
  }

  /** GET /api/v1/process/components/:selectionId/statuses — what the window to change the status shows. Its assignee, or view-all. */
  router.get('/components/:selectionId/statuses', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId, permissions } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await statuses.choices({ tenantId, userId }, uuid(req.params.selectionId, 'Invalid component id.'), canViewAll(req), canViewAll(req) && !!permissions['process:assign']) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/components/:selectionId/closing?number= — what the windows to file, check and stop show. Its assignee, or view-all. */
  router.get('/components/:selectionId/closing', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await filings.closing({ tenantId, userId }, uuid(req.params.selectionId, 'Invalid component id.'), text(req.query.number, 'number'), mayOf(req)) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/components/:selectionId/history — managers only, also for a person's own component. */
  router.get('/components/:selectionId/history', authMiddleware, permissionMiddleware('process:view'), permissionMiddleware('process:case:view-all'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await components.history({ tenantId, userId }, uuid(req.params.selectionId, 'Invalid component id.'), seesDocumentation(req)) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:caseId/components/bulk-assign — many components of one case, one user, all or nothing. */
  router.post('/cases/:caseId/components/bulk-assign', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const caseId = uuid(req.params.caseId, 'Invalid case id.');
        const { selectionIds, assigneeUserId, dates } = req.body as { selectionIds?: unknown; assigneeUserId?: unknown; dates?: unknown };
        if (!Array.isArray(selectionIds) || selectionIds.length === 0) throw new ValidationError('Select at least one component.');
        if (selectionIds.length > MAX_BULK_COMPONENTS) throw new ValidationError(`Select at most ${MAX_BULK_COMPONENTS} components.`);
        const ids = selectionIds.map(id => uuid(id, 'Invalid component id.'));
        const assignee = uuid(assigneeUserId, 'assigneeUserId must be a valid uuid.');
        res.json({ success: true, data: await components.bulkAssign({ tenantId, userId }, caseId, ids, assignee, datesById(dates, ids)) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/components/:selectionId/:action — start | complete | reopen (assignee or view-all). */
  router.post('/components/:selectionId/:action', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.selectionId)) throw new ValidationError('Invalid component id.');
        const action = req.params.action as ComponentAction;
        if (!['start', 'complete', 'reopen'].includes(action)) throw new ValidationError('Invalid action.');
        res.json({ success: true, data: await components.transition({ tenantId, userId }, req.params.selectionId, action, canViewAll(req), req.body?.version === undefined ? undefined : readVersion(req.body.version)) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/dashboard — Process KPI counts (view-all/self scoped). */
  router.get('/dashboard', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await svc.dashboard({ tenantId, userId }, { restrictToUserId: restrictTo(req) }) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/component-counts — the "Late components" and "Needs dates" pills (view-all/self scoped). */
  router.get('/component-counts', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await svc.componentCounts({ tenantId, userId }, { restrictToUserId: restrictTo(req) }) });
      } catch (err) { next(err); }
    });

  /**
   * GET /api/v1/process/reports/summary — Process operational metrics (view-all/self scoped).
   * Query: from?, to? (ISO dates; default = last 30 days for the window-based metrics).
   */
  router.get('/reports/summary', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const parse = (v: unknown): Date | undefined => {
          if (typeof v !== 'string') return undefined;
          const d = new Date(v);
          if (isNaN(d.getTime())) throw new ValidationError('Invalid date in from/to.');
          return d;
        };
        const q = req.query as { from?: string; to?: string };
        res.json({ success: true, data: await reports.summary(
          { tenantId, userId },
          { from: parse(q.from), to: parse(q.to), restrictToUserId: restrictTo(req) },
        ) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/assignees — active users eligible to be assigned Process cases. */
  router.get('/assignees', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const pool = (req.query.pool as string | undefined) ?? 'owner';
        if (pool !== 'owner' && pool !== 'component') throw new ValidationError('Invalid pool.');
        res.json({ success: true, data: await svc.listAssignees({ tenantId, userId }, pool) });
      } catch (err) { next(err); }
    });

  /**
   * GET /api/v1/process/activities — department-wide Process activity feed (Phase 2c).
   * Query: filter? (ALL|DUE_TODAY|UPCOMING|OVERDUE|MINE), page?, pageSize?. View-all/self scoped.
   */
  router.get('/activities', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const q = req.query as { filter?: string; page?: string; pageSize?: string };
        const ALLOWED = ['ALL', 'DUE_TODAY', 'UPCOMING', 'OVERDUE', 'MINE'] as const;
        const filter = (ALLOWED as readonly string[]).includes(q.filter ?? '') ? (q.filter as ProcessActivityFilter) : 'ALL';
        res.json({ success: true, data: await activities.listGlobal({ tenantId, userId }, restrictTo(req), filter, pageOf(q.page), pageSizeOf(q.pageSize)) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/process/activities/counts : how much is in each list, for the page header. */
  router.get('/activities/counts', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await activities.counts({ tenantId, userId }, restrictTo(req)) });
      } catch (err) { next(err); }
    });

  // ─── Per-case Process activity feed (Phase 1b) ───────────────────────────────
  /** GET /api/v1/process/cases/:caseId/activities — the case's Process activity feed. */
  router.get('/cases/:caseId/activities', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.caseId)) throw new ValidationError('Invalid case id.');
        res.json({ success: true, data: await activities.listForCase({ tenantId, userId }, req.params.caseId, restrictTo(req)) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:caseId/activities — add an activity to the case. */
  router.post('/cases/:caseId/activities', authMiddleware, permissionMiddleware('process:activity:write'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.caseId)) throw new ValidationError('Invalid case id.');
        const { type, subject, scheduledAt, metadata } = req.body as { type?: unknown; subject?: unknown; scheduledAt?: unknown; metadata?: Record<string, unknown> };
        const created = await activities.create({ tenantId, userId }, req.params.caseId, restrictTo(req), {
          type: text(type, 'type') ?? '', subject: text(subject, 'subject') ?? '', scheduledAt: text(scheduledAt, 'scheduledAt'), metadata,
        });
        res.status(201).json({ success: true, data: created });
      } catch (err) { next(err); }
    });

  /** PATCH /api/v1/process/activities/:id — reschedule / note a pending activity. */
  router.patch('/activities/:id', authMiddleware, permissionMiddleware('process:activity:write'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid activity id.');
        const { scheduledAt, notes } = req.body as { scheduledAt?: unknown; notes?: unknown };
        res.json({ success: true, data: await activities.update({ tenantId, userId }, req.params.id, restrictTo(req), { scheduledAt: text(scheduledAt, 'scheduledAt'), notes: text(notes, 'notes') }) });
      } catch (err) { next(err); }
    });

  /** PATCH /api/v1/process/activities/:id/complete — complete, optionally spawning a follow-up. */
  router.patch('/activities/:id/complete', authMiddleware, permissionMiddleware('process:activity:write'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid activity id.');
        const { nextFollowUp, note } = req.body as { nextFollowUp?: unknown; note?: unknown };
        res.json({ success: true, data: await activities.complete({ tenantId, userId }, req.params.id, restrictTo(req), { nextFollowUp: text(nextFollowUp, 'nextFollowUp'), note: text(note, 'note') }) });
      } catch (err) { next(err); }
    });

  // ─── Stage timeline initialization (Phase 1c) ────────────────────────────────
  /**
   * POST /api/v1/process/cases/:id/timeline/initialize — Manager sets the case's primary CaseType
   * and materializes the engine timeline. Engine-gated (403 when the tenant flag is off); the
   * engine's createTimeline 409s if a timeline already exists, so no duplicate stages. Stage reads
   * and actions use the existing Case Ops Engine endpoints with the Phase-1c perm grants.
   */
  router.post('/cases/:id/timeline/initialize', authMiddleware, requireCaseEngineEnabled(prisma), permissionMiddleware('case-timeline:manage'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid case id.');
        const caseTypeId = uuid(req.body.caseTypeId, 'caseTypeId must be a valid uuid.');
        res.status(201).json({ success: true, data: await svc.initializeTimeline({ tenantId, userId }, req.params.id, caseTypeId, restrictTo(req)) });
      } catch (err) { next(err); }
    });

  /** PATCH /api/v1/process/cases/:caseId/requirements/:reqId — set a Process status on a requirement
   *  (Phase 1d). Writes ONLY processRequirementStatus; visibility-scoped (404 if case invisible). */
  router.patch('/cases/:caseId/requirements/:reqId', authMiddleware, permissionMiddleware('process:requirement:annotate'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.caseId) || !UUID_RE.test(req.params.reqId)) throw new ValidationError('Invalid id.');
        const { processRequirementStatus } = req.body as { processRequirementStatus?: string | null };
        const VALID = ['PENDING_EXTERNAL', 'BLOCKED', 'RECEIVED_BY_PROCESS'];
        if (processRequirementStatus != null && !VALID.includes(processRequirementStatus)) throw new ValidationError('Invalid processRequirementStatus.');
        const data = await svc.annotateRequirement({ tenantId, userId }, req.params.caseId, req.params.reqId, (processRequirementStatus ?? null) as 'PENDING_EXTERNAL' | 'BLOCKED' | 'RECEIVED_BY_PROCESS' | null, restrictTo(req));
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:id/accept — Process takes ownership. */
  router.post('/cases/:id/accept', authMiddleware, permissionMiddleware('process:accept'), permissionMiddleware('process:case:view-all'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid case id.');
        res.json({ success: true, data: await svc.accept({ tenantId, userId }, req.params.id) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:id/complete — Process marks its work done (Manager-only). */
  router.post('/cases/:id/complete', authMiddleware, permissionMiddleware('process:case:complete'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid case id.');
        res.json({ success: true, data: await svc.complete({ tenantId, userId }, req.params.id) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:id/return — send back to Documentation (reason required). */
  router.post('/cases/:id/return', authMiddleware, permissionMiddleware('process:return'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid case id.');
        const { reasonCode, note } = req.body as { reasonCode?: string; note?: unknown };
        // The service validates reason-required + note-iff-OTHER via checkReturnReason.
        const data = await svc.returnToDocumentation(
          { tenantId, userId }, req.params.id, reasonCode as ProcessReturnReason, text(note, 'note') ?? '', restrictTo(req),
        );
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  return router;
}
