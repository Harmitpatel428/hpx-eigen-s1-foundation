/**
 * A "deal" on Overview and Pipeline is a lead. This is the only definition: the figures (GET /dashboard/metrics)
 * and the lists their cards open (GET /leads?deal=) both use it, so they cannot disagree.
 *
 * - won:  Documentation accepted the lead's handoff (DocCase.handoffState ACCEPTED, dated acceptedAt), or opened
 *         the case itself, so there was no handoff to accept (NONE, dated createdAt).
 *         A case returned to Sales leaves both states, so its lead is an open deal again.
 * - lost: moved to Disqualified and not won.
 * - open: neither. Its value is Lead.expectedValue, where 0 (the column default) means "not entered".
 */
import { HandoffState, LeadActivityType, LeadStage, Prisma } from '@prisma/client';

export const DEAL_FILTERS = ['open', 'no_value', 'won', 'lost', 'closed'] as const;
export type DealFilter = (typeof DEAL_FILTERS)[number];

/** won, lost and closed cover this many days. */
export const DEAL_WINDOW_DAYS = 90;

/** The case that makes a lead a won deal. */
export const wonCase = { deletedAt: null, handoffState: { in: [HandoffState.ACCEPTED, HandoffState.NONE] } } satisfies Prisma.DocCaseWhereInput;

/** When the case made its lead a won deal; null when it did not. */
export const wonAt = (c: { handoffState: HandoffState; acceptedAt: Date | null; createdAt: Date }): Date | null =>
  c.handoffState === HandoffState.ACCEPTED ? c.acceptedAt : c.handoffState === HandoffState.NONE ? c.createdAt : null;

/**
 * Lead filter for a deal state. AND it with the caller's tenant and scope; it carries neither. The tenant given here only
 * keeps the look at files and activities inside the firm: without it the database reads those of every firm.
 */
export function dealWhere(tenantId: string, filter: DealFilter, now = new Date()): Prisma.LeadWhereInput {
  const since = new Date(now.getTime() - DEAL_WINDOW_DAYS * 86_400_000);
  const open: Prisma.LeadWhereInput = {
    stage: { notIn: [LeadStage.DISQUALIFIED, LeadStage.CONVERTED] }, // CONVERTED: legacy stage, already closed
    docCases: { none: { tenantId, ...wonCase } },
  };
  const won: Prisma.LeadWhereInput = { docCases: { some: { tenantId, deletedAt: null, OR: [
    { handoffState: HandoffState.ACCEPTED, acceptedAt: { gte: since } },
    { handoffState: HandoffState.NONE, createdAt: { gte: since } },
  ] } } };
  const lost: Prisma.LeadWhereInput = {
    stage: LeadStage.DISQUALIFIED,
    docCases: { none: { tenantId, ...wonCase } },
    OR: [
      { leadActivities: { some: {
        tenantId,
        type: LeadActivityType.STAGE_CHANGE, deletedAt: null, createdAt: { gte: since },
        metadata: { path: ['to'], equals: LeadStage.DISQUALIFIED },
      } } },
      // Imports write no stage activity; a lead created inside the window was also lost inside it.
      { createdAt: { gte: since } },
    ],
  };
  return {
    open,
    no_value: { ...open, expectedValue: 0 },
    won,
    lost,
    closed: { OR: [won, lost] },
  }[filter];
}
