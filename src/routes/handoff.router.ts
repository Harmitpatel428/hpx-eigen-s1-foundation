import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, HandoffReturnReason } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { HandoffService } from '../services/handoff.service';
import { PortalService } from '../services/portal.service';
import { CaseIdService } from '../services/case-id.service';
import { CaseLifecycleService, CaseClosedReason } from '../services/case-lifecycle.service';
import { ValidationError } from '../types/exceptions';
import { assertLeadInScope } from '../utils/lead-scope.helper';
import { requireFileInReach } from '../middleware/file-reach.middleware';

const RETURN_REASONS = Object.values(HandoffReturnReason);

const CLOSE_REASONS: CaseClosedReason[] = [
  'CLIENT_FAILED_DOCS', 'CLIENT_UNRESPONSIVE', 'DUPLICATE_CASE', 'FIRM_DECISION',
];

function parseReason(value: unknown): HandoffReturnReason {
  if (typeof value !== 'string' || !RETURN_REASONS.includes(value as HandoffReturnReason))
    throw new ValidationError(`reasonCode must be one of: ${RETURN_REASONS.join(', ')}`);
  return value as HandoffReturnReason;
}

function parseCloseReason(value: unknown): CaseClosedReason {
  if (typeof value !== 'string' || !CLOSE_REASONS.includes(value as CaseClosedReason))
    throw new ValidationError(`reason must be one of: ${CLOSE_REASONS.join(', ')}`);
  return value as CaseClosedReason;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Mounted at /api/v1/cases — case-scoped handoff and portal-admin actions. */
export function createCasesRouter(prisma: PrismaClient): Router {
  const router = Router();
  const handoff = new HandoffService(prisma);
  const portal = new PortalService(prisma);
  const caseId = new CaseIdService(prisma);
  const lifecycle = new CaseLifecycleService(prisma);
  const inReach = requireFileInReach(prisma);
  router.param('caseId', (_req, _res, next, id: string) => next(UUID_RE.test(id) ? undefined : new ValidationError('Invalid caseId format.')));

  /** GET /api/v1/cases/incoming — Documentation handoff inbox */
  router.get('/incoming', authMiddleware, permissionMiddleware('handoff:accept'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await handoff.listIncoming({ tenantId, userId }) });
      } catch (err) { next(err); }
    });

  /** GET /api/v1/cases/search?caseNumber=HPX-XXXX-XXXX */
  router.get('/search', authMiddleware, permissionMiddleware('doc:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId, permissions } = (req as AuthenticatedRequest).user;
        const caseNumber = req.query.caseNumber as string;
        if (!caseNumber) throw new ValidationError('caseNumber is required.');
        const found = await handoff.findByCaseNumber({ tenantId, userId }, caseNumber, {
          restrictToUserId: permissions['doc:case:view-all'] ? undefined : userId,
        });
        res.json({ success: true, data: found ? [found] : [] });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/handoff/accept */
  router.post('/:caseId/handoff/accept', authMiddleware, permissionMiddleware('handoff:accept'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await handoff.accept({ tenantId, userId }, req.params.caseId) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/handoff/reject — BEFORE acceptance only */
  router.post('/:caseId/handoff/reject', authMiddleware, permissionMiddleware('handoff:reject'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { reasonCode, note } = req.body as { reasonCode?: string; note?: string };
        const data = await handoff.reject(
          { tenantId, userId }, req.params.caseId, parseReason(reasonCode), note ?? '',
        );
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/return — AFTER acceptance only */
  router.post('/:caseId/return', authMiddleware, permissionMiddleware('handoff:return'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { reasonCode, note } = req.body as { reasonCode?: string; note?: string };
        const data = await handoff.returnAfterAcceptance(
          { tenantId, userId }, req.params.caseId, parseReason(reasonCode), note ?? '',
        );
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/handoff/resend — enforces Fix & Resend gating */
  router.post('/:caseId/handoff/resend', authMiddleware, permissionMiddleware('handoff:resend'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { resolutionNote } = req.body as { resolutionNote?: string };
        const data = await handoff.resend({ tenantId, userId }, req.params.caseId, resolutionNote ?? '');
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/handoff/manager-review — clears the lock */
  router.post('/:caseId/handoff/manager-review', authMiddleware, permissionMiddleware('handoff:manager_review'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { note } = req.body as { note?: string };
        const data = await handoff.clearManagerReview({ tenantId, userId }, req.params.caseId, note ?? '');
        res.json({ success: true, data });
      } catch (err) { next(err); }
    });

  // ─── Portal administration (staff side) ────────────────────────────────────

  /** POST /api/v1/cases/:caseId/portal-contact/change-request */
  router.post('/:caseId/portal-contact/change-request', authMiddleware, permissionMiddleware('portal:contact_request'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { newPhone, reason } = req.body as { newPhone?: string; reason?: string };
        const data = await portal.requestContactChange(
          { tenantId, userId }, req.params.caseId, newPhone ?? '', reason ?? '',
        );
        res.status(201).json({ success: true, data });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/portal-sessions/revoke */
  router.post('/:caseId/portal-sessions/revoke', authMiddleware, permissionMiddleware('portal:session_revoke'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await portal.revokeSessions({ tenantId, userId }, req.params.caseId) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/portal/activate */
  router.post('/:caseId/portal/activate', authMiddleware, permissionMiddleware('portal:activate'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const caseId = req.params.caseId;
        res.json({ success: true, data: await portal.activatePortal({ tenantId, userId }, caseId) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/generate-case-id — manually mint a Case ID */
  router.post('/:caseId/generate-case-id', authMiddleware, permissionMiddleware('cases:generate-id'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { caseId: cId } = req.params;
        res.json({ success: true, data: await caseId.generateCaseIdManual({ tenantId, userId }, cId) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/close-no-docs — close without documentation */
  router.post('/:caseId/close-no-docs', authMiddleware, permissionMiddleware('cases:close'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { caseId: cId } = req.params;
        const reason = parseCloseReason((req.body as { reason?: unknown }).reason);
        res.json({ success: true, data: await lifecycle.closeWithoutDocs({ tenantId, userId }, cId, reason) });
      } catch (err) { next(err); }
    });

  /** POST /api/v1/cases/:caseId/reopen — reopen a CLOSED_NO_DOCS case */
  router.post('/:caseId/reopen', authMiddleware, permissionMiddleware('cases:reopen'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { caseId: cId } = req.params;
        res.json({ success: true, data: await lifecycle.reopenCase({ tenantId, userId }, cId) });
      } catch (err) { next(err); }
    });

  return router;
}

/** Mounted at /api/v1/leads/:leadId/handoff — the Sales-side entry point. */
export function createLeadHandoffRouter(prisma: PrismaClient): Router {
  const router = Router({ mergeParams: true });
  const handoff = new HandoffService(prisma);

  /** POST /api/v1/leads/:leadId/handoff/confirm */
  router.post('/confirm', authMiddleware, permissionMiddleware('handoff:submit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        const { presetId } = req.body as { presetId?: string };
        const leadId = (req.params as { leadId: string }).leadId;
        // Sales can hand off only a lead in its own lead view (404 otherwise).
        await assertLeadInScope((req as AuthenticatedRequest).user, prisma, leadId);
        const data = await handoff.confirmHandoff({ tenantId, userId }, leadId, presetId);
        res.status(201).json({ success: true, data });
      } catch (err) { next(err); }
    });

  return router;
}

/** Mounted at /api/v1/portal-contact-change-requests — manager approval. */
export function createContactChangeRouter(prisma: PrismaClient): Router {
  const router = Router();
  const portal = new PortalService(prisma);
  const inReach = requireFileInReach(prisma, (p) => ({ contactChangeRequests: { some: { id: p.requestId } } }));
  router.param('requestId', (_req, _res, next, id: string) => next(UUID_RE.test(id) ? undefined : new ValidationError('Invalid requestId format.')));

  router.post('/:requestId/approve', authMiddleware, permissionMiddleware('portal:contact_approve'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await portal.approveContactChange({ tenantId, userId }, req.params.requestId) });
      } catch (err) { next(err); }
    });

  router.post('/:requestId/reject', authMiddleware, permissionMiddleware('portal:contact_approve'), inReach,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = (req as AuthenticatedRequest).user;
        res.json({ success: true, data: await portal.rejectContactChange({ tenantId, userId }, req.params.requestId) });
      } catch (err) { next(err); }
    });

  return router;
}
