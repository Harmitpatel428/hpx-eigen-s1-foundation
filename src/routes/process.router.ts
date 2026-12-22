import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, ProcessReturnReason } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { ProcessHandoffService, ProcessBucket } from '../services/process-handoff.service';
import { ProcessActivitiesService, ProcessActivityFilter } from '../services/process-activities.service';
import { ProcessComponentService } from '../services/process-component.service';
import type { ComponentAction } from '../domain/component-status';
import { ProcessReportsService } from '../services/process-reports.service';
import { requireCaseEngineEnabled } from '../middleware/case-engine.middleware';
import { ValidationError } from '../types/exceptions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BULK_COMPONENTS = 200;

/** True iff the caller may see the full Process queue (else restricted to self). */
function canViewAll(req: Request): boolean {
  return !!(req as AuthenticatedRequest).user.permissions['process:case:view-all'];
}
/** processAssignedTo-self restriction for non-view-all callers (undefined = full queue). */
function restrictTo(req: Request): string | undefined {
  return canViewAll(req) ? undefined : (req as AuthenticatedRequest).user.userId;
}

/** Mounted at /api/v1/process — the Process department queue + accept/return. */
export function createProcessRouter(prisma: PrismaClient): Router {
  const router = Router();
  const svc = new ProcessHandoffService(prisma);
  const activities = new ProcessActivitiesService(prisma);
  const reports = new ProcessReportsService(prisma);
  const components = new ProcessComponentService(prisma);

  /**
   * GET /api/v1/process/cases — Process case queue (the three Process statuses).
   * Query: status?, search?, page?, pageSize? (default 50). View-all/self scoped.
   */
  router.get('/cases', authMiddleware, permissionMiddleware('process:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const q = req.query as Record<string, string | undefined>;
        const BUCKETS: ProcessBucket[] = ['incoming', 'processing', 'returned', 'overdue'];
        if (q.status && !BUCKETS.includes(q.status as ProcessBucket)) {
          throw new ValidationError('Invalid status filter.');
        }
        const toInt = (v: string | undefined) => (v !== undefined ? Number.parseInt(v, 10) : undefined);
        const data = await svc.listCasesForProcess(
          { tenantId, userId },
          {
            bucket: q.status as ProcessBucket | undefined,
            search: q.search?.trim() || undefined,
            page: toInt(q.page),
            pageSize: toInt(q.pageSize),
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

  /** POST /api/v1/process/cases/:id/assign — assign a Process case to a Process Executive. */
  router.post('/cases/:id/assign', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid case id.');
        const { assigneeUserId } = req.body as { assigneeUserId?: string };
        if (!assigneeUserId || !UUID_RE.test(assigneeUserId)) throw new ValidationError('assigneeUserId must be a valid uuid.');
        res.json({ success: true, data: await svc.assign({ tenantId, userId }, req.params.id, assigneeUserId) });
      } catch (err) { next(err); }
    });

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
        if (!UUID_RE.test(req.params.selectionId)) throw new ValidationError('Invalid component id.');
        const { assigneeUserId } = req.body as { assigneeUserId?: string };
        if (!assigneeUserId || !UUID_RE.test(assigneeUserId)) throw new ValidationError('assigneeUserId must be a valid uuid.');
        res.json({ success: true, data: await components.assign({ tenantId, userId }, req.params.selectionId, assigneeUserId) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/process/cases/:caseId/components/bulk-assign — many components of one case, one user, all or nothing. */
  router.post('/cases/:caseId/components/bulk-assign', authMiddleware, permissionMiddleware('process:assign'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.caseId)) throw new ValidationError('Invalid case id.');
        const { selectionIds, assigneeUserId } = (req.body ?? {}) as { selectionIds?: unknown; assigneeUserId?: unknown };
        if (!Array.isArray(selectionIds) || selectionIds.length === 0) throw new ValidationError('Select at least one component.');
        if (selectionIds.length > MAX_BULK_COMPONENTS) throw new ValidationError(`Select at most ${MAX_BULK_COMPONENTS} components.`);
        if (!selectionIds.every((id): id is string => typeof id === 'string' && UUID_RE.test(id))) throw new ValidationError('Invalid component id.');
        if (typeof assigneeUserId !== 'string' || !UUID_RE.test(assigneeUserId)) throw new ValidationError('assigneeUserId must be a valid uuid.');
        res.json({ success: true, data: await components.bulkAssign({ tenantId, userId }, req.params.caseId,
          selectionIds.map(id => id.toLowerCase()), assigneeUserId.toLowerCase()) }); // Postgres returns uuids lowercase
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
        res.json({ success: true, data: await components.transition({ tenantId, userId }, req.params.selectionId, action, canViewAll(req)) });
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
        const page = Math.max(1, Number(q.page) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(q.pageSize) || 50));
        res.json({ success: true, data: await activities.listGlobal({ tenantId, userId }, restrictTo(req), filter, page, pageSize) });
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
        const { type, subject, scheduledAt, metadata } = req.body as { type?: string; subject?: string; scheduledAt?: string; metadata?: Record<string, unknown> };
        const created = await activities.create({ tenantId, userId }, req.params.caseId, restrictTo(req), { type: type ?? '', subject: subject ?? '', scheduledAt, metadata });
        res.status(201).json({ success: true, data: created });
      } catch (err) { next(err); }
    });

  /** PATCH /api/v1/process/activities/:id — reschedule / note a pending activity. */
  router.patch('/activities/:id', authMiddleware, permissionMiddleware('process:activity:write'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid activity id.');
        const { scheduledAt, notes } = req.body as { scheduledAt?: string; notes?: string };
        res.json({ success: true, data: await activities.update({ tenantId, userId }, req.params.id, restrictTo(req), { scheduledAt, notes }) });
      } catch (err) { next(err); }
    });

  /** PATCH /api/v1/process/activities/:id/complete — complete, optionally spawning a follow-up. */
  router.patch('/activities/:id/complete', authMiddleware, permissionMiddleware('process:activity:write'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        if (!UUID_RE.test(req.params.id)) throw new ValidationError('Invalid activity id.');
        const { nextFollowUp, note } = req.body as { nextFollowUp?: string; note?: string };
        res.json({ success: true, data: await activities.complete({ tenantId, userId }, req.params.id, restrictTo(req), { nextFollowUp, note }) });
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
        const { caseTypeId } = req.body as { caseTypeId?: string };
        if (!caseTypeId || !UUID_RE.test(caseTypeId)) throw new ValidationError('caseTypeId must be a valid uuid.');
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
        const { reasonCode, note } = req.body as { reasonCode?: string; note?: string };
        // The service validates reason-required + note-iff-OTHER via checkReturnReason.
        const data = await svc.returnToDocumentation(
          { tenantId, userId }, req.params.id, reasonCode as ProcessReturnReason, note ?? '', restrictTo(req),
        );
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  return router;
}
