import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, OpportunityStage, OpportunityCurrency, Prisma } from '@prisma/client';
import { authMiddleware, permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { OpportunityService } from '../services/opportunity.service';
import { ValidationError, ResourceNotFoundError } from '../types/exceptions';
import { buildOwnerFilter, isOrganizationAdmin, ScopeType } from '../utils/scope.helper';
import { leadOwnerFilter, parentLeadScope } from '../utils/lead-scope.helper';
import { contactScope } from '../services/contact.service';

export function createOpportunitiesRouter(prisma: PrismaClient): Router {
  const router = Router();
  const opportunityService = new OpportunityService(prisma);

  /**
   * Caller's scope WHERE fragment: the opportunity's own owner scope (no managerId delegation) AND,
   * for non-admins, its parent lead inside the caller's lead filter (the row embeds lead PII).
   */
  async function ownerFilterFor(req: Request): Promise<Prisma.OpportunityWhereInput> {
    const user = (req as AuthenticatedRequest).user;
    const { userId, scope, teamId, departmentId } = user;
    return {
      ...(await buildOwnerFilter((scope ?? 'OWN') as ScopeType, userId, teamId ?? null, departmentId ?? null, prisma)),
      ...(await parentLeadScope(user, prisma)),
    };
  }

  /** ABAC gate for /:id handlers: the opportunity must be inside the caller's scope, else 404. */
  async function assertInScope(req: Request): Promise<void> {
    const { tenantId } = (req as AuthenticatedRequest).user;
    const ownerFilter = await ownerFilterFor(req);
    const inScope = await prisma.opportunity.findFirst({
      where: { id: req.params.id, tenantId, deletedAt: null, ...ownerFilter },
      select: { id: true },
    });
    if (!inScope) throw new ResourceNotFoundError();
  }

  /** A referenced contact must be one a non-admin caller can address (contactScope), else 404. */
  async function assertContactVisible(req: Request, contactId: string | null | undefined): Promise<void> {
    const user = (req as AuthenticatedRequest).user;
    if (!contactId || await isOrganizationAdmin(prisma, user.userId)) return;
    const ok = await prisma.contact.findFirst({
      where: { id: contactId, tenantId: user.tenantId, deletedAt: null, AND: [await contactScope(user, prisma)] },
      select: { id: true },
    });
    if (!ok) throw new ResourceNotFoundError();
  }

  // ─── POST /api/v1/opportunities ───────────────────────────────────
  /** Create a new opportunity — requires opportunity:create */
  router.post(
    '/',
    authMiddleware,
    permissionMiddleware('opportunity:create'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const {
          leadId,
          contactId,
          ownerId,
          title,
          value,
          currency,
          opportunityTypeId,
          customOpportunityType,
          expectedCloseDate,
        } = req.body as {
          leadId: string;
          contactId?: string;
          ownerId?: string;
          title: string;
          value: number | string;
          currency?: OpportunityCurrency;
          opportunityTypeId?: string;
          customOpportunityType?: string;
          expectedCloseDate?: string;
        };

        if (!leadId || !title || value === undefined) {
          throw new ValidationError('leadId, title, and value are required.');
        }
        // The lead must be in the caller's own lead view; same 400 as the service's tenant check,
        // so a foreign lead is indistinguishable from a missing one.
        const leadVisible = await prisma.lead.findFirst({
          where: { id: leadId, tenantId, deletedAt: null, ...(await leadOwnerFilter((req as AuthenticatedRequest).user, prisma)) },
          select: { id: true },
        });
        if (!leadVisible) throw new ValidationError('Invalid lead.');
        await assertContactVisible(req, contactId);

        const opportunity = await opportunityService.createOpportunity(
          { tenantId, userId },
          {
            leadId,
            contactId,
            ownerId: ownerId ?? userId,
            title,
            value,
            currency,
            opportunityTypeId,
            customOpportunityType,
            expectedCloseDate: expectedCloseDate ? new Date(expectedCloseDate) : undefined,
          }
        );

        res.status(201).json(opportunity);
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/opportunities ────────────────────────────────────
  /**
   * List opportunities with dynamic ABAC scope filtering.
   * Scope is injected by permissionMiddleware from the permission manifest.
   */
  router.get(
    '/',
    authMiddleware,
    permissionMiddleware('opportunity:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = (req as AuthenticatedRequest).user;

        const stage = req.query.stage as OpportunityStage | undefined;
        const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
        const pageSize = Math.min(200, req.query.pageSize ? parseInt(req.query.pageSize as string, 10) : 50);

        if (stage && !Object.values(OpportunityStage).includes(stage)) {
          throw new ValidationError(
            `stage must be one of: ${Object.values(OpportunityStage).join(', ')}`
          );
        }

        const ownerFilter = await ownerFilterFor(req);

        const whereClause: Prisma.OpportunityWhereInput = {
          tenantId,
          deletedAt: { equals: null },
          ...ownerFilter,
        };

        if (stage) whereClause.stage = stage;

        const skip = (page - 1) * pageSize;
        const [data, total] = await Promise.all([
          prisma.opportunity.findMany({
            where: whereClause,
            skip,
            take: pageSize,
            orderBy: { createdAt: 'desc' },
            include: {
              lead: { select: { id: true, firstName: true, lastName: true, company: true } },
              contact: { select: { id: true, firstName: true, lastName: true } },
            },
          }),
          prisma.opportunity.count({ where: whereClause }),
        ]);

        res.json({ data, total, page, pageSize });
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── GET /api/v1/opportunities/:id ────────────────────────────────
  /** Get a single opportunity — requires opportunity:view */
  router.get(
    '/:id',
    authMiddleware,
    permissionMiddleware('opportunity:view'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertInScope(req);
        const opportunity = await opportunityService.getOpportunityById(
          { tenantId, userId },
          req.params.id
        );
        res.json(opportunity);
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── PUT /api/v1/opportunities/:id ────────────────────────────────
  /** Update opportunity metadata — requires opportunity:edit */
  router.put(
    '/:id',
    authMiddleware,
    permissionMiddleware('opportunity:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const {
          contactId,
          ownerId,
          title,
          value,
          currency,
          opportunityTypeId,
          customOpportunityType,
          expectedCloseDate,
        } = req.body as {
          contactId?: string;
          ownerId?: string;
          title?: string;
          value?: number | string;
          currency?: OpportunityCurrency;
          opportunityTypeId?: string;
          customOpportunityType?: string;
          expectedCloseDate?: string;
        };

        await assertInScope(req);
        await assertContactVisible(req, contactId);
        const opportunity = await opportunityService.updateOpportunity(
          { tenantId, userId },
          req.params.id,
          {
            contactId,
            ownerId,
            title,
            value,
            currency,
            opportunityTypeId,
            customOpportunityType,
            expectedCloseDate: expectedCloseDate ? new Date(expectedCloseDate) : undefined,
          },
          await ownerFilterFor(req)
        );

        res.json(opportunity);
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── PUT /api/v1/opportunities/:id/stage ─────────────────────────
  /** Advance opportunity stage — requires opportunity:edit */
  router.put(
    '/:id/stage',
    authMiddleware,
    permissionMiddleware('opportunity:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { stage, lostReason } = req.body as {
          stage: OpportunityStage;
          lostReason?: string;
        };

        if (!stage) throw new ValidationError('stage is required.');

        await assertInScope(req);
        const opportunity = await opportunityService.advanceStage(
          { tenantId, userId },
          req.params.id,
          stage,
          lostReason,
          await ownerFilterFor(req)
        );

        res.json(opportunity);
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── POST /api/v1/opportunities/:id/close ────────────────────────
  /** Close an opportunity — requires opportunity:edit */
  router.post(
    '/:id/close',
    authMiddleware,
    permissionMiddleware('opportunity:edit'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        const { outcome, lostReason } = req.body as {
          outcome: 'WON' | 'LOST';
          lostReason?: string;
        };

        if (!outcome || !['WON', 'LOST'].includes(outcome)) {
          throw new ValidationError('outcome must be WON or LOST.');
        }

        await assertInScope(req);
        const opportunity = await opportunityService.closeOpportunity(
          { tenantId, userId },
          req.params.id,
          { outcome, lostReason },
          await ownerFilterFor(req)
        );

        res.json(opportunity);
      } catch (err) {
        next(err);
      }
    }
  );

  // ─── DELETE /api/v1/opportunities/:id ────────────────────────────
  /** Soft-delete an opportunity — requires opportunity:delete */
  router.delete(
    '/:id',
    authMiddleware,
    permissionMiddleware('opportunity:delete'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { userId, tenantId } = (req as AuthenticatedRequest).user;
        await assertInScope(req);
        await opportunityService.deleteOpportunity({ tenantId, userId }, req.params.id, await ownerFilterFor(req));
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
