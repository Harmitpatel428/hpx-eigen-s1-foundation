/**
 * PermissionService — what someone may do, read from the database at every request (RBAC+ABAC).
 *
 * Nothing is remembered, so a role change counts at once. Until 30/12/2026 Redis kept the answer for an hour: it stood
 * 218 ms away on every request, and a right taken away while it was out of reach worked again when it came back.
 */
import { PrismaClient } from '@prisma/client';
import { redisIncr, redisKeys } from '../redis';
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

  /**
   * This release remembers nothing, but the one before it does: while both run during a deploy, and after a rollback,
   * it must not go on with rights from before a change. Goes together with Redis.
   */
  async invalidatePermissionCache(tenantId: string): Promise<void> {
    const key = redisKeys.permVersion(tenantId);
    const result = await redisIncr(key);
    if (result === null) {
      process.stderr.write(`[PermissionService] Cache invalidation skipped for key ${key} — Redis unavailable.\n`);
    }
  }

  /** No privilege escalation: nobody hands out a permission they don't hold. Reads the DB, not the cache. */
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
