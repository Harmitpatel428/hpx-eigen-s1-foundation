-- Phase 2b — index backing the blocked-requirements report (count/filter by processRequirementStatus).
-- Additive. The migrate-diff DROP of DocCaseDocument_legacy_flip_backup_20261013 and the
-- LeadPhone_phoneNormalized_tenantId_idx CREATE are pre-existing drift, deliberately EXCLUDED.

-- CreateIndex
CREATE INDEX "DocCaseDocument_tenantId_processRequirementStatus_idx" ON "DocCaseDocument"("tenantId", "processRequirementStatus");
