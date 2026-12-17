import { Router, Request, Response } from 'express';
import { PrismaClient, Prisma } from '@prisma/client';
import { parentLeadScope } from '../utils/lead-scope.helper';

interface AuthenticatedRequest extends Request {
  user: {
    userId: string;
    tenantId: string;
    departmentId: string | null;
  };
}

/**
 * Maps department name to logical type for routing metrics.
 * Mirrors frontend logic exactly.
 */
function getDepartmentType(name: string): 'SALES' | 'PROCESS' | 'DOCUMENTATION' {
  const n = name.toLowerCase();
  if (n.includes('sales')) return 'SALES';
  if (n.includes('process')) return 'PROCESS';
  if (n.includes('documentation') || n.includes('doc')) return 'DOCUMENTATION';
  return 'SALES';
}

const DEPT_VIEW_PERMISSION = {
  SALES: 'opportunity:view',
  PROCESS: 'process:view',
  DOCUMENTATION: 'doc:view',
} as const;

export function createDashboardRouter(prisma: PrismaClient): Router {
  const router = Router();

  /**
   * GET /api/v1/dashboard/metrics
   * Returns department-specific KPIs.
   * Requires: Authorization: Bearer <token>
   * Optional: X-Department-Id (falls back to user's primary department)
   */
  router.get('/metrics', async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const { userId, tenantId, departmentId: legacyDeptId } = authReq.user;
      const requestedDeptId = req.headers['x-department-id'] as string || legacyDeptId;

      if (!requestedDeptId) {
        return res.status(400).json({
          success: false,
          error: { code: 'MISSING_DEPARTMENT', message: 'No department context available.' }
        });
      }

      // ─── UUID validation — guard against Postgres ::uuid cast crash ────
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!UUID_RE.test(requestedDeptId)) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_DEPARTMENT', message: 'Invalid department identifier format.' }
        });
      }

      // ─── Verify user exists in tenant (dept check is role-dependent) ────
      // Super admins can access any department's metrics.
      // Regular users are checked against their assigned department.
      const userRecord = await prisma.user.findFirst({
        where: {
          id: userId,
          tenantId,
          deletedAt: { equals: null },
        },
        select: { id: true, departmentId: true },
      });

      if (!userRecord) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Access denied.' }
        });
      }

      // Non-super-admin users can only access their own department
      const isSuperAdmin = (authReq as any).user?.permissions?.['*'] !== undefined
        || (authReq as any).user?.permissions?.['admin:all'] !== undefined;

      if (!isSuperAdmin && userRecord.departmentId !== requestedDeptId) { // null dept never matches -> 403
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Access denied to this department.' }
        });
      }

      // ─── Resolve department ────────────────────────────────────────
      const department = await prisma.department.findFirst({
        where: { id: requestedDeptId, tenantId },
        select: { id: true, name: true }
      });

      if (!department) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Department not found.' }
        });
      }

      const deptType = getDepartmentType(department.name);

      // Each department's KPIs need that department's view permission — otherwise any
      // authenticated user (incl. one with no department) could read any department's aggregates.
      const requiredSlug = DEPT_VIEW_PERMISSION[deptType];
      const grant = (authReq as any).user?.permissions?.[requiredSlug];
      if (!grant || (typeof grant === 'object' && !grant.allowed)) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Access denied.' }
        });
      }

      // ─── Route to metric generator ─────────────────────────────────
      let metrics: Record<string, unknown>;
      switch (deptType) {
        case 'SALES':
          metrics = await getSalesMetrics(prisma, tenantId, await parentLeadScope((authReq as any).user, prisma));
          break;
        case 'PROCESS':
          metrics = await getProcessMetrics(prisma, tenantId);
          break;
        case 'DOCUMENTATION':
          metrics = await getDocumentationMetrics(prisma, tenantId);
          break;
        default:
          metrics = await getSalesMetrics(prisma, tenantId, await parentLeadScope((authReq as any).user, prisma));
      }

      return res.json({
        success: true,
        data: metrics,
        meta: {
          departmentId: department.id,
          departmentName: department.name,
          departmentType: deptType,
          generatedAt: new Date().toISOString()
        }
      });

    } catch (error) {
      console.error('[DashboardRouter] GET /metrics failed:', error);
      return res.status(500).json({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'Failed to generate dashboard metrics.' }
      });
    }
  });

  return router;
}

