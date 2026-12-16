/**
 * Preset roles have a stable identity (Role.presetKey); the seed grants by that key, never by display
 * name. A renamed preset keeps receiving its grants, a missing preset is created with its key, a role
 * from before keys existed is adopted once by its exact name, and the seed is idempotent.
 * Real PostgreSQL (hpx_local_test), no mocks.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import { PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import { seedTenantRoles } from '../../prisma/seed-permissions';

const prisma = new PrismaClient();
const tenants: string[] = [];
let permBySlug: Record<string, { id: string }>;

async function mkTenant() {
  const id = crypto.randomUUID();
  tenants.push(id);
  await prisma.tenant.create({ data: { id, name: `preset-key-${id.slice(0, 8)}` } });
  return id;
}
const slugsOf = async (roleId: string) =>
  (await prisma.rolePermission.findMany({ where: { roleId }, include: { permission: true } })).map(rp => rp.permission.slug);

beforeAll(async () => {
  permBySlug = Object.fromEntries((await prisma.permission.findMany()).map(p => [p.slug, p]));
});
afterAll(async () => {
  for (const tenantId of tenants) {
    await prisma.rolePermission.deleteMany({ where: { role: { tenantId } } });
    await prisma.role.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  }
  await prisma.$disconnect();
});

describe('seed grants preset roles by presetKey', () => {
  it('a renamed preset keeps receiving its grants; no duplicate role is created under the old name', async () => {
    const t = await mkTenant();
    const renamed = await prisma.role.create({ data: { tenantId: t, name: 'Regional Lead Manager', presetKey: 'sales_manager' } });
    await seedTenantRoles(prisma, t, permBySlug);
    expect(await slugsOf(renamed.id)).toEqual(expect.arrayContaining(['lead:assign', 'lead:view:assigned-by-me']));
    expect(await prisma.role.count({ where: { tenantId: t, name: 'Sales Manager' } })).toBe(0);
  });

  it('creates missing presets with their key; executive presets may only be assigned at OWN', async () => {
    const t = await mkTenant();
    await seedTenantRoles(prisma, t, permBySlug);
    const roles = await prisma.role.findMany({ where: { tenantId: t } });
    const byKey = Object.fromEntries(roles.map(r => [r.presetKey, r]));
    for (const k of ['org_admin', 'sales_manager', 'sales_executive', 'process', 'process_manager', 'process_executive', 'documentation_manager']) {
      expect(byKey[k]).toBeDefined();
    }
    expect(byKey.sales_executive!.allowedScopes).toEqual(['OWN']);
    expect(byKey.process_executive!.allowedScopes).toEqual(['OWN']);
    expect(byKey.sales_manager!.allowedScopes).toEqual(['OWN', 'TEAM', 'DEPARTMENT', 'ORGANIZATION']);
  });

  it('adopts a role from before keys existed by its exact name, once, keeping its id', async () => {
    const t = await mkTenant();
    const legacy = await prisma.role.create({ data: { tenantId: t, name: 'Documentation Executive' } });
    await seedTenantRoles(prisma, t, permBySlug);
    const after = await prisma.role.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(after.presetKey).toBe('documentation_executive');
    expect(await slugsOf(legacy.id)).toContain('lead:receive:documentation');
    expect(await prisma.role.count({ where: { tenantId: t, presetKey: 'documentation_executive' } })).toBe(1);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const t = await mkTenant();
    await seedTenantRoles(prisma, t, permBySlug);
    const snap = async () => (await prisma.role.findMany({ where: { tenantId: t }, orderBy: { id: 'asc' }, include: { _count: { select: { permissions: true } } } }))
      .map(r => [r.id, r.name, r.presetKey, r.allowedScopes.join('|'), r._count.permissions]);
    const first = await snap();
    await seedTenantRoles(prisma, t, permBySlug);
    expect(await snap()).toEqual(first);
  });
});
