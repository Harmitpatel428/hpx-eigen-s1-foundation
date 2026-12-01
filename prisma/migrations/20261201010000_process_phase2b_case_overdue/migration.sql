-- Phase 2b — case-level overdue escalation (additive-only).
-- CASE_OVERDUE notification type; DocCase.overdueNotifiedAt edge flag (set/reset by the
-- 10-min case-overdue sweep); (tenantId, dueDate) index the sweep scans by each tick.
--
-- NOTE: `prisma migrate diff` also emits a DROP of DocCaseDocument_legacy_flip_backup_20261013
-- and a CREATE of LeadPhone_phoneNormalized_tenantId_idx — both pre-existing DB drift (the
-- LeadPhone index is the documented permanent false positive), deliberately EXCLUDED here.

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'CASE_OVERDUE';

-- AlterTable
ALTER TABLE "DocCase" ADD COLUMN     "overdueNotifiedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "DocCase_tenantId_dueDate_idx" ON "DocCase"("tenantId", "dueDate");
