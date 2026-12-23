import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient, Prisma, LeadActivityType, LeadStage } from '@prisma/client';
import { permissionMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { acceptedCase, dealWhere } from '../utils/deal.helper';

/** Mounted behind authMiddleware. Documentation and Process figures: their own /dashboard endpoints. */
export function createDashboardRouter(prisma: PrismaClient): Router {
  const router = Router();

  /**
   * GET /api/v1/dashboard/metrics — Sales figures over the leads the caller can see (same scope as the
   * Leads list). Overview and Pipeline both show these. winRate and avgVelocityDays are null when no deal
   * closed in the window; an expectedValue of 0 means "not entered", so each total has its WithoutValue count.
   */
  router.get('/metrics', permissionMiddleware('opportunity:view'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { user } = req as AuthenticatedRequest;
      const scope: Prisma.LeadWhereInput = { tenantId: user.tenantId, deletedAt: null, ...(await leadOwnerFilter(user, prisma)) };
      // One instant for every figure. AND, never a spread: scope and deal filters can both hold an OR.
      const now = new Date();
      const deals = (filter: Parameters<typeof dealWhere>[0]): Prisma.LeadWhereInput => ({ ...scope, AND: [dealWhere(filter, now)] });

      const [byStage, dealsWithoutValue, won, lostCount, openLeads, lastMoves] = await Promise.all([
        prisma.lead.groupBy({ by: ['stage'], where: deals('open'), _count: { _all: true }, _sum: { expectedValue: true } }),
        prisma.lead.count({ where: deals('no_value') }),
        // ponytail: averaged in app over the 90-day won rows; move to SQL if that set gets large.
        prisma.lead.findMany({
          where: deals('won'),
          select: { createdAt: true, expectedValue: true, docCases: { where: acceptedCase, orderBy: { acceptedAt: 'asc' }, select: { acceptedAt: true } } },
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
      const wonMs = won.reduce((sum, l) => sum + (l.docCases[0].acceptedAt!.getTime() - l.createdAt.getTime()), 0);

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

  return router;
}
