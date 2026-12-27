/**
 * PermissionService — RBAC+ABAC permission resolution with Redis version caching.
 *
 * Cache strategy (thundering-herd safe):
 *   Redis key: tenant:{tenantId}:perm_version  (integer, no TTL)
 *   Redis key: tenant:{tenantId}:user:{userId}:perms:{release}:v{version}  (JSON, TTL = 3600s)
 *
 * On any role/assignment change: INCR perm_version.
 * Stale vN keys are orphaned and expire via TTL.
 * Next request misses vN+1, rebuilds from DB, caches vN+1.
 */
import { PrismaClient } from '@prisma/client';
import { redisGet, redisSet, redisIncr, redisKeys } from '../redis';
import { AuthorizationDecision } from '../types/authorization';
import { AuthorizationError } from '../types/exceptions';

/** Compiled permission manifest: { [slug]: ScopeType } */
export type PermissionManifest = Record<string, string | AuthorizationDecision>;

const PERM_CACHE_TTL = 3600; // seconds
/** The version each firm had at its last request: only a guess at what to ask for, never an answer. */
const lastVersion = new Map<string, number>();

export class PermissionService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Fetch or build the permission manifest for a user.
   * Returns a flat object: { "lead:create": "TEAM", "opportunity:view": "OWN" }
   *
   * Cache miss path:
   *   1. Read perm_version from Redis (default 1 if missing)
   *   2. Check user perms key for that version
   *   3. On miss, build from DB and cache
   */
  async getPermissionManifest(
    userId: string,
    tenantId: string
  ): Promise<PermissionManifest> {
    // The version, and with it, in the same trip, the manifest of the version seen last. Redis may be far away,
    // and every request asks. The version read now decides: a manifest of another one is never used.
    const guess = lastVersion.get(tenantId) ?? 1;
    const [versionStr, guessed] = await Promise.all([
      redisGet(redisKeys.permVersion(tenantId)),
      redisGet(redisKeys.userPerms(tenantId, userId, guess)),
    ]);
    const version = versionStr ? parseInt(versionStr, 10) : 1; // 1 if Redis is unavailable or the key is missing
    lastVersion.set(tenantId, version);

    const cacheKey = redisKeys.userPerms(tenantId, userId, version);
    const cached = version === guess ? guessed : await redisGet(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as PermissionManifest;
      } catch {
        // Corrupt cache — fall through to DB
      }
    }

    // Cache miss — build from DB
    const manifest = await this.buildManifestFromDB(userId, tenantId);

    if (Object.keys(manifest).length === 0) {
      return manifest;
    }

    // Write to Redis (non-blocking — failure is non-fatal)
    await redisSet(cacheKey, JSON.stringify(manifest), PERM_CACHE_TTL);

    // Ensure perm_version key exists in Redis for future invalidations
    if (!versionStr) {
      await redisSet(redisKeys.permVersion(tenantId), String(version));
    }

    return manifest;
  }

  /**
   * Pre-loads the user permissions into the Redis cache.
   * Useful during login or email verification to ensure cache is hot.
   */
  async loadUserPermissions(userId: string, tenantId: string): Promise<void> {
    await this.getPermissionManifest(userId, tenantId);
  }

  /**
   * Invalidate all cached permissions for a tenant by incrementing perm_version.
   * All existing vN user-permission keys will be orphaned and expire via TTL.
   * Call this whenever a Role, RolePermission, or UserRole is mutated.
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
   * Build permission manifest directly from DB.
   * Joins: UserRole → Role → RolePermission → Permission
   *
   * The effective scope for a permission slug is the MOST PERMISSIVE scope
   * across all roles assigned to the user (ORGANIZATION > DEPARTMENT > TEAM > OWN).
   */
  async buildManifestFromDB(
    userId: string,
    tenantId: string
  ): Promise<PermissionManifest> {
    const scopeOrder: Record<string, number> = {
      OWN: 1,
      TEAM: 2,
      DEPARTMENT: 3,
      ORGANIZATION: 4,
    };

    // Fetch user's active role assignments for this tenant
    const userRoles = await this.prisma.userRole.findMany({
      where: {
        userId,
        role: { tenantId, deletedAt: { equals: null } },
      },
      select: {
        scopeType: true,
        role: {
          select: {
            permissions: {
              select: { permission: { select: { slug: true } } },
            },
          },
        },
      },
    });

    const manifest: PermissionManifest = {};

    for (const userRole of userRoles) {
      for (const rp of userRole.role.permissions) {
        const slug = rp.permission.slug;
        const scope = userRole.scopeType;

        // Keep the most permissive scope if this slug appears in multiple roles
        const existing = manifest[slug];
        if (
          !existing ||
          (scopeOrder[scope] ?? 0) > (scopeOrder[existing as string] ?? 0)
        ) {
          manifest[slug] = scope;
        }
      }
    }

    return manifest;
  }
}
