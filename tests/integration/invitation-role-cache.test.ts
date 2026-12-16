/**
 * Every role write converges cached permissions: accepting an invitation assigns a role, so it must
 * bump the tenant's permission version like the roles API does — otherwise an existing member's cached
 * manifest (Redis, 1 h TTL) keeps the old role set after the grant. Real PostgreSQL.
 */
import 'dotenv/config';
import { describe, it, afterAll, afterEach, expect, jest } from '@jest/globals';
import { PrismaClient, UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { InvitationService } from '../../src/services/invitation.service';
import { PermissionService } from '../../src/services/permission.service';

const prisma = new PrismaClient();
const tenants: string[] = [];
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  for (const T of tenants) {
    await prisma.auditLog.deleteMany({ where: { tenantId: T } }).catch(() => {});
    await prisma.userInvitation.deleteMany({ where: { tenantId: T } });
    await prisma.userRole.deleteMany({ where: { user: { tenantId: T } } });
    await prisma.role.deleteMany({ where: { tenantId: T } });
    await prisma.user.deleteMany({ where: { tenantId: T } });
    await prisma.tenant.deleteMany({ where: { id: T } }).catch(() => {});
  }
  await prisma.$disconnect();
});

describe('invitation acceptance', () => {
  it('bumps the tenant permission cache once the role is assigned (existing member)', async () => {
    const T = crypto.randomUUID();
    tenants.push(T);
    await prisma.tenant.create({ data: { id: T, name: `inv-cache-${T.slice(0, 8)}` } });
    const role = await prisma.role.create({ data: { tenantId: T, name: 'Documentation Executive' } });
    const inviter = await prisma.user.create({ data: { tenantId: T, email: `inviter-${crypto.randomUUID()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
    const member = await prisma.user.create({ data: { tenantId: T, email: `member-${crypto.randomUUID()}@test.invalid`, password: 'x', status: UserStatus.ACTIVE } });
    const token = crypto.randomBytes(16).toString('hex');
    await prisma.userInvitation.create({ data: {
      tenantId: T, email: member.email, roleId: role.id, token, invitedBy: inviter.id, expiresAt: new Date(Date.now() + 3_600_000),
    } });

    const bump = jest.spyOn(PermissionService.prototype, 'invalidatePermissionCache');
    const r = await new InvitationService(prisma).acceptInvitation(token, {});
    expect(r.userId).toBe(member.id);
    expect(await prisma.userRole.count({ where: { userId: member.id, roleId: role.id } })).toBe(1);
    expect(bump).toHaveBeenCalledWith(T);
  });
});
