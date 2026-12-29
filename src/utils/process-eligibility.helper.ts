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

export type DeadlineRights = { workers: Set<string>; owners: Set<string>; docs: Set<string>; standIns: Set<string>; daters: Set<string>; checkers: Set<string>; held: Map<string, string[]> };

/**
 * Who in the firm may stand where behind a deadline, in one question: `workers` = componentAssigneeWhere, `owners` =
 * caseOwnerWhere, `docs` = active with doc:view, `checkers` = active and may check a filing or agree to a
 * stop, `standIns` = checkers who see every case in both departments, `daters` = active and may type a date. deadline-settings.test.ts holds it against the predicates above.
 */
export async function loadDeadlineRights(client: Prisma.TransactionClient, tenantId: string): Promise<DeadlineRights> {
  const rows = await client.$queryRaw<{ id: string; slugs: string[]; worker: boolean }[]>`
    SELECT u.id, array_agg(DISTINCT p.slug) AS slugs, bool_or(p.slug = 'process:assignable' AND NOT r."isSystem") AS worker
    FROM "User" u
    JOIN "UserRole" ur ON ur."userId" = u.id
    JOIN "Role" r ON r.id = ur."roleId" AND r."tenantId" = u."tenantId" AND r."deletedAt" IS NULL
    JOIN "RolePermission" rp ON rp."roleId" = r.id
    JOIN "Permission" p ON p.id = rp."permissionId"
    WHERE u."tenantId" = ${tenantId}::uuid AND u."deletedAt" IS NULL AND u.status = 'ACTIVE'
      AND p.slug IN ('process:assignable', 'process:view', 'process:case:view-all', 'process:assign', 'process:case:complete', 'doc:view', 'doc:case:view-all')
    GROUP BY u.id`;
  const who = (test: (r: { slugs: string[]; worker: boolean }) => boolean) => new Set(rows.filter(test).map(r => r.id));
  const has = (r: { slugs: string[] }, ...slugs: string[]) => slugs.every(s => r.slugs.includes(s));
  return {
    workers: who(r => r.worker && has(r, 'process:view')),
    owners: who(r => r.worker && has(r, 'process:view', 'process:case:view-all')),
    docs: who(r => has(r, 'doc:view')),
    standIns: who(r => has(r, 'process:case:view-all', 'doc:case:view-all', 'process:case:complete')),
    daters: who(r => has(r, 'process:assign')),
    checkers: who(r => has(r, 'process:case:view-all', 'process:case:complete')),
    held: new Map(rows.map(r => [r.id, r.slugs])),
  };
}
