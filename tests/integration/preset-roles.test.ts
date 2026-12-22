/**
 * Preset roles — the lock on their permission lists, and createPresetRoles (PostgreSQL).
 *
 * Presets are applied once, when the role is created. An admin's later edits are theirs.
 */
import 'dotenv/config';
import { describe, it, beforeAll, afterAll, expect } from '@jest/globals';
import * as crypto from 'crypto';

import { prisma } from '../../src/db';
import { PRESET_ROLES, createPresetRoles } from '../../src/domain/preset-roles';
import { PERMISSION_COPY } from '../../prisma/permission-copy';

// Written out on purpose: any preset edit has to show up here as a reviewable diff.
const EXPECTED: Record<string, string[]> = {
  'Sales Manager': [
    'activity:create', 'activity:delete', 'activity:edit', 'activity:view',
    'contact:create', 'contact:delete', 'contact:edit', 'contact:view',
    'department:view',
    'lead:assign', 'lead:create', 'lead:delete', 'lead:edit', 'lead:view', 'lead:view:assigned-by-me',
    'opportunity:create', 'opportunity:delete', 'opportunity:edit', 'opportunity:view',
    'team:view', 'user:view',
  ],
  'Sales Executive': [
    'activity:create', 'activity:edit', 'activity:view',
    'contact:create', 'contact:edit', 'contact:view',
    'lead:create', 'lead:edit', 'lead:view',
    'opportunity:create', 'opportunity:edit', 'opportunity:view',
  ],
  'Process': ['process:return', 'process:view'],
  'Process Manager': [
    'case-stage:complete', 'case-stage:override', 'case-stage:pause', 'case-stage:reopen',
    'case-stage:resume', 'case-stage:start',
    'case-timeline:manage', 'case-timeline:view', 'case-type:view',
    'process:accept', 'process:activity:write', 'process:assign', 'process:assignable',
    'process:case:complete', 'process:case:view-all', 'process:requirement:annotate',
    'process:return', 'process:view',
    'sla:unlock', 'user:view',
  ],
  'Process Executive': [
    'case-stage:complete', 'case-stage:pause', 'case-stage:reopen', 'case-stage:resume', 'case-stage:start',
    'case-timeline:view', 'case-type:view',
    'process:activity:write', 'process:assignable', 'process:requirement:annotate',
    'process:return', 'process:view',
  ],
  'Documentation Manager': [
    'doc:case:view-all', 'doc:view', 'lead:assign', 'lead:receive:documentation', 'lead:view',
  ],
};

const NAMES = Object.keys(EXPECTED).sort();

const tenantIds: string[] = [];
let catalogue: { id: string; slug: string }[];

async function makeTenant(): Promise<string> {
  const id = crypto.randomUUID();
  await prisma.tenant.create({ data: { id, name: `preset-roles-${id.slice(0, 8)}` } });
  tenantIds.push(id);
  return id;
}

const run = (tenantId: string, permissions = catalogue) =>
  prisma.$transaction((tx) => createPresetRoles(tx, tenantId, permissions));

/** role name -> sorted permission slugs, for every role of the tenant. */
async function grants(tenantId: string): Promise<Record<string, string[]>> {
  const roles = await prisma.role.findMany({
    where: { tenantId },
    select: { name: true, permissions: { select: { permission: { select: { slug: true } } } } },
  });
  return Object.fromEntries(roles.map(r => [r.name, r.permissions.map(p => p.permission.slug).sort()]));
}

beforeAll(async () => {
  catalogue = await prisma.permission.findMany({ select: { id: true, slug: true } });
});

afterAll(async () => {
  await prisma.role.deleteMany({ where: { tenantId: { in: tenantIds } } }); // cascades RolePermission
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
});

describe('preset lock', () => {
  it('holds exactly the expected permissions for every preset', () => {
    const actual = Object.fromEntries(Object.entries(PRESET_ROLES).map(([n, s]) => [n, [...s].sort()]));
    expect(actual).toEqual(EXPECTED);
  });

  it('uses only catalogued permissions and no admin-only one', () => {
    const slugs = Object.values(PRESET_ROLES).flat();
    expect(slugs.filter(s => !(s in PERMISSION_COPY))).toEqual([]);
    expect(slugs.filter(s => ['role:manage', 'user:manage', 'user:password:reset'].includes(s))).toEqual([]);
  });
});

describe('createPresetRoles', () => {
  it('creates all 7 presets with their exact grants, then leaves admin edits alone', async () => {
    const tenantId = await makeTenant();
    expect((await run(tenantId)).sort()).toEqual(NAMES);
    expect(await grants(tenantId)).toEqual(EXPECTED);

    const manager = await prisma.role.findFirstOrThrow({ where: { tenantId, name: 'Process Manager' } });
    const id = (slug: string) => catalogue.find(p => p.slug === slug)!.id;
    await prisma.rolePermission.deleteMany({ where: { roleId: manager.id, permissionId: id('sla:unlock') } });
    await prisma.rolePermission.create({ data: { roleId: manager.id, permissionId: id('lead:view') } });
    const edited = await grants(tenantId);

    expect(await run(tenantId)).toEqual([]);
    expect(await grants(tenantId)).toEqual(edited);
  });

  it('recreates a deleted preset role, and does not revive a soft-deleted one', async () => {
    const tenantId = await makeTenant();
    await run(tenantId);
    await prisma.role.delete({ where: { tenantId_name: { tenantId, name: 'Process' } } });
    const soft = await prisma.role.update({
      where: { tenantId_name: { tenantId, name: 'Sales Executive' } },
      data: { deletedAt: new Date() },
    });

    expect(await run(tenantId)).toEqual(['Process']);
    expect(await grants(tenantId)).toEqual(EXPECTED);
    expect((await prisma.role.findUniqueOrThrow({ where: { id: soft.id } })).deletedAt).not.toBeNull();
  });

  it('skips only the presets the given catalogue cannot satisfy', async () => {
    const tenantId = await makeTenant();
    const created = await run(tenantId, catalogue.filter(p => p.slug !== 'contact:view'));
    const expected = NAMES.filter(n => !EXPECTED[n].includes('contact:view'));
    expect(created.sort()).toEqual(expected);
    expect(Object.keys(await grants(tenantId)).sort()).toEqual(expected);
  });

  it("leaves another tenant's roles untouched", async () => {
    const other = await makeTenant();
    await prisma.role.create({ data: { tenantId: other, name: 'Process Manager' } });
    await run(await makeTenant());
    expect(await grants(other)).toEqual({ 'Process Manager': [] });
  });
});
