import { PrismaClient, DocCaseStatus, ProcessHandoffState, ProcessRequirementStatus } from '@prisma/client';
import { processCaseVisibilityWhere } from '../utils/process-case-visibility.helper';
import type { TenantContext } from './documentation.service';

/**
 * Phase 2b — Process operational reporting. Process:view-gated and visibility-scoped by the same
 * view-all/self rule as the queue (processCaseVisibilityWhere): a non-view-all caller sees only
 * metrics for cases assigned to them. Every metric reads a real source field; nothing is estimated.
 *
 *   timeInProcess      = processCompletedAt − processAcceptedAt over cases completed in the window
 *   completedInWindow  = count(processCompletedAt in window)
 *   blockedRequirements= count(DocCaseDocument.processRequirementStatus = BLOCKED on open cases)
 *   blockedCases       = distinct open cases carrying ≥1 blocked requirement
 *   overdueCases       = dueDate < now AND open AND Process-owned
 *   stageCycleTime     = tenant-wide StagePerformanceSummary rows (engine-maintained; empty when off)
 */

const CASE_TERMINAL: DocCaseStatus[] = [DocCaseStatus.CLOSED, DocCaseStatus.CANCELLED, DocCaseStatus.CLOSED_NO_DOCS];
const PROCESS_OWNED: ProcessHandoffState[] = [ProcessHandoffState.PENDING_REVIEW, ProcessHandoffState.ACCEPTED];
const DAY_MS = 86_400_000;
const round1 = (n: number) => Math.round(n * 10) / 10;

function durationStats(days: number[]): { avgDays: number; medianDays: number; sampleCount: number } {
  const n = days.length;
  if (n === 0) return { avgDays: 0, medianDays: 0, sampleCount: 0 };
  const sorted = [...days].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { avgDays: round1(days.reduce((s, x) => s + x, 0) / n), medianDays: round1(median), sampleCount: n };
}

export class ProcessReportsService {
  constructor(private readonly prisma: PrismaClient) {}

  async summary(ctx: TenantContext, opts: { from?: Date; to?: Date; restrictToUserId?: string } = {}) {
    const now = new Date();
    const to = opts.to ?? now;
    const from = opts.from ?? new Date(to.getTime() - 30 * DAY_MS); // default: last 30 days
    const base = { tenantId: ctx.tenantId, deletedAt: null, ...processCaseVisibilityWhere(opts.restrictToUserId) };
    const openCase = { ...base, status: { notIn: CASE_TERMINAL } };

    const [completedRows, completedInWindow, blockedRequirements, blockedCaseRows, overdueCases, stageSummaries] =
      await Promise.all([
        this.prisma.docCase.findMany({
          where: { ...base, processAcceptedAt: { not: null }, processCompletedAt: { not: null, gte: from, lte: to } },
          select: { processAcceptedAt: true, processCompletedAt: true },
        }),
        this.prisma.docCase.count({ where: { ...base, processCompletedAt: { gte: from, lte: to } } }),
        this.prisma.docCaseDocument.count({
          where: { tenantId: ctx.tenantId, deletedAt: null, processRequirementStatus: ProcessRequirementStatus.BLOCKED, case: openCase },
        }),
        this.prisma.docCaseDocument.findMany({
          where: { tenantId: ctx.tenantId, deletedAt: null, processRequirementStatus: ProcessRequirementStatus.BLOCKED, case: openCase },
          select: { caseId: true }, distinct: ['caseId'],
        }),
        this.prisma.docCase.count({
          where: { ...base, dueDate: { lt: now }, status: { notIn: CASE_TERMINAL }, processHandoffState: { in: PROCESS_OWNED } },
        }),
        this.prisma.stagePerformanceSummary.findMany({
          where: { tenantId: ctx.tenantId, caseTypeId: null },
          select: { stageKey: true, medianDays: true, recentMedianDays: true, sampleCount: true },
          orderBy: { stageKey: 'asc' },
        }),
      ]);

    const days = completedRows.map(
      (r) => (r.processCompletedAt!.getTime() - r.processAcceptedAt!.getTime()) / DAY_MS,
    );

    return {
      window: { from, to },
      timeInProcess: durationStats(days),
      completedInWindow,
      blockedRequirements,
      blockedCases: blockedCaseRows.length,
      overdueCases,
      stageCycleTime: stageSummaries,
    };
  }
}
