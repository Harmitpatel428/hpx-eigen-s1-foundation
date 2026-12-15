import { Prisma } from '@prisma/client';

/**
 * Union scope for Documentation cases: a caller WITHOUT `doc:case:view-all`
 * sees only cases whose lead is assigned to them (Lead.ownerId — what the
 * Documentation "Assign" action writes), cases process-assigned to them, and
 * cases they accepted (DocCase.assignedTo) while the lead has no assignee yet:
 * once the lead is assigned, that assignment supersedes the accept, or the
 * acceptor would keep seeing a lead assigned to someone else.
 * `restrictToUserId` is undefined for full-queue callers (no filter).
 * The only copy of this rule: every Documentation case/document read uses it.
 */
export function docCaseVisibilityWhere(restrictToUserId?: string): Prisma.DocCaseWhereInput {
  if (!restrictToUserId) return {};
  return {
    OR: [
      { assignedTo: restrictToUserId, lead: { ownerId: null } },
      { processAssignedTo: restrictToUserId },
      { lead: { ownerId: restrictToUserId } },
    ],
  };
}
