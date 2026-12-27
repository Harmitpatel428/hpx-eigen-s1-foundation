import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, Prisma, LeadActivityType, LeadPriority, LeadSource, LeadStage } from '@prisma/client';
import { permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { buildAssigneeConjuncts } from '../utils/scope.helper';
import { ValidationError } from '../types/exceptions';
import { dealWhere, wonAt, wonCase } from '../utils/deal.helper';
import { clientJourneys } from '../services/client-journeys.service';
import { clientLine, followUpsDue } from '../services/client-line.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ?source= &priority= &ownerId= (or UNASSIGNED) &roleId= — the Leads list's filters. They only ever narrow. */
async function leadFilters(query: Request['query'], tenantId: string, prisma: PrismaClient): Promise<Prisma.LeadWhereInput[]> {
  const { source, priority, ownerId, roleId } = query as Record<string, string | undefined>;
  if (source && !Object.values(LeadSource).includes(source as LeadSource)) {
    throw new ValidationError(`source must be one of: ${Object.values(LeadSource).join(', ')}`);
  }
  if (priority && !Object.values(LeadPriority).includes(priority as LeadPriority)) {
    throw new ValidationError(`priority must be one of: ${Object.values(LeadPriority).join(', ')}`);
  }
  if (ownerId && ownerId !== 'UNASSIGNED' && !UUID_RE.test(ownerId)) throw new ValidationError('Invalid ownerId.');
  if (roleId && !UUID_RE.test(roleId)) throw new ValidationError('Invalid roleId.');
  return [
    ...(source ? [{ source: source as LeadSource }] : []),
    ...(priority ? [{ priority: priority as LeadPriority }] : []),
    ...await buildAssigneeConjuncts(ownerId, roleId, tenantId, prisma),
  ];
}

/** Mounted behind authMiddleware. Documentation and Process figures: their own /dashboard endpoints. */
export function createDashboardRouter(prisma: PrismaClient): Router {
  const router = Router();

  /**
   * GET /api/v1/dashboard/metrics — Sales figures over the leads the caller can see (same scope as the
   * Leads list). Overview and Pipeline both show these. winRate and avgVelocityDays are null when no deal
   * closed in the window; an expectedValue of 0 means "not entered", so each total has its WithoutValue count.
   * Takes the Leads list's source, priority and assignee filters.
   */
  router.get('/metrics', permissionMiddleware('opportunity:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { user } = req as AuthenticatedRequest;
      const scope: Prisma.LeadWhereInput = { tenantId: user.tenantId, deletedAt: null, ...(await leadOwnerFilter(user, prisma)) };
      const filters = await leadFilters(req.query, user.tenantId, prisma);
      // One instant for every figure. AND, never a spread: scope and deal filters can both hold an OR.
      const now = new Date();
      const deals = (filter: Parameters<typeof dealWhere>[1]): Prisma.LeadWhereInput => ({ ...scope, AND: [dealWhere(user.tenantId, filter, now), ...filters] });

      const [byStage, dealsWithoutValue, won, lostCount, openLeads, lastMoves] = await Promise.all([
        prisma.lead.groupBy({ by: ['stage'], where: deals('open'), _count: { _all: true }, _sum: { expectedValue: true } }),
        prisma.lead.count({ where: deals('no_value') }),
        // ponytail: averaged in app over the 90-day won rows; move to SQL if that set gets large.
        prisma.lead.findMany({
          where: deals('won'),
          select: { createdAt: true, expectedValue: true, docCases: { where: wonCase, select: { handoffState: true, acceptedAt: true, createdAt: true } } },
        }),
        prisma.lead.count({ where: deals('lost') }),
        // ponytail: one small row per open deal, averaged in app; move to SQL if open deals reach tens of thousands.
        prisma.lead.findMany({ where: deals('open'), select: { id: true, stage: true, createdAt: true } }),
        prisma.leadActivity.groupBy({
          by: ['leadId'],
          where: { tenantId: user.tenantId, type: LeadActivityType.STAGE_CHANGE, deletedAt: null, lead: deals('open') },
          _max: { createdAt: true },
        }),
      ]);

      const wonCount = won.length;
      const closed = wonCount + lostCount;
      const wonMs = won.reduce((sum, l) => sum + (wonAt(l.docCases[0])!.getTime() - l.createdAt.getTime()), 0);

      // In its stage since the last move, or since creation when it never moved.
      const movedAt = new Map(lastMoves.map(a => [a.leadId, a._max.createdAt]));
      const avgDaysInStage = (stage: LeadStage): number => {
        const waits = openLeads.filter(l => l.stage === stage).map(l => now.getTime() - (movedAt.get(l.id) ?? l.createdAt).getTime());
        return waits.length ? Math.max(0, Math.round((waits.reduce((a, b) => a + b, 0) / waits.length / 86_400_000) * 10) / 10) : 0;
      };

      res.json({
        success: true,
        data: {
          pipelineValue: byStage.reduce((sum, g) => sum.plus(g._sum.expectedValue ?? 0), new Prisma.Decimal(0)).toNumber(),
          activeDeals: byStage.reduce((n, g) => n + g._count._all, 0),
          dealsWithoutValue,
          wonCount,
          wonValue: won.reduce((sum, l) => sum.plus(l.expectedValue), new Prisma.Decimal(0)).toNumber(),
          wonWithoutValue: won.filter(l => l.expectedValue.isZero()).length,
          lostCount,
          winRate: closed ? Math.round((wonCount * 1000) / closed) / 10 : null,
          avgVelocityDays: wonCount ? Math.round((wonMs / wonCount / 86_400_000) * 10) / 10 : null,
          currency: 'INR',
          pipelineByStage: byStage.map(g => ({ stage: g.stage, count: g._count._all, value: g._sum.expectedValue?.toNumber() ?? 0, avgDaysInStage: avgDaysInStage(g.stage) })),
        },
      });
    } catch (err) { next(err); }
  });

  /**
   * GET /api/v1/dashboard/line — the clients in progress and their overdue follow-ups, for the departments
   * the caller can view (lead:view, doc:view, process:view; 403 with none), each in that department's own scope.
   */
  router.get('/line', async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ success: true, data: await clientLine(prisma, (req as AuthenticatedRequest).user) });
    } catch (err) { next(err); }
  });

  /** GET /api/v1/dashboard/follow-ups: [{ department, late, today }] for the account menu. Same departments, scopes and 403. */
  router.get('/follow-ups', async (req: Request, res: Response) => {
    res.json({ success: true, data: await followUpsDue(prisma, (req as AuthenticatedRequest).user) });
  });

  /** GET /api/v1/dashboard/journeys — how those clients got there over the last 90 days. Same departments, scopes and 403. */
  router.get('/journeys', async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ success: true, data: await clientJourneys(prisma, (req as AuthenticatedRequest).user) });
    } catch (err) { next(err); }
  });

  return router;
}
