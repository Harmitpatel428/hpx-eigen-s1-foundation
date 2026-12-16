import { PrismaClient, Prisma, ScopeType } from '@prisma/client';
import { AdminLockoutService } from './admin-lockout.service';
import { AuditService } from './audit.service';
import { PermissionService } from './permission.service';
import { ValidationError, ResourceNotFoundError, ConflictError } from '../types/exceptions';

export type RoleAssignment = { roleId: string; scopeType: ScopeType };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPES = Object.values(ScopeType) as string[];
const keyOf = (a: RoleAssignment) => `${a.roleId}:${a.scopeType}`;
const sameSet = (a: RoleAssignment[], b: RoleAssignment[]) => {
  const A = new Set(a.map(keyOf));
  return A.size === b.length && b.every(x => A.has(keyOf(x)));
};

/** A request body's role set: unique role ids, known scopes. Anything else is a 400. */
export function parseAssignments(v: unknown, field: string): RoleAssignment[] {
  if (!Array.isArray(v)) throw new ValidationError(`${field} must be a list of { roleId, scopeType }.`);
  const out = v.map((x: any) => {
    if (!x || typeof x.roleId !== 'string' || !UUID_RE.test(x.roleId) || !SCOPES.includes(x.scopeType)) {
      throw new ValidationError(`${field} must be a list of { roleId, scopeType } with a known scopeType.`);
    }
    return { roleId: x.roleId.toLowerCase(), scopeType: x.scopeType as ScopeType };
  });
  if (new Set(out.map(a => a.roleId)).size !== out.length) throw new ValidationError(`${field} lists a role twice.`);
  return out;
}

/**
 * Role transition: replace a user's whole role set (and optionally their department) in one
 * transaction — compare-and-set against the set the admin was looking at (`from`).
 *  - current == to (and department already as asked) → no-op: idempotent retry.
 *  - current != from → 409: the roles changed underneath; nothing is written.
 *  - every target role must be in the tenant and assigned at one of its allowedScopes → else 400.
 *  - the tenant keeps at least one active role:manage holder (422 otherwise).
 *  - one audit row and one permission-cache bump per applied change; the moved user's open sessions
 *    resolve the new roles on their next request.
 */
export class RoleTransitionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly adminLockout = new AdminLockoutService(prisma),
    private readonly audit = new AuditService(prisma),
    private readonly permissions = new PermissionService(prisma),
  ) {}

  async transition(
    ctx: { tenantId: string; actorUserId: string; actorIp?: string; actorUserAgent?: string },
    userId: string,
    input: { from: RoleAssignment[]; to: RoleAssignment[]; departmentId?: string | null },
  ) {
    const { tenantId } = ctx;
    // Does the target set still grant role:manage? If not, the last-admin guard must hold.
    const targetManages = input.to.length > 0 && !!(await this.prisma.rolePermission.findFirst({
      where: { roleId: { in: input.to.map(a => a.roleId) }, role: { tenantId, deletedAt: null }, permission: { slug: 'role:manage' } },
      select: { roleId: true },
    }));

    const apply = async (tx: Prisma.TransactionClient) => {
      const locked = await tx.$queryRaw<Array<{ departmentId: string | null }>>`
        SELECT "departmentId" FROM "User"
        WHERE id = ${userId}::uuid AND "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL
        FOR UPDATE`;
      if (!locked[0]) throw new ResourceNotFoundError();
      const departmentFrom = locked[0].departmentId;
      const departmentTo = input.departmentId === undefined ? departmentFrom : input.departmentId;

      const current: RoleAssignment[] = await tx.userRole.findMany({
        where: { userId, role: { tenantId, deletedAt: null } },
        select: { roleId: true, scopeType: true },
      });
      if (sameSet(current, input.to) && departmentTo === departmentFrom) {
        return { changed: false, roles: current, departmentId: departmentFrom };
      }
      if (!sameSet(current, input.from)) throw new ConflictError();

      const roles = await tx.role.findMany({
        where: { id: { in: input.to.map(a => a.roleId) }, tenantId, deletedAt: null },
        select: { id: true, name: true, allowedScopes: true },
      });
      for (const a of input.to) {
        const role = roles.find(r => r.id === a.roleId);
        if (!role) throw new ValidationError('A target role does not exist in this organization.');
        if (!role.allowedScopes.includes(a.scopeType)) {
          throw new ValidationError(`"${role.name}" can only be assigned at: ${role.allowedScopes.join(', ')}.`);
        }
      }
      if (departmentTo && departmentTo !== departmentFrom) {
        const dept = await tx.department.findFirst({ where: { id: departmentTo, tenantId }, select: { id: true } });
        if (!dept) throw new ValidationError('departmentId is not a department of this organization.');
      }

      await tx.userRole.deleteMany({ where: { userId } });
      if (input.to.length) await tx.userRole.createMany({ data: input.to.map(a => ({ userId, ...a })) });
      if (departmentTo !== departmentFrom) await tx.user.update({ where: { id: userId }, data: { departmentId: departmentTo } });

      await this.audit.appendInTx(tx, {
        tenantId, eventType: 'USER_ROLES_TRANSITIONED', entityType: 'User', entityId: userId,
        actorUserId: ctx.actorUserId, actorIp: ctx.actorIp, actorUserAgent: ctx.actorUserAgent, operation: 'UPDATE',
        payload: { from: current, to: input.to, departmentFrom, departmentTo },
        beforeState: { roles: current, departmentId: departmentFrom },
        afterState: { roles: input.to, departmentId: departmentTo },
      });
      return { changed: true, roles: input.to, departmentId: departmentTo };
    };

    let result: Awaited<ReturnType<typeof apply>>;
    try {
      result = targetManages
        ? await this.prisma.$transaction(apply, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
        : await this.adminLockout.withAdminGuard(tenantId, { skipUserId: userId }, apply);
    } catch (err) {
      // Serializable conflict with a concurrent transition of the same user: the loser re-reads → 409.
      if ((err as { code?: string })?.code === 'P2034') throw new ConflictError();
      throw err;
    }
    if (result.changed) await this.permissions.invalidatePermissionCache(tenantId);
    return result;
  }
}
