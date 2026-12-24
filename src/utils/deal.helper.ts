/**
 * A "deal" on Overview and Pipeline is a lead. This is the only definition: the figures (GET /dashboard/metrics)
 * and the lists their cards open (GET /leads?deal=) both use it, so they cannot disagree.
 *
 * - won:  Documentation accepted the lead's handoff (DocCase.handoffState ACCEPTED, dated acceptedAt).
 *         A case returned to Sales leaves ACCEPTED, so its lead is an open deal again.
 * - lost: moved to Disqualified and not won.
 * - open: neither. Its value is Lead.expectedValue, where 0 (the column default) means "not entered".
 */
import { HandoffState, LeadActivityType, LeadStage, Prisma } from '@prisma/client';

export const DEAL_FILTERS = ['open', 'no_value', 'won', 'lost', 'closed'] as const;
export type DealFilter = (typeof DEAL_FILTERS)[number];

/** won, lost and closed cover this many days. */
export const DEAL_WINDOW_DAYS = 90;

/** The handoff that makes a lead a won deal. */
export const acceptedCase = { deletedAt: null, handoffState: HandoffState.ACCEPTED } satisfies Prisma.DocCaseWhereInput;

/** Lead filter for a deal state. AND it with the caller's tenant and scope; it carries neither. */
export function dealWhere(filter: DealFilter, now = new Date()): Prisma.LeadWhereInput {
  const since = new Date(now.getTime() - DEAL_WINDOW_DAYS * 86_400_000);
  const open: Prisma.LeadWhereInput = {
    stage: { notIn: [LeadStage.DISQUALIFIED, LeadStage.CONVERTED] }, // CONVERTED: legacy stage, already closed
    docCases: { none: acceptedCase },
  };
  const won: Prisma.LeadWhereInput = { docCases: { some: { ...acceptedCase, acceptedAt: { gte: since } } } };
  const lost: Prisma.LeadWhereInput = {
    stage: LeadStage.DISQUALIFIED,
    docCases: { none: acceptedCase },
    OR: [
      { leadActivities: { some: {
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
