/**
 * The preset roles. A preset is applied ONCE, when the role is created (signup, or the seed
 * finding the organisation lacks it); after that the role belongs to the organisation's admin.
 * Lives outside prisma/seed-permissions.ts because importing that file runs the seed.
 */
import { Prisma } from '@prisma/client';

export const PRESET_ROLES: Record<string, string[]> = {
  'Sales Manager': [
    'lead:view', 'lead:create', 'lead:edit', 'lead:delete', 'lead:assign',
    'lead:view:assigned-by-me', // assigner visibility: see the leads you assigned to your team
    'contact:view', 'contact:create', 'contact:edit', 'contact:delete',
    'opportunity:view', 'opportunity:create', 'opportunity:edit', 'opportunity:delete',
    'activity:view', 'activity:create', 'activity:edit', 'activity:delete',
    'user:view', 'team:view', 'department:view',
  ],
  'Sales Executive': [
    'lead:view', 'lead:create', 'lead:edit',
    'contact:view', 'contact:create', 'contact:edit',
    'opportunity:view', 'opportunity:create', 'opportunity:edit',
    'activity:view', 'activity:create', 'activity:edit',
  ],
  // Process department — exactly the three Doc→Process queue permissions (ratified 2026-10-19).
  // No doc:* / handoff:* here; Process neither documents nor runs the Sales handoff.
  // Kept intact for back-compat; Phase 0 splits it into Manager/Executive below.
  'Process': [
    'process:view', 'process:return',
  ],
  // Process Phase 0 role split. Executive works only their own assigned cases;
  // Manager sees the full queue (view-all) and can assign cases to Executives.
  'Process Manager': [
    'process:view', 'process:accept', 'process:return',
    'process:case:view-all', 'process:assign',
    'user:view', // read the tenant user list to populate the assignee picker (mirrors Sales Manager)
    'process:assignable', // Phase 1a: a Manager is itself an assignable Process-case owner
    'process:activity:write', // Phase 1b
    // Phase 1c — Case Ops Engine stage execution (perms already in the catalog). Manager also
    // configures timelines + unlocks/overrides; engine endpoints stay gated by caseOperationsEngineEnabled.
    'case-timeline:view', 'case-timeline:manage', 'case-type:view',
    'case-stage:start', 'case-stage:complete', 'case-stage:reopen', 'case-stage:pause', 'case-stage:resume',
    'case-stage:override', 'sla:unlock',
    'process:requirement:annotate', // Phase 1d
    'process:case:complete', // Phase 2a — Manager-only completion gate (Executives cannot complete)
  ],
  'Process Executive': [
    'process:view', 'process:return',
    'process:assignable', // Phase 1a: Executives are the primary assignee pool
    'process:activity:write', // Phase 1b
    // Phase 1c — stage execution only (no manage / unlock / override).
    'case-timeline:view', 'case-type:view',
    'case-stage:start', 'case-stage:complete', 'case-stage:reopen', 'case-stage:pause', 'case-stage:resume',
    'process:requirement:annotate', // Phase 1d
  ],
  // Documentation department — the role that can assign Documentation-department leads
  // (mirrors Sales Manager's assign capability, scoped to Documentation). Least privilege.
  // NOTE: lead:assign is tenant-wide — POST /bulk-assign is not department-scoped, so this role
  // (like Sales Manager) can reassign ANY tenant lead via the API; the Documentation scoping is
  // UI-level. Tighten only by introducing a department-scoped assign permission (not in scope here).
  'Documentation Manager': [
    'lead:view', 'lead:assign', 'doc:view',
    'lead:receive:documentation', 'doc:case:view-all',
  ],
};

/**
 * Creates the preset roles the tenant lacks, with their grants, and returns their names.
 * Existing roles (soft-deleted included) are never touched: skipDuplicates returns only the rows
 * actually inserted, which also keeps two concurrent runs safe. A preset is skipped unless
 * `permissions` holds all of its slugs, so a later run can create it whole.
 */
export async function createPresetRoles(
  tx: Prisma.TransactionClient,
  tenantId: string,
  permissions: { id: string; slug: string }[],
): Promise<string[]> {
  const idBySlug = new Map(permissions.map(p => [p.slug, p.id]));
  const complete = Object.entries(PRESET_ROLES).filter(([, slugs]) => slugs.every(s => idBySlug.has(s)));
  const created = await tx.role.createManyAndReturn({
    data: complete.map(([name]) => ({ tenantId, name })),
    skipDuplicates: true,
  });
  await tx.rolePermission.createMany({
    data: created.flatMap(role => PRESET_ROLES[role.name].map(s => ({ roleId: role.id, permissionId: idBySlug.get(s)! }))),
  });
  return created.map(role => role.name);
}
