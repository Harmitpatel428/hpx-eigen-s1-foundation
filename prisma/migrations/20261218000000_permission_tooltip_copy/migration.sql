-- Permission tooltip copy: plain-language "when on / when off / example" text per permission.
--
-- Additive and safe for the OUTGOING release: three nullable columns, no default, no data touched.
-- Display-only: nothing reads these columns for authorization. prisma/seed-permissions.ts fills them.
--
-- Rollback (after rolling the app back):
--   ALTER TABLE "Permission" DROP COLUMN IF EXISTS "example";
--   ALTER TABLE "Permission" DROP COLUMN IF EXISTS "when_off";
--   ALTER TABLE "Permission" DROP COLUMN IF EXISTS "when_on";

ALTER TABLE "Permission" ADD COLUMN "when_on" TEXT;
ALTER TABLE "Permission" ADD COLUMN "when_off" TEXT;
ALTER TABLE "Permission" ADD COLUMN "example" TEXT;
