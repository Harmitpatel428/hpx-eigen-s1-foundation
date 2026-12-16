import { Prisma } from '@prisma/client';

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