// ─── SALES METRICS (Real data from existing schema) ─────────────────

/** `leadScope` from parentLeadScope: non-admins aggregate only opportunities on leads in their view ({} = admin). */
async function getSalesMetrics(prisma: PrismaClient, tenantId: string, leadScope: Prisma.OpportunityWhereInput) {
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const scoped = { tenantId, ...leadScope };
  const open: Prisma.OpportunityWhereInput = { ...scoped, stage: { notIn: ['CLOSED_WON', 'CLOSED_LOST'] } };
  const recent: Prisma.OpportunityWhereInput = { ...scoped, createdAt: { gte: ninetyDaysAgo } };

  const [
    pipelineAgg,
    activeDeals,
    recentCount,
    recentWon,
    wonRecent,
    byStage
  ] = await Promise.all([
    // Pipeline value: sum of open opportunities
    prisma.opportunity.aggregate({ where: open, _sum: { value: true } }),

    // Active deals count
    prisma.opportunity.count({ where: open }),

    // Win rate (last 90 days)
    prisma.opportunity.count({ where: recent }),
    prisma.opportunity.count({ where: { ...recent, stage: 'CLOSED_WON' } }),

    // Average velocity: days from created → closed (WON only, last 90 days).
    // ponytail: averaged in app over the 90-day won rows; move back to SQL if that set gets large.
    prisma.opportunity.findMany({
      where: { ...recent, stage: 'CLOSED_WON', closedAt: { not: null } },
      select: { createdAt: true, closedAt: true }
    }),

    // Per-stage breakdown of open pipeline — lets the frontend render the
    // momentum bars without fetching every opportunity row
    prisma.opportunity.groupBy({
      by: ['stage'],
      where: open,
      _count: { _all: true },
      _sum: { value: true }
    })
  ]);

  const avgDays = wonRecent.length
    ? wonRecent.reduce((s, o) => s + (o.closedAt!.getTime() - o.createdAt.getTime()), 0) / wonRecent.length / 86_400_000
    : 0;

  return {
    pipelineValue: pipelineAgg?._sum?.value?.toNumber() ?? 0,
    activeDeals,
    winRate: recentCount ? Math.round((recentWon * 10_000) / recentCount) / 100 : 0,
    avgVelocity: Math.round(avgDays),
    currency: 'INR',
    pipelineByStage: byStage.map(g => ({
      stage: g.stage,
      count: g._count._all,
      value: g._sum.value?.toNumber() ?? 0,
    }))
  };
}

// ─── PROCESS METRICS (Scaffolded — requires ProcessTask table) ──────

async function getProcessMetrics(prisma: PrismaClient, tenantId: string) {
  // NOTE: When ProcessTask table is added to schema, replace with real queries.
  // For now, return zero-state with correct shape so UI renders.

  return {
    activeTasks: 0,
    completionRate: 0,
    avgProcessingTime: 0,
    pendingVerifications: 0,
    unit: 'days',
    _note: 'ProcessTask table required for real metrics'
  };
}

// ─── DOCUMENTATION METRICS (Scaffolded — requires Document table) ────

async function getDocumentationMetrics(prisma: PrismaClient, tenantId: string) {
  // NOTE: When Document table is added to schema, replace with real queries.
  // For now, return zero-state with correct shape so UI renders.

  const stageWhere = { tenantId, timeline: { case: { deletedAt: null } } };
  const [overdueStages, atRiskStages] = await Promise.all([
    prisma.caseStage.count({ where: { ...stageWhere, slaState: 'OVERDUE' } }),
    prisma.caseStage.count({ where: { ...stageWhere, slaState: 'AT_RISK' } }),
  ]);

  return {
    overdueStages,
    atRiskStages,
    activeDrafts: 0,
    reviewTurnaround: 0,
    complianceRate: 0,
    pendingSignatures: 0,
    unit: 'hours',
    _note: 'Document table required for real metrics'
  };
}
