import { readFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';

const UPDATE = readFileSync('prisma/migrations/20261227010000_firm_permissions_for_admins/migration.sql', 'utf8').replace(/^--.*$/gm, '').split(';').filter((s) => s.trim());
const NEW = ['firm:export', 'firm:manage'];
const prisma = new PrismaClient();
afterAll(() => prisma.$disconnect());

/** The state of 2026-12-27 online: the server was new, but its start had not handed out the new permissions. */
it('gives every administrator, and nobody else, the permissions to change and export the firm', async () => {
  const rolledBack = new Error('rolled back');
  await expect(prisma.$transaction(async (tx) => {
    const firm = await tx.tenant.create({ data: { name: 'Made-up firm' } });
    const [admin, sales] = await Promise.all([
      tx.role.create({ data: { tenantId: firm.id, name: 'Organization Admin', isSystem: true } }),
      tx.role.create({ data: { tenantId: firm.id, name: 'Sales Manager', isSystem: false } }),
    ]);
    await tx.permission.deleteMany({ where: { slug: { in: NEW } } });
    const holds = async (roleId: string) => (await tx.rolePermission.findMany({ where: { roleId, permission: { slug: { in: NEW } } }, select: { permission: { select: { slug: true } } } })).map((r) => r.permission.slug).sort();
    expect(await holds(admin.id)).toEqual([]);

    for (const statement of [...UPDATE, ...UPDATE]) await tx.$executeRawUnsafe(statement); // a second run does no harm

    expect(await holds(admin.id)).toEqual(NEW);
    expect(await holds(sales.id)).toEqual([]);
    throw rolledBack;
  }, { timeout: 30_000 })).rejects.toBe(rolledBack);
}, 60_000);
