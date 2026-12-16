-- Role metadata: a stable preset identity and the scopes a role may be assigned at.
--
-- Additive and safe for the OUTGOING release: both columns are nullable or defaulted, so old code
-- that inserts roles without them keeps working mid-deploy and after a rollback.
--
-- Rollback (after rolling the app back):
--   DROP INDEX IF EXISTS "Role_tenantId_presetKey_key";
--   ALTER TABLE "Role" DROP COLUMN IF EXISTS "allowedScopes";
--   ALTER TABLE "Role" DROP COLUMN IF EXISTS "presetKey";

ALTER TABLE "Role" ADD COLUMN "presetKey" TEXT;
ALTER TABLE "Role" ADD COLUMN "allowedScopes" "ScopeType"[] NOT NULL
  DEFAULT ARRAY['OWN', 'TEAM', 'DEPARTMENT', 'ORGANIZATION']::"ScopeType"[];

-- One-time, idempotent backfill: the seed has always created presets under these exact names, so a
-- role still carrying one of them is that preset. (Role names are unique per tenant, so each key is
-- assigned at most once per tenant.) From here on the seed matches by key, never by name.
UPDATE "Role" SET "presetKey" = CASE "name"
    WHEN 'Organization Admin'      THEN 'org_admin'
    WHEN 'Sales Manager'           THEN 'sales_manager'
    WHEN 'Sales Executive'         THEN 'sales_executive'
    WHEN 'Process'                 THEN 'process'
    WHEN 'Process Manager'         THEN 'process_manager'
    WHEN 'Process Executive'       THEN 'process_executive'
    WHEN 'Documentation Manager'   THEN 'documentation_manager'
    WHEN 'Documentation Executive' THEN 'documentation_executive'
  END
WHERE "presetKey" IS NULL
  AND "name" IN ('Organization Admin', 'Sales Manager', 'Sales Executive', 'Process', 'Process Manager',
                 'Process Executive', 'Documentation Manager', 'Documentation Executive');

-- Executive presets act only on their own records: assignable at OWN only. Every other role keeps
-- the default (all scopes), so no existing assignment of a manager, admin or custom role changes.
UPDATE "Role" SET "allowedScopes" = ARRAY['OWN']::"ScopeType"[]
WHERE "presetKey" IN ('sales_executive', 'process_executive', 'documentation_executive');

CREATE UNIQUE INDEX "Role_tenantId_presetKey_key" ON "Role"("tenantId", "presetKey");
