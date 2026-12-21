-- Revoke process:accept from the Process Executive and legacy Process preset roles.
-- Seed step 4 is additive (it grants preset permissions but never removes them), so
-- the revoke must be SQL. Custom-role grants of process:accept (isSystem = false, any
-- other name) are left intact; they are inert because the accept route now requires
-- process:case:view-all as well. isSystem = false excludes Organization Admin.

DELETE FROM "RolePermission" rp USING "Role" r, "Permission" p
WHERE rp."roleId" = r."id" AND rp."permissionId" = p."id"
  AND p."slug" = 'process:accept' AND r."isSystem" = false
  AND r."name" IN ('Process Executive', 'Process');
