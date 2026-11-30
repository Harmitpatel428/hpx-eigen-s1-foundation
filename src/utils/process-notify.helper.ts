import { PrismaClient, UserStatus } from '@prisma/client';

/**
 * Active tenant users holding `process:case:view-all` via a NON-system role — the Process
 * Manager pool. Role/UserRole are NOT tenant-scoped by db.ts, so the tenantId + deletedAt
 * filters on the nested role are load-bearing (mirrors leads.router documentation-assignees).
 */
export async function findProcessManagerIds(prisma: PrismaClient, tenantId: string): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: UserStatus.ACTIVE,
      userRoles: {
        some: {
          role: {
            tenantId,
            deletedAt: null,
            isSystem: false,
            permissions: { some: { permission: { slug: 'process:case:view-all' } } },
          },
        },
      },
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/**
 * Recipients for a Process queue/return notification: the assigned executive when the case
 * has one, else the Process Manager pool. The actor is never notified of their own action
 * (mirrors the mandate firm-upload self-skip). Deduped.
 */
export async function resolveProcessRecipients(
  prisma: PrismaClient,
  tenantId: string,
  processAssignedTo: string | null,
  actorUserId: string,
): Promise<string[]> {
  const base = processAssignedTo ? [processAssignedTo] : await findProcessManagerIds(prisma, tenantId);
  return [...new Set(base)].filter((id) => id !== actorUserId);
}
