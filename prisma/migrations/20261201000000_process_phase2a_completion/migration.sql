-- Phase 2a — Process completion lifecycle (additive-only).
-- Completion is signalled by processHandoffState=COMPLETED + processCompletedAt/By;
-- case status stays TRANSFERRED_TO_PROCESS (Process-owned, not closed).
-- PROCESS_CASE_ASSIGNED retires the NOTE_ADDED-rider tech-debt on assign();
-- PROCESS_CASE_COMPLETED is the completion case-timeline event.
--
-- NOTE: `prisma migrate diff` also emits a DROP of the legacy
-- DocCaseDocument_legacy_flip_backup_20261013 table and a CREATE of the
-- LeadPhone_phoneNormalized_tenantId_idx index. BOTH are pre-existing DB drift,
-- NOT part of this change (the LeadPhone index is the documented permanent
-- migrate-diff false positive), and are deliberately excluded here.

-- AlterEnum
ALTER TYPE "DocEventType" ADD VALUE 'PROCESS_CASE_ASSIGNED';
ALTER TYPE "DocEventType" ADD VALUE 'PROCESS_CASE_COMPLETED';

-- AlterEnum
ALTER TYPE "ProcessHandoffState" ADD VALUE 'COMPLETED';

-- AlterTable
ALTER TABLE "DocCase" ADD COLUMN     "processCompletedAt" TIMESTAMP(3),
ADD COLUMN     "processCompletedBy" UUID;
