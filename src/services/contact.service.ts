import { PrismaClient, Prisma } from '@prisma/client';
import { AuthenticatedRequest } from '../middleware/auth.middleware';
import { leadOwnerFilter } from '../utils/lead-scope.helper';
import { leadInScope } from '../utils/atomic-scope';
import { isOrganizationAdmin } from '../utils/scope.helper';

type Caller = AuthenticatedRequest['user'];

/**
 * Contacts the caller may address. A lead-linked contact (the main one mirrors the lead's PII) only
 * while its parent lead passes the caller's lead filter. Lead-less contacts are Organization Admin only.
 * May return a top-level OR: compose it with AND, never spread it beside another OR.
 */
export async function contactScope(user: Caller, prisma: PrismaClient): Promise<Prisma.ContactWhereInput> {
  const viaLead = { lead: leadInScope(user.tenantId, await leadOwnerFilter(user, prisma)) };
  if (!(await isOrganizationAdmin(prisma, user.userId))) return viaLead;
  return { OR: [{ leadId: null }, viaLead] };
}
