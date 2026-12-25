-- SAFETY-REVIEWED: owner approved 2026-12-25 ("Approve Roles screen"). The Contacts page is gone and
-- nothing calls /api/v1/contacts any more, so its four permissions and their role grants go too.
-- People on a client follow lead:view / lead:edit and are not touched; no Contact row is touched.
-- The seed entries, preset grants and the router are removed in the same commit; guarded by
-- tests/integration/contact-permissions-removed.test.ts.
--
-- Grants first for clarity (deleting the Permission row would cascade them). Idempotent.

DELETE FROM "RolePermission"
  USING "Permission"
  WHERE "RolePermission"."permissionId" = "Permission"."id"
    AND "Permission"."slug" IN ('contact:view', 'contact:create', 'contact:edit', 'contact:delete');

DELETE FROM "Permission"
  WHERE "slug" IN ('contact:view', 'contact:create', 'contact:edit', 'contact:delete');
