-- Phase 1c — grant Case Operations Engine stage perms to the Process roles (per §11 Q2).
-- All slugs already exist in the Permission catalog (Case Engine module) — this adds only
-- RolePermission mappings. Idempotent, additive, NO schema DDL. Engine endpoints remain gated
-- by TenantSettings.caseOperationsEngineEnabled, so a grant alone exposes nothing until an
-- admin enables the engine. perm_version bumped post-deploy by seed-permissions.ts.

-- Process Executive: stage execution only.
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p ON p."slug" IN (
  'case-timeline:view', 'case-type:view',
  'case-stage:start', 'case-stage:complete', 'case-stage:reopen', 'case-stage:pause', 'case-stage:resume'
)
WHERE r."name" = 'Process Executive'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Process Manager: the Executive set + configure / unlock / override.
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p ON p."slug" IN (
  'case-timeline:view', 'case-timeline:manage', 'case-type:view',
  'case-stage:start', 'case-stage:complete', 'case-stage:reopen', 'case-stage:pause', 'case-stage:resume',
  'case-stage:override', 'sla:unlock'
)
WHERE r."name" = 'Process Manager'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
