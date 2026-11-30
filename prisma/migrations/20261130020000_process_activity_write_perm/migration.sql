-- Phase 1b — `process:activity:write`: write a case's Process activity feed. Granted to
-- Process Manager + Process Executive. Permission-rows only, idempotent, NO schema DDL.
-- Mirrors 20261127000000 / 20261130000000. perm_version (Redis) bumped post-deploy by
-- `npx tsx prisma/seed-permissions.ts`.

INSERT INTO "Permission" ("id", "slug", "module", "description")
VALUES (gen_random_uuid(), 'process:activity:write', 'Process', 'Create, edit, and complete Process activities on a case.')
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p ON p."slug" = 'process:activity:write'
WHERE r."name" IN ('Process Manager', 'Process Executive')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
CROSS JOIN "Permission" p
WHERE r."name" = 'Organization Admin'
  AND p."slug" = 'process:activity:write'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
