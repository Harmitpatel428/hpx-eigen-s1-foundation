-- Phase 1d — Process-owned requirement annotation. A new nullable column + enum on
-- DocCaseDocument, orthogonal to the Documentation-owned `status` (DocDocumentStatus), which the
-- Process side never reads or writes. Additive only (nullable, no default, no index — deferred per
-- Q-1d-A until a real filter query exists). Authored via `migrate diff --from-schema-datasource`;
-- pre-existing dev-DB drift (legacy backup table + LeadPhone partial-index false-positive) EXCLUDED.

-- CreateEnum
CREATE TYPE "ProcessRequirementStatus" AS ENUM ('PENDING_EXTERNAL', 'BLOCKED', 'RECEIVED_BY_PROCESS');

-- AlterTable (additive: nullable column, no default, no table rewrite)
ALTER TABLE "DocCaseDocument" ADD COLUMN "processRequirementStatus" "ProcessRequirementStatus";
