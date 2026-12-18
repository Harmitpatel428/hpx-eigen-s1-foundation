/**
 * Permission & Role Seeding Script
 *
 * SAFE TO RUN IN PRODUCTION — idempotent, additive only for user assignments.
 *
 * What this does:
 *   1. Upserts all canonical Permission slugs
 *   2. For each tenant: upserts Organization Admin role with all permissions
 *   3. Assigns Organization Admin to users listed in SEED_ADMIN_EMAILS (comma-separated)
 *   4. Upserts preset roles (Sales Manager, Sales Executive) per tenant
 *   5. Invalidates Redis permission cache
 *
 * What this does NOT do:
 *   - Does NOT assign Organization Admin to every user in the database
 *   - Does NOT overwrite custom role-permission assignments on non-admin roles
 *   - Does NOT delete any user, role, or tenant
 *
 * Usage:
 *   SEED_ADMIN_EMAILS=admin@example.com npx tsx prisma/seed-permissions.ts
 *   SEED_ADMIN_EMAILS=a@x.com,b@x.com npx tsx prisma/seed-permissions.ts
 *
 * If SEED_ADMIN_EMAILS is not set, user-role assignment is skipped (permissions
 * and roles are still seeded). This is safe to run in CI without that variable.
 */
import 'dotenv/config';
import { PrismaClient, ScopeType } from '@prisma/client';
import { PermissionService } from '../src/services/permission.service';
import { redisClose } from '../src/redis';
import { PERMISSION_COPY, missingPermissionCopy, permissionsOutsideCatalog } from './permission-copy';

const prisma = new PrismaClient();
const permissionService = new PermissionService(prisma);

