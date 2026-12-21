-- Process component assignment (additive only).
-- Adds per-component assignee/status columns on DocCasePolicyComponent, a new
-- ComponentProcessStatus enum, and the event/notification types used by the
-- component assignment flow. No existing column, enum value or index is changed
-- or removed.

-- CreateEnum
CREATE TYPE "ComponentProcessStatus" AS ENUM ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED');

-- AlterEnum
ALTER TYPE "DocEventType" ADD VALUE 'PROCESS_COMPONENT_ASSIGNED';
ALTER TYPE "DocEventType" ADD VALUE 'PROCESS_COMPONENT_STATUS_CHANGED';

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'PROCESS_COMPONENT_ASSIGNED';

-- AlterTable
ALTER TABLE "DocCasePolicyComponent" ADD COLUMN "assignedTo" UUID,
  ADD COLUMN "assignedAt" TIMESTAMP(3), ADD COLUMN "assignedBy" UUID,
  ADD COLUMN "processStatus" "ComponentProcessStatus" NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN "statusChangedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "DocCasePolicyComponent_tenantId_assignedTo_idx" ON "DocCasePolicyComponent"("tenantId", "assignedTo");
