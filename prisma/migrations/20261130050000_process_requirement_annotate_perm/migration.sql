-- Phase 1d — `process:requirement:annotate`: set a Process status on a requirement. Granted to
-- Process Manager + Executive. Permission-rows only, idempotent, NO schema DDL. perm_version bumped
-- post-deploy by seed-permissions.ts.

INSERT INTO "Permission" ("id", "slug", "module", "description")
VALUES (gen_random_uuid(), 'process:requirement:annotate', 'Process', 'Set a Process status (Pending External / Blocked / Received) on a case requirement.')
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p ON p."slug" = 'process:requirement:annotate'
WHERE r."name" IN ('Process Manager', 'Process Executive')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
CROSS JOIN "Permission" p
WHERE r."name" = 'Organization Admin'
  AND p."slug" = 'process:requirement:annotate'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
