-- Filings with their check, requests to stop, and the round of a component.
-- Adds two empty tables, two columns (a round that starts at 1, an empty "stopped" time) and one word for the case history.
-- No existing date, status or file changes.
-- AlterEnum
ALTER TYPE "DocEventType" ADD VALUE 'PROCESS_CASE_REOPENED';

-- AlterTable
ALTER TABLE "DocCasePolicyComponent" ADD COLUMN     "round" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "stoppedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ComponentFiling" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "round" INTEGER NOT NULL,
    "number" TEXT NOT NULL,
    "numberKey" TEXT NOT NULL,
    "filedOn" DATE NOT NULL,
    "filedBy" UUID NOT NULL,
    "filedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uploadId" UUID NOT NULL,
    "storageKey" TEXT NOT NULL,
    "originalFilename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "checkedBy" UUID,
    "checkedAt" TIMESTAMP(3),
    "wrong" TEXT,

    CONSTRAINT "ComponentFiling_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComponentStop" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "round" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "askedBy" UUID NOT NULL,
    "askedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredBy" UUID,
    "endedAt" TIMESTAMP(3),
    "refusal" TEXT,

    CONSTRAINT "ComponentStop_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ComponentFiling_uploadId_key" ON "ComponentFiling"("uploadId");

-- CreateIndex
CREATE INDEX "ComponentFiling_tenantId_selectionId_filedAt_idx" ON "ComponentFiling"("tenantId", "selectionId", "filedAt");

-- CreateIndex
CREATE INDEX "ComponentFiling_tenantId_numberKey_idx" ON "ComponentFiling"("tenantId", "numberKey");

-- CreateIndex
CREATE INDEX "ComponentStop_tenantId_selectionId_askedAt_idx" ON "ComponentStop"("tenantId", "selectionId", "askedAt");

-- AddForeignKey
ALTER TABLE "ComponentFiling" ADD CONSTRAINT "ComponentFiling_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentFiling" ADD CONSTRAINT "ComponentFiling_tenantId_filedBy_fkey" FOREIGN KEY ("tenantId", "filedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentFiling" ADD CONSTRAINT "ComponentFiling_tenantId_checkedBy_fkey" FOREIGN KEY ("tenantId", "checkedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStop" ADD CONSTRAINT "ComponentStop_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStop" ADD CONSTRAINT "ComponentStop_tenantId_askedBy_fkey" FOREIGN KEY ("tenantId", "askedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStop" ADD CONSTRAINT "ComponentStop_tenantId_answeredBy_fkey" FOREIGN KEY ("tenantId", "answeredBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- What Prisma cannot write: the rules the database keeps by itself.
ALTER TABLE "ComponentFiling"
  ADD CONSTRAINT "ComponentFiling_checker_is_not_filer" CHECK ("checkedBy" <> "filedBy"),
  ADD CONSTRAINT "ComponentFiling_check_is_whole" CHECK
    (("checkedBy" IS NULL) = ("checkedAt" IS NULL) AND ("wrong" IS NULL OR ("checkedBy" IS NOT NULL AND btrim("wrong") <> ''))),
  ADD CONSTRAINT "ComponentFiling_number_given" CHECK (char_length(btrim("number")) BETWEEN 1 AND 100);
CREATE UNIQUE INDEX "ComponentFiling_one_standing" ON "ComponentFiling"("tenantId", "selectionId", "round") WHERE "wrong" IS NULL;

ALTER TABLE "ComponentStop"
  ADD CONSTRAINT "ComponentStop_second_person" CHECK ("answeredBy" <> "askedBy"),
  ADD CONSTRAINT "ComponentStop_answer_is_whole" CHECK (("answeredBy" IS NULL OR "endedAt" IS NOT NULL) AND ("refusal" IS NULL OR "answeredBy" IS NOT NULL)),
  ADD CONSTRAINT "ComponentStop_reason_given" CHECK (char_length(btrim("reason")) BETWEEN 1 AND 300);
CREATE UNIQUE INDEX "ComponentStop_one_open" ON "ComponentStop"("tenantId", "selectionId") WHERE "endedAt" IS NULL;
