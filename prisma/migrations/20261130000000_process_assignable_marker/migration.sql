-- Process Phase 1a — `process:assignable` marker: the Process assignee pool (mirrors
-- lead:receive:documentation). GET /process/assignees returns active tenant users who hold
-- this marker via a NON-system role, so the assign picker is scoped to Process roles instead
-- of the whole tenant. Additive, idempotent, NO schema DDL. Mirrors 20261127000000_process_rbac_phase0.
--
-- IMPORTANT: perm_version lives in Redis, NOT in SQL — this migration does NOT bump it.
-- Post-deploy you MUST run `npx tsx prisma/seed-permissions.ts` to bump perm_version and
-- reconcile roles canonically.

-- ─── Permission ─────────────────────────────────────────────────────────────
INSERT INTO "Permission" ("id", "slug", "module", "description")
VALUES (gen_random_uuid(), 'process:assignable', 'Process', 'Marker: eligible to be assigned Process cases (the Process assignee pool).')
ON CONFLICT ("slug") DO NOTHING;

-- ─── Grant to Process Manager + Process Executive for every tenant ───────────
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p ON p."slug" = 'process:assignable'
WHERE r."name" IN ('Process Manager', 'Process Executive')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- ─── Keep Organization Admin all-perms (migrate-deploy-only parity) ──────────
INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
CROSS JOIN "Permission" p
WHERE r."name" = 'Organization Admin'
  AND p."slug" = 'process:assignable'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
