-- Phase 2a — `process:case:complete`: mark a Process case complete. Granted to Process Manager
-- ONLY (review gate; Executives cannot complete their own case) + Organization Admin. Permission-
-- rows only, idempotent, NO schema DDL. perm_version bumped post-deploy by seed-permissions.ts.

INSERT INTO "Permission" ("id", "slug", "module", "description")
VALUES (gen_random_uuid(), 'process:case:complete', 'Process', 'Mark a Process case complete (Process finished its work; the case stays open until closed separately).')
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
JOIN "Permission" p ON p."slug" = 'process:case:complete'
WHERE r."name" = 'Process Manager'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "Role" r
CROSS JOIN "Permission" p
WHERE r."name" = 'Organization Admin'
  AND p."slug" = 'process:case:complete'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