const PERMISSIONS = [
  // Leads
  { slug: 'lead:view',   module: 'Leads',   description: 'View leads' },
  { slug: 'lead:create', module: 'Leads',   description: 'Create new leads' },
  { slug: 'lead:edit',   module: 'Leads',   description: 'Edit lead details' },
  { slug: 'lead:delete', module: 'Leads',   description: 'Delete (soft-delete) leads' },
  { slug: 'lead:assign', module: 'Leads',   description: 'Reassign lead owner' },
  { slug: 'lead:view:assigned-by-me', module: 'Leads', description: 'OWN scope also covers leads you assigned to someone else (Lead.managerId); held by Sales Manager' },
  // Contacts
  { slug: 'contact:view',   module: 'Contacts', description: 'View contacts' },
  { slug: 'contact:create', module: 'Contacts', description: 'Create new contacts' },
  { slug: 'contact:edit',   module: 'Contacts', description: 'Edit contact details' },
  { slug: 'contact:delete', module: 'Contacts', description: 'Delete (soft-delete) contacts' },
  // Opportunities
  { slug: 'opportunity:view',   module: 'Opportunities', description: 'View opportunities' },
  { slug: 'opportunity:create', module: 'Opportunities', description: 'Create new opportunities' },
  { slug: 'opportunity:edit',   module: 'Opportunities', description: 'Edit opportunity details' },
  { slug: 'opportunity:delete', module: 'Opportunities', description: 'Delete (soft-delete) opportunities' },
  // Activities
  { slug: 'activity:view',   module: 'Activities', description: 'View activities' },
  { slug: 'activity:create', module: 'Activities', description: 'Create new activities' },
  { slug: 'activity:edit',   module: 'Activities', description: 'Edit activity details' },
  { slug: 'activity:delete', module: 'Activities', description: 'Delete (soft-delete) activities' },
  // Invoices
  { slug: 'invoice:view',   module: 'Invoices', description: 'View invoices' },
  { slug: 'invoice:create', module: 'Invoices', description: 'Create new invoices' },
  { slug: 'invoice:edit',   module: 'Invoices', description: 'Edit invoice details' },
  { slug: 'invoice:delete', module: 'Invoices', description: 'Delete (soft-delete) invoices' },
  // Payments
  { slug: 'payment:view',   module: 'Payments', description: 'View payments' },
  { slug: 'payment:create', module: 'Payments', description: 'Record payments' },
  { slug: 'payment:edit',   module: 'Payments', description: 'Edit payment details' },
  { slug: 'payment:delete', module: 'Payments', description: 'Delete payments' },
  // Roles & Admin
  { slug: 'role:view',   module: 'Admin', description: 'View roles and permissions' },
  { slug: 'role:manage', module: 'Admin', description: 'Create, edit, and delete roles' },
  { slug: 'audit:view',  module: 'Admin', description: 'View immutable audit logs' },
  // Users
  { slug: 'user:view',        module: 'Admin', description: 'View users' },
  { slug: 'user:manage',      module: 'Admin', description: 'Invite, suspend, and manage users' },
  // Strictly Organization-Admin (granted ONLY via the all-perms Admin grant below — never in a
  // PRESET_ROLES list). Resetting another member's password must not ride on user:manage, which
  // tenants routinely delegate to HR/Support/Dept managers (privilege-escalation vector onto admins).
  { slug: 'user:password:reset', module: 'Admin', description: "Admin-only: set/reset another member's password (Settings → Members)" },
  // reg #10 (WP-1 PR-1): the admin-impersonation permission was removed with the feature (V10).
  // Anti-resurrection guard: tests/unit/impersonation-removed.test.ts fails if the slug returns.
  // Departments & Teams
  { slug: 'department:view',   module: 'Admin', description: 'View departments' },
  { slug: 'department:manage', module: 'Admin', description: 'Create, edit, delete departments' },
  { slug: 'team:view',   module: 'Admin', description: 'View teams' },
  { slug: 'team:manage', module: 'Admin', description: 'Create, edit, delete teams and assign members' },
  // Documentation Tracker
  { slug: 'doc:view',           module: 'Documentation', description: 'View documentation cases and documents' },
  { slug: 'doc:create',         module: 'Documentation', description: 'Create documentation tracking cases' },
  { slug: 'doc:edit',           module: 'Documentation', description: 'Edit documentation cases and documents' },
  { slug: 'doc:verify',         module: 'Documentation', description: 'Verify and approve documents' },
  { slug: 'doc:override',       module: 'Documentation', description: 'Override documentation completion requirements (manager)' },
  { slug: 'doc:transfer',       module: 'Documentation', description: 'Transfer documentation-ready cases to Process Department' },
  { slug: 'doc:preset:view',    module: 'Documentation', description: 'View document presets' },
  { slug: 'doc:preset:manage',  module: 'Documentation', description: 'Create, edit, and delete document presets' },
  // Firm direct upload (Phase 1)
  { slug: 'mandate:upload',     module: 'Documentation', description: 'Upload a mandate document directly from the CRM (firm-side)' },
  { slug: 'doc:upload',         module: 'Documentation', description: 'Upload required/general documents directly from the CRM (firm-side)' },
  { slug: 'doc:file:manage',    module: 'Documentation', description: 'Manage uploaded document files (status change, replace, remove)' },
  // Handoff (Phase 1 (A) reconciliation — previously seeded only via migration 20260830010000)
  { slug: 'handoff:submit',         module: 'Handoff', description: 'Confirm a qualified lead and hand it off to Documentation' },
  { slug: 'handoff:accept',         module: 'Handoff', description: 'Accept an incoming handoff into Documentation' },
  { slug: 'handoff:reject',         module: 'Handoff', description: 'Reject an incoming handoff before acceptance' },
  { slug: 'handoff:return',         module: 'Handoff', description: 'Return a case to Sales after acceptance' },
  { slug: 'handoff:resend',         module: 'Handoff', description: 'Fix and resend a rejected or returned handoff' },
  { slug: 'handoff:manager_review', module: 'Handoff', description: 'Clear the manager review lock after repeated returns' },
  // Client Portal (Phase 1 (A) reconciliation — previously seeded only via migrations 20260830010000 / 20260908030000)
  { slug: 'portal:view',            module: 'Client Portal', description: 'View client portal status and settings' },
  { slug: 'portal:publish',         module: 'Client Portal', description: 'Publish notes and documents to the client portal' },
  { slug: 'portal:contact_request', module: 'Client Portal', description: 'Request a change to the portal contact number' },
  { slug: 'portal:contact_approve', module: 'Client Portal', description: 'Approve a portal contact change and revoke active sessions' },
  { slug: 'portal:preview',         module: 'Client Portal', description: 'Open the internal staff preview of a client portal' },
  { slug: 'portal:session_revoke',  module: 'Client Portal', description: 'Revoke active client portal sessions' },
  { slug: 'portal:activate',        module: 'Client Portal', description: 'Activate client portal access for a DocCase' },
  // Case lifecycle (Phase 1 (A) reconciliation — previously seeded only via migration 20260909110000)
  { slug: 'cases:generate-id',      module: 'Documentation', description: 'Manually generate a Case ID for a DocCase' },
  { slug: 'cases:close',            module: 'Documentation', description: 'Close a case without documentation' },
  { slug: 'cases:reopen',           module: 'Documentation', description: 'Reopen a closed case' },
  // Mandate lifecycle (Phase 1 (A) reconciliation — previously seeded only via migration 20260911110000)
  { slug: 'mandate:send',           module: 'Documentation', description: 'Send mandate upload requests to clients' },
  { slug: 'mandate:verify',         module: 'Documentation', description: 'Verify or reject uploaded mandate documents' },
  { slug: 'mandate:view',           module: 'Documentation', description: 'View mandate requests and uploads for a case' },
  { slug: 'lead:receive:documentation', module: 'Documentation', description: 'Eligible to be assigned Documentation-department leads (assignee pool marker)' },
  { slug: 'doc:case:view-all',          module: 'Documentation', description: 'View the full Documentation case queue; without it a doc:view user sees only their own/assigned cases' },
  // Process department (Doc → Process handover, Option B — seeded via migration 20261019000100)
  { slug: 'process:view',   module: 'Process', description: 'View the Process incoming queue' },
  { slug: 'process:accept', module: 'Process', description: 'Accept a case handed to the Process department' },
  { slug: 'process:return', module: 'Process', description: 'Return a case to Documentation from the Process queue' },
  // Process department Phase 0 (seeded via migration <TS>_process_rbac_phase0)
  { slug: 'process:case:view-all', module: 'Process', description: 'View the full Process case queue; without it a process:view user sees only cases where processAssignedTo = self' },
  { slug: 'process:assign',        module: 'Process', description: 'Assign a Process case to a Process Executive (writes processAssignedTo)' },
  // Process department Phase 1a — marker for the assignee pool (mirrors lead:receive:documentation).
  { slug: 'process:assignable',    module: 'Process', description: 'Marker: eligible to be assigned Process cases (the Process assignee pool).' },
  // Process department Phase 1b — write a case's Process activity feed (follow-ups / notes).
  { slug: 'process:activity:write', module: 'Process', description: 'Create, edit, and complete Process activities on a case.' },
  // Process department Phase 1d — annotate a requirement with a Process status (never touches DocDocumentStatus).
  { slug: 'process:requirement:annotate', module: 'Process', description: 'Set a Process status (Pending External / Blocked / Received) on a case requirement.' },
  // Process department Phase 2a — mark a Process case complete (Manager review gate; case stays open).
  { slug: 'process:case:complete', module: 'Process', description: 'Mark a Process case complete (Process finished its work; the case stays open until closed separately).' },
  // Case Operations Engine (Phase 1 (A) — new)
  { slug: 'case-engine:manage',      module: 'Case Engine', description: 'Enable or disable the Case Operations Engine for the tenant' },
  { slug: 'case-field:view',         module: 'Case Engine', description: 'View custom case field definitions' },
  { slug: 'case-field:manage',       module: 'Case Engine', description: 'Create, edit, and delete custom case field definitions' },
  { slug: 'case-type:view',          module: 'Case Engine', description: 'View case type definitions' },
  { slug: 'case-type:manage',        module: 'Case Engine', description: 'Create and edit case type definitions' },
  { slug: 'case-type:publish',       module: 'Case Engine', description: 'Publish a case type definition for use on new cases' },
  { slug: 'case-timeline:view',      module: 'Case Engine', description: 'View a case timeline and its stage history' },
  { slug: 'case-timeline:manage',    module: 'Case Engine', description: 'Configure the stages and structure of a case timeline' },
  { slug: 'case-stage:start',        module: 'Case Engine', description: 'Start a case stage' },
  { slug: 'case-stage:complete',     module: 'Case Engine', description: 'Complete a case stage' },
  { slug: 'case-stage:skip',         module: 'Case Engine', description: 'Skip a case stage' },
  { slug: 'case-stage:reopen',       module: 'Case Engine', description: 'Reopen a completed or skipped case stage' },
  { slug: 'case-stage:override',     module: 'Case Engine', description: 'Override case stage requirements (manager)' },
  { slug: 'case-stage:pause',        module: 'Case Engine', description: 'Pause a case stage (mark waiting on an external party)' },
  { slug: 'case-stage:resume',       module: 'Case Engine', description: 'Resume a paused case stage' },
  { slug: 'case-exception:approve',  module: 'Case Engine', description: 'Approve an exception raised against a case' },
  { slug: 'case-calendar:manage',    module: 'Case Engine', description: 'Manage case calendar scheduling and deadlines' },
  { slug: 'sla:unlock',              module: 'Case Engine', description: 'Unlock an SLA-locked case action' },
] as const;

