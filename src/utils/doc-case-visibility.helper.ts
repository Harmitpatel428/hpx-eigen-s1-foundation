import { Prisma, PrismaClient } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import { processAssigneeIs } from './process-case-visibility.helper';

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
      processAssigneeIs(restrictToUserId),
      { lead: { ownerId: restrictToUserId } },
    ],
  };
}

/**
 * Leads reachable through a Documentation case the caller can see — the Documentation queue's
 * "Assign" action (POST /leads/bulk-assign) works on these, e.g. a handed-off lead still owned by
 * Sales. Same contract as case detail: doc:view, plus doc:case:view-all or the rule above. null when
 * the caller has no doc:view (no case path at all).
 */
export function leadViaVisibleCaseWhere(user: AuthenticatedRequest['user']): Prisma.LeadWhereInput | null {
  if (!granted(user.permissions['doc:view'])) return null;
  const restrictToUserId = granted(user.permissions['doc:case:view-all']) ? undefined : user.userId;
  return { docCases: { some: { tenantId: user.tenantId, deletedAt: null, AND: [docCaseVisibilityWhere(restrictToUserId)] } } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const granted = (v: unknown) => typeof v === 'string' || (!!v && (v as { allowed?: boolean }).allowed === true);

/**
 * Case-context lead read (the case view's address/contacts panel): the lead is readable when the
 * request names a Documentation case (?caseId=) that belongs to this lead and that the caller can
 * see under the same contract as case detail — doc:view, plus doc:case:view-all or the rule above.
 * Anything else (no/malformed caseId, another lead's case, an invisible case) returns false and the
 * caller falls back to its normal lead scope.
 */
export async function leadReadableViaCase(
  user: AuthenticatedRequest['user'], prisma: PrismaClient, leadId: string, caseId: unknown,
): Promise<boolean> {
  if (typeof caseId !== 'string' || !UUID.test(caseId) || !granted(user.permissions['doc:view'])) return false;
  const restrictToUserId = granted(user.permissions['doc:case:view-all']) ? undefined : user.userId;
  const found = await prisma.docCase.findFirst({
    where: {
      id: caseId, leadId, tenantId: user.tenantId, deletedAt: null, lead: { deletedAt: null },
      AND: [docCaseVisibilityWhere(restrictToUserId)],
    },
    select: { id: true },
  });
  return !!found;
}
