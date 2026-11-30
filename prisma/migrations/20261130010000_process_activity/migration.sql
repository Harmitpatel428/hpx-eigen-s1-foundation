-- Phase 1b — ProcessActivity: a per-case Process-department activity feed in its OWN table
-- (physically isolated from DocActivity, mirroring how DocActivity is isolated from Sales'
-- LeadActivity), plus two first-class Process notification types. Additive only.
--
-- Authored from `prisma migrate diff --from-schema-datasource --to-schema-datamodel --script`
-- (the dev DATASOURCE, NOT the Neon shadow). Pre-existing dev-DB drift the diff also surfaced —
-- a legacy `DocCaseDocument_legacy_flip_backup_20261013` table and the LeadPhone partial-index
-- false-positive — is intentionally EXCLUDED; this migration touches only Phase-1b objects.

-- CreateEnum
CREATE TYPE "ProcessActivityType" AS ENUM ('FOLLOW_UP', 'CALL', 'MEETING', 'NOTE', 'OTHER');

-- CreateEnum
CREATE TYPE "ProcessActivityState" AS ENUM ('PENDING', 'COMPLETED', 'CANCELLED');

-- AlterEnum (additive; the new values are used only at runtime, never within this migration)
ALTER TYPE "NotificationType" ADD VALUE 'PROCESS_CASE_IN_QUEUE';
ALTER TYPE "NotificationType" ADD VALUE 'PROCESS_CASE_RETURNED';

-- CreateTable
CREATE TABLE "ProcessActivity" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "actorUserId" UUID,
    "type" "ProcessActivityType" NOT NULL,
    "state" "ProcessActivityState" NOT NULL DEFAULT 'COMPLETED',
    "subject" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "scheduledAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "ProcessActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProcessActivity_tenantId_caseId_idx" ON "ProcessActivity"("tenantId", "caseId");

-- CreateIndex
CREATE INDEX "ProcessActivity_tenantId_caseId_createdAt_idx" ON "ProcessActivity"("tenantId", "caseId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ProcessActivity_tenantId_scheduledAt_idx" ON "ProcessActivity"("tenantId", "scheduledAt");

-- CreateIndex
CREATE INDEX "ProcessActivity_caseId_state_idx" ON "ProcessActivity"("caseId", "state");

-- CreateIndex
CREATE INDEX "ProcessActivity_deletedAt_idx" ON "ProcessActivity"("deletedAt");

-- AddForeignKey
ALTER TABLE "ProcessActivity" ADD CONSTRAINT "ProcessActivity_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "DocCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
