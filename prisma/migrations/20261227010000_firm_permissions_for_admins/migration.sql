-- Online, administrators do not see Settings > Firm, Client Portal and Data export: these two permissions came with the
-- permission seed only (2026-12-24), and the live server's start had not handed them out. "Organization Admin" holds every
-- permission by definition (prisma/seed-permissions.ts, step 3). Only rows are added, nothing is changed or removed.
INSERT INTO "Permission" ("id", "slug", "module", "description") VALUES
  (gen_random_uuid(), 'firm:manage', 'Admin', 'Change the firm''s name, colour, logo, contact details, Case ID prefix and what clients see'),
  (gen_random_uuid(), 'firm:export', 'Admin', 'Download all of the firm''s clients, files, invoices and payments')
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id" FROM "Role" r CROSS JOIN "Permission" p
WHERE r."name" = 'Organization Admin' AND r."isSystem" AND p."slug" IN ('firm:manage', 'firm:export')
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
