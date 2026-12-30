import { PrismaClient } from '@prisma/client';
import { PermissionService } from '../src/services/permission.service';

const prisma = new PrismaClient();
const permissionService = new PermissionService(prisma);

async function diagnose() {
  console.log('====================================================');
  console.log('DIAGNOSTIC START: PERMISSION MAPPING');
  console.log('====================================================\n');

  // Find first user
  const user = await prisma.user.findFirst({
    where: { deletedAt: null },
    orderBy: { createdAt: 'asc' },
    include: { tenant: true },
  });

  if (!user) {
    console.error('❌ No user found in database!');
    return;
  }

  console.log(`👤 Target User: ${user.email} (ID: ${user.id})`);
  console.log(`🏢 Tenant: ${user.tenant.name} (ID: ${user.tenantId})\n`);

  // a) Raw UserRole records for that user
  const userRoles = await prisma.userRole.findMany({
    where: { userId: user.id },
    include: { role: true },
  });
  console.log('--- [a] RAW USER ROLE RECORDS ---');
  console.log(JSON.stringify(userRoles, null, 2));
  console.log(`Total UserRoles found: ${userRoles.length}\n`);

  // b) Raw RolePermission records for those roles
  const roleIds = userRoles.map((ur) => ur.roleId);
  const rolePermissions = await prisma.rolePermission.findMany({
    where: { roleId: { in: roleIds } },
    include: { permission: true },
  });
  console.log('--- [b] RAW ROLE PERMISSION RECORDS ---');
  console.log(JSON.stringify(rolePermissions, null, 2));
  console.log(`Total RolePermissions mapped: ${rolePermissions.length}\n`);

  // c) What the server itself reads at every request
  const dbManifest = await permissionService.buildManifestFromDB(user.id, user.tenantId);
  console.log('--- [c] COMPILED MANIFEST FROM DB ---');
  console.log(JSON.stringify(dbManifest, null, 2));
  console.log(`Total permissions in DB manifest: ${Object.keys(dbManifest).length}\n`);

  if (!Object.keys(dbManifest).length) console.log('This user has no permissions in the database.');
}

diagnose()
  .catch((err) => {
    console.error('Diagnostic error:', err);
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
