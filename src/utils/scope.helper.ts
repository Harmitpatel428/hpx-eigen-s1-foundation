/**
 * ABAC Scope Helper — builds Prisma ownerId filter fragments.
 *
 * Used by all CRM controllers (leads, contacts, opportunities) to enforce
 * data visibility based on the authenticated user's ScopeType.
 *
 * OWN          → records owned by the requesting user
 * TEAM         → records owned by any member of the user's team
 * DEPARTMENT   → records owned by any member of the user's department
 * ORGANIZATION → all tenant records (no ownership filter)
 */
import { PrismaClient, Prisma } from '@prisma/client';

export type ScopeType = 'OWN' | 'TEAM' | 'DEPARTMENT' | 'ORGANIZATION';

// Base filter — works for all CRM models (Contact, Opportunity, Lead without delegation)
export type OwnerFilter =
  | { ownerId: string }
  | { ownerId: { in: string[] } }
  | Record<string, never>;

// Lead-only extension — includes managerId for delegation-chain visibility
export type LeadOwnerFilter =
  | OwnerFilter
  | { OR: Array<{ ownerId: string } | { managerId: string }> };

/**
 * Permission that grants assigner visibility: OWN scope also covers leads the caller assigned to
 * someone else (Lead.managerId). Held by Sales Manager (seed). Lead.managerId is attribution
 * history, not an access grant, so it only counts while the caller's CURRENT roles grant this.
 */
export const ASSIGNER_VISIBILITY_SLUG = 'lead:view:assigned-by-me';

/**
 * Organization Admin = caller currently holds a non-deleted isSystem role in its own tenant.
 * Read on every call (UserRole/Role are not tenant-scoped by db.ts). Single source for the
 * lead-scope widening above and the create/import "default owner to creator" rule.
 */
export async function isOrganizationAdmin(prisma: PrismaClient, userId: string): Promise<boolean> {
  const admin = await prisma.userRole.findFirst({
    where: { userId, role: { isSystem: true, deletedAt: null, tenant: { users: { some: { id: userId } } } } },
    select: { roleId: true },
  });
  return !!admin;
}

/**
 * Build the ownerId where-clause fragment for a given ABAC scope.
 *
 * For TEAM and DEPARTMENT scopes, this fetches the member user IDs from the DB.
 * These results are NOT cached — they're expected to be small sets in practice
 * (<100 users per team/department). Add a Redis cache here in a future phase
 * if query profiling identifies this as a hot path.
 *
 * Pass includeManagerId=true only for Lead queries — Lead is the only model with
 * a managerId field. Even then, managerId is added for OWN scope only when the
 * caller currently holds ASSIGNER_VISIBILITY_SLUG through a live role.
 *
 * Lead mode (includeManagerId=true) is assigned-only: TEAM/DEPARTMENT/ORGANIZATION widen lead
 * visibility ONLY for Organization Admin (a current, non-deleted isSystem role in the caller's own
 * tenant). Every other caller gets the OWN branch whatever scope its roles were assigned at.
 * Unknown scopes still fail closed. Non-lead callers (contacts, opportunities) are unchanged.
 */
export async function buildOwnerFilter(
  scope: ScopeType, userId: string, teamId: string | null,
  departmentId: string | null, prisma: PrismaClient, includeManagerId: true
): Promise<LeadOwnerFilter>;
export async function buildOwnerFilter(
  scope: ScopeType, userId: string, teamId: string | null,
  departmentId: string | null, prisma: PrismaClient, includeManagerId?: false
): Promise<OwnerFilter>;
export async function buildOwnerFilter(
  scope: ScopeType,
  userId: string,
  teamId: string | null,
  departmentId: string | null,
  prisma: PrismaClient,
  includeManagerId = false
): Promise<LeadOwnerFilter> {
  // Read on every call (like the marker below), so a role add/remove reaches an open session on
  // its next request. UserRole/Role are not tenant-scoped by db.ts: the role must be in the
  // caller's own tenant.
  const sameTenant = { tenant: { users: { some: { id: userId } } } };
  if (includeManagerId && (scope === 'TEAM' || scope === 'DEPARTMENT' || scope === 'ORGANIZATION')) {
    if (!(await isOrganizationAdmin(prisma, userId))) scope = 'OWN';
  }

  switch (scope) {
    case 'OWN': {
      if (!includeManagerId) return { ownerId: userId };
      // Read the caller's current roles on every call, so removing the role takes effect on the
      // next request of an open session (the cached permission manifest is not consulted here).
      const assigner = await prisma.userRole.findFirst({
        where: {
          userId,
          role: { deletedAt: null, ...sameTenant, permissions: { some: { permission: { slug: ASSIGNER_VISIBILITY_SLUG } } } },
        },
        select: { roleId: true },
      });
      return assigner
        ? { OR: [{ ownerId: userId }, { managerId: userId }] }
        : { ownerId: userId };
    }

    case 'TEAM': {
      if (!teamId) {
        // User has no team — fall back to OWN scope
        return { ownerId: userId };
      }
      const members = await prisma.user.findMany({
        where: { teamId, deletedAt: { equals: null } },
        select: { id: true },
      });
      return { ownerId: { in: members.map((m) => m.id) } };
    }

    case 'DEPARTMENT': {
      if (!departmentId) {
        // User has no department — fall back to OWN scope
        return { ownerId: userId };
      }
      const members = await prisma.user.findMany({
        where: { departmentId, deletedAt: { equals: null } },
        select: { id: true },
      });
      return { ownerId: { in: members.map((m) => m.id) } };
    }

    case 'ORGANIZATION':
      // No ownership filter — user sees all tenant records
      return {};

    default:
      // Unrecognised scope: fail closed (match no record), never "all records".
      return { ownerId: { in: [] } };
  }
}

/**
 * Build the "assignee" narrowing conjuncts (Role/Assignee filter in the UI) —
 * AND'd onto the caller's own ABAC scope filter (buildOwnerFilter above),
 * never replacing it. Targets lead.ownerId specifically — the same field the
 * Leads page's Assignee filter uses — not an activity's actorUserId (who
 * logged it, a different question answered elsewhere, e.g. the MINE filter).
 *
 * Shared by the Leads list/export/stage-count endpoints and the Lead
 * Activities list endpoint so the two stay in sync instead of drifting.
 */
export async function buildAssigneeConjuncts(
  ownerId: string | undefined,
  roleId: string | undefined,
  tenantId: string,
  prisma: PrismaClient
): Promise<Prisma.LeadWhereInput[]> {
  const conjuncts: Prisma.LeadWhereInput[] = [];
  if (ownerId === 'UNASSIGNED') {
    conjuncts.push({ ownerId: null });
  } else if (ownerId) {
    conjuncts.push({ ownerId });
  }
  if (roleId) {
    // User/UserRole/Role are NOT tenant-scoped by db.ts — explicit tenant +
    // soft-delete filters here are load-bearing.
    const roleUsers = await prisma.userRole.findMany({
      where: { roleId, role: { tenantId, deletedAt: null } },
      select: { userId: true },
    });
    // `in: []` intentionally matches nothing when the role has no users.
    conjuncts.push({ ownerId: { in: roleUsers.map((u) => u.userId) } });
  }
  return conjuncts;
}
