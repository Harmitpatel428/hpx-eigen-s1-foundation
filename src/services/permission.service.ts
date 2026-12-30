/**
 * PermissionService — what someone may do, read from the database at every request (RBAC+ABAC).
 *
 * Nothing is remembered, so a role change counts at once. Until 30/12/2026 Redis kept the answer for an hour: it stood
 * 218 ms away on every request, and a right taken away while it was out of reach worked again when it came back.
 */
import { PrismaClient } from '@prisma/client';
import { AuthorizationDecision } from '../types/authorization';
import { AuthorizationError } from '../types/exceptions';

/** Compiled permission manifest: { [slug]: ScopeType } */
export type PermissionManifest = Record<string, string | AuthorizationDecision>;

export class PermissionService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Returns a flat object: { "lead:create": "TEAM", "opportunity:view": "OWN" } */
  getPermissionManifest(userId: string, tenantId: string): Promise<PermissionManifest> {
    return this.buildManifestFromDB(userId, tenantId);
  }

  /** No privilege escalation: nobody hands out a permission they don't hold. */
  async assertCanGrant(actorUserId: string, tenantId: string, slugs: string[]): Promise<void> {
    const held = await this.buildManifestFromDB(actorUserId, tenantId);
    if (slugs.some(slug => !(slug in held))) throw new AuthorizationError();
  }

  /**
   * One question: UserRole → Role → RolePermission → Permission. Through Prisma's relations it is four, one after the
   * other, and the server falls behind at 50 requests a second.
   *
   * Someone with a permission through several roles gets the widest reach. max() follows the order in which the
   * database type lists them: OWN < TEAM < DEPARTMENT < ORGANIZATION.
   */
  async buildManifestFromDB(userId: string, tenantId: string): Promise<PermissionManifest> {
    const [{ manifest }] = await this.prisma.$queryRaw<{ manifest: PermissionManifest }[]>`
      SELECT coalesce(jsonb_object_agg(slug, reach), '{}') AS manifest FROM (
        SELECT p.slug, max(ur."scopeType") AS reach
        FROM "UserRole" ur
        JOIN "Role" r ON r.id = ur."roleId" AND r."tenantId" = ${tenantId}::uuid AND r."deletedAt" IS NULL
        JOIN "RolePermission" rp ON rp."roleId" = r.id
        JOIN "Permission" p ON p.id = rp."permissionId"
        WHERE ur."userId" = ${userId}::uuid
        GROUP BY p.slug
      ) held`;
    return manifest;
  }
}
