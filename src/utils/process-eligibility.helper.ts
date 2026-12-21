import { Prisma, UserStatus } from '@prisma/client';

/**
 * Process eligibility predicates (single source of truth).
 * Role/UserRole are NOT tenant-scoped by db.ts, so the nested role.tenantId + deletedAt
 * filters are load-bearing.
 */

/** Holds `slug` via ANY non-deleted role of the tenant (system roles allowed). */
export function holdsPermissionWhere(tenantId: string, slug: string): Prisma.UserWhereInput {
  return {
    userRoles: {
      some: { role: { tenantId, deletedAt: null, permissions: { some: { permission: { slug } } } } },
    },
  };
}

/** E-component: active, non-deleted, non-system `process:assignable` role, and holds `process:view`. */
export function componentAssigneeWhere(tenantId: string): Prisma.UserWhereInput {
  return {
    tenantId,
    deletedAt: null,
    status: UserStatus.ACTIVE,
    AND: [
      {
        userRoles: {
          some: {
            role: {
              tenantId, deletedAt: null, isSystem: false,
              permissions: { some: { permission: { slug: 'process:assignable' } } },
            },
          },
        },
      },
      holdsPermissionWhere(tenantId, 'process:view'),
    ],
  };
}

/** E-owner: E-component that also holds `process:case:view-all`. Case-owner pool only. */
export function caseOwnerWhere(tenantId: string): Prisma.UserWhereInput {
  return {
    AND: [componentAssigneeWhere(tenantId), holdsPermissionWhere(tenantId, 'process:case:view-all')],
  };
}
