import { DocCaseStatus, Prisma, ProcessHandoffState } from '@prisma/client';
import { componentAssigneeWhere } from './process-eligibility.helper';

/** The three Process-relevant case statuses the Process queue surfaces. */
export const PROCESS_QUEUE_STATUSES: DocCaseStatus[] = [
  DocCaseStatus.PENDING_PROCESS_REVIEW,
  DocCaseStatus.TRANSFERRED_TO_PROCESS,
  DocCaseStatus.RETURNED_TO_DOCUMENTATION,
];

/**
 * "This case was at some point handed to Process" — the other half of Process visibility
 * (processCaseVisibilityWhere is the ownership half). `transferredAt` is set by every transfer and
 * never cleared, so it keeps cases closed before handoff states existed. Add it as an `AND: [...]`
 * entry — spreading its `OR` can overwrite another scope rule.
 */
export const handedToProcessWhere: Prisma.DocCaseWhereInput = {
  OR: [
    { status: { in: PROCESS_QUEUE_STATUSES } },
    { processHandoffState: { not: ProcessHandoffState.NONE } },
    { transferredAt: { not: null } },
  ],
};

/**
 * Process-queue visibility: a caller WITHOUT `process:case:view-all` sees only
 * the cases assigned to them (processAssignedTo = self). Full-queue callers
 * (Process Manager / admin) pass `undefined` → no extra filter.
 *
 * Always AND'd with tenantId + deletedAt: null + the Process status set by the
 * caller. Mirrors doc-case-visibility.helper.ts (narrower — Process cares only
 * about its own assignment, not Sales ownership or the doc assignee).
 */
export function processCaseVisibilityWhere(restrictToUserId?: string): Prisma.DocCaseWhereInput {
  return restrictToUserId ? processAssigneeIs(restrictToUserId) : {};
}

/**
 * "This case is assigned to `userId` in Process" — counted only while the user CURRENTLY holds a role
 * granting `process:assignable` (the Process assignee pool). processAssignedTo is attribution: after a
 * move out of Process the old assignment stops granting on the next request; given the role back, it
 * counts again. Evaluated in the same query (EXISTS on the user's current roles), so no caller passes
 * role state in. The single definition — every Process-assignment predicate uses it.
 */
export function processAssigneeIs(userId: string): Prisma.DocCaseWhereInput {
  return {
    processAssignedTo: userId,
    tenant: {
      users: {
        some: {
          id: userId,
          deletedAt: null,
          userRoles: { some: { role: { deletedAt: null, permissions: { some: { permission: { slug: 'process:assignable' } } } } } },
        },
      },
    },
  };
}

/**
 * Files a Process caller may open. Without `process:case:view-all`: every file of a case assigned to them,
 * plus the files of requirements linked to a component assigned to them (the same component, case and role
 * rules as GET /process/components/:id). Nothing else on that case. AND it with tenantId and handedToProcessWhere.
 */
export function processFileVisibilityWhere(tenantId: string, restrictToUserId?: string): Prisma.DocumentWhereInput {
  if (!restrictToUserId) return {};
  return {
    OR: [
      { case: processAssigneeIs(restrictToUserId) },
      {
        case: {
          status: DocCaseStatus.TRANSFERRED_TO_PROCESS,
          tenant: { users: { some: { id: restrictToUserId, ...componentAssigneeWhere(tenantId) } } },
        },
        requirement: {
          deletedAt: null,
          componentSources: {
            some: {
              deletedAt: null,
              policyComponent: { deletedAt: null, assignedTo: restrictToUserId, policyAssignment: { deletedAt: null } },
            },
          },
        },
      },
    ],
  };
}