const PRESET_ROLES: Record<string, string[]> = {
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
    'process:view', 'process:accept', 'process:return',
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
    'process:view', 'process:accept', 'process:return',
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

async function main(): Promise<void> {
  // ── Step 0: Every catalog permission must carry its tooltip copy ───────────
  // A permission added to PERMISSIONS without an entry in prisma/permission-copy.ts fails here.
  const missingCopy = missingPermissionCopy(PERMISSIONS.map(p => p.slug));
  if (missingCopy.length > 0) {
    throw new Error(
      `Permission tooltip copy missing or blank (when_on / when_off / example) in prisma/permission-copy.ts for: ${missingCopy.join(', ')}`,
    );
  }

  // ── Step 1: Upsert canonical permissions ──────────────────────────────────
  const createdPermissions: Array<{ id: string; slug: string }> = [];
  for (const perm of PERMISSIONS) {
    const { when_on, when_off, example } = PERMISSION_COPY[perm.slug];
    const p = await prisma.permission.upsert({
      where: { slug: perm.slug },
      create: { ...perm, when_on, when_off, example },
      update: { module: perm.module, description: perm.description, when_on, when_off, example },
    });
    createdPermissions.push(p);
  }
  console.info(`✓ Seeded ${createdPermissions.length} permissions`);

  // ── Step 2: Determine which tenants exist ─────────────────────────────────
  const tenants = await prisma.tenant.findMany({ where: { deletedAt: null } });
  if (tenants.length === 0) {
    console.warn('⚠️  No tenants found. Skipping role seeding.');
    return;
  }
  console.info(`✓ Found ${tenants.length} tenant(s)`);

  const permBySlug = Object.fromEntries(createdPermissions.map(p => [p.slug, p]));

  // ── Step 3: Per tenant — upsert Organization Admin role + its permissions ─
  // DOES NOT assign any users; only configures the role definition.
  for (const tenant of tenants) {
    const adminRole = await prisma.role.upsert({
      where: { tenantId_name: { tenantId: tenant.id, name: 'Organization Admin' } },
      create: { tenantId: tenant.id, name: 'Organization Admin', isSystem: true },
      update: { isSystem: true, deletedAt: null },
    });

    // Organization Admin gets ALL permissions in the database, not just the seeded subset.
    const allPerms = await prisma.permission.findMany({ select: { id: true } });
    // This seed now runs on every deploy, so delete+recreate must be one atomic
    // swap: a reader (concurrent boot, or a live admin request rebuilding its
    // permission manifest) must never observe the moment between delete and
    // recreate where Organization Admin's grants are momentarily empty.
    await prisma.$transaction(async (tx) => {
      await tx.rolePermission.deleteMany({ where: { roleId: adminRole.id } });
      await tx.rolePermission.createMany({
        data: allPerms.map(p => ({ roleId: adminRole.id, permissionId: p.id })),
        skipDuplicates: true,
      });
    }, { maxWait: 5000, timeout: 15000 });

    // ── Step 4: Upsert preset roles — additive only (no existing perms deleted) ─
    for (const [roleName, slugs] of Object.entries(PRESET_ROLES)) {
      const role = await prisma.role.upsert({
        where: { tenantId_name: { tenantId: tenant.id, name: roleName } },
        create: { tenantId: tenant.id, name: roleName },
        update: {},
      });
      const permIds = slugs.map(s => permBySlug[s]?.id).filter(Boolean) as string[];
      await prisma.rolePermission.createMany({
        data: permIds.map(pid => ({ roleId: role.id, permissionId: pid })),
        skipDuplicates: true,
      });
    }

    // ── Step 4b: Documentation Executive marker (tenant-defined role; grant only if present) ─
    // Role NAME is seed config (allowed). Documentation Executive is in the assignee pool but
    // NOT the full-queue role, so it gets lead:receive:documentation only (no doc:case:view-all).
    const docExec = await prisma.role.findFirst({
      where: { tenantId: tenant.id, name: 'Documentation Executive', deletedAt: null },
    });
    if (docExec) {
      const markerId = permBySlug['lead:receive:documentation']?.id;
      if (markerId) {
        await prisma.rolePermission.createMany({
          data: [{ roleId: docExec.id, permissionId: markerId }],
          skipDuplicates: true,
        });
      }
    }

    // Invalidate Redis cache for this tenant
    await permissionService.invalidatePermissionCache(tenant.id);
  }
  console.info(`✓ Organization Admin role configured for ${tenants.length} tenant(s)`);

  // ── Step 4c: Report roles that assign leads without assigner visibility ────
  // Roles carry no preset key, so lead:view:assigned-by-me reaches only roles named exactly
  // "Sales Manager" (Step 4). Never granted here to anything else (Documentation presets
  // included): list them so an admin can grant it explicitly where it is wanted.
  const missingAssignerVisibility = await prisma.role.findMany({
    where: {
      deletedAt: null, isSystem: false, tenant: { deletedAt: null },
      permissions: {
        some: { permission: { slug: 'lead:assign' } },
        none: { permission: { slug: 'lead:view:assigned-by-me' } },
      },
    },
    select: { id: true, name: true, tenant: { select: { name: true } }, _count: { select: { users: true } } },
    orderBy: [{ tenantId: 'asc' }, { name: 'asc' }],
  });
  if (missingAssignerVisibility.length > 0) {
    console.warn(
      `⚠️  ${missingAssignerVisibility.length} role(s) hold lead:assign without lead:view:assigned-by-me; their holders ` +
      'will not see leads they assign to others. Grant it explicitly only where intended:',
    );
    for (const r of missingAssignerVisibility) {
      console.warn(`   - tenant "${r.tenant.name}" / role "${r.name}" (${r.id}, ${r._count.users} user(s))`);
    }
  }

  // ── Step 4d: Report Permission rows outside the catalog (read-only) ────────
  // Legacy rows the seed never upserts; they show "No description available yet" in the UI
  // when their tooltip copy is null. Nothing is written, updated or deleted here.
  const dbPerms = await prisma.permission.findMany({
    select: {
      slug: true, module: true, description: true, when_on: true, when_off: true, example: true,
      _count: { select: { roles: true } },
    },
    orderBy: { slug: 'asc' },
  });
  const outside = permissionsOutsideCatalog(dbPerms, PERMISSIONS.map(p => p.slug));
  if (outside.length === 0) {
    console.info('✓ Step 4d: no Permission rows outside the catalog.');
  } else {
    console.warn(`⚠️  Step 4d: ${outside.length} Permission row(s) outside the catalog (not touched by this seed):`);
    for (const r of outside) {
      const missing = (['when_on', 'when_off', 'example'] as const).filter(f => !r[f]?.trim());
      console.warn(
        `   - ${r.slug} [module ${r.module}] "${r.description}" — ${r._count.roles} role(s); ` +
        `missing copy: ${missing.length ? missing.join(', ') : 'none'}`,
      );
    }
  }

  // ── Step 5: Assign Organization Admin to explicitly named users ───────────
  // Only runs if SEED_ADMIN_EMAILS is set. Skipped safely if not.
  const adminEmailsRaw = process.env.SEED_ADMIN_EMAILS ?? '';
  const adminEmails = adminEmailsRaw
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);

  if (adminEmails.length === 0) {
    console.info('ℹ️  SEED_ADMIN_EMAILS not set — skipping user-role assignment.');
    console.info('   To assign Organization Admin: SEED_ADMIN_EMAILS=email@example.com npx tsx prisma/seed-permissions.ts');
    return;
  }

  let assignedCount = 0;
  for (const email of adminEmails) {
    const user = await prisma.user.findFirst({
      where: { email, deletedAt: null },
    });
    if (!user) {
      console.warn(`⚠️  User not found: ${email} — skipping`);
      continue;
    }

    const adminRole = await prisma.role.findFirst({
      where: { tenantId: user.tenantId, name: 'Organization Admin', deletedAt: null },
    });
    if (!adminRole) {
      console.warn(`⚠️  Organization Admin role missing for tenant of ${email} — skipping`);
      continue;
    }

    await prisma.userRole.upsert({
      where: { userId_roleId: { userId: user.id, roleId: adminRole.id } },
      create: { userId: user.id, roleId: adminRole.id, scopeType: ScopeType.ORGANIZATION },
      update: { scopeType: ScopeType.ORGANIZATION },
    });
    await permissionService.invalidatePermissionCache(user.tenantId);
    assignedCount++;
    console.info(`  ✓ Organization Admin assigned to ${email}`);
  }
  console.info(`✓ Admin role assigned to ${assignedCount}/${adminEmails.length} specified user(s)`);
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    // Without this, ioredis (lazyConnect) keeps the event loop alive once
    // invalidatePermissionCache touches it, hanging the deploy when
    // REDIS_URL is set (prod). See docs/DEPLOYMENT.md.
    await redisClose();
  });
