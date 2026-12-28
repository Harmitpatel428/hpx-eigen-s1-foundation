-- Component deadlines: the government's Actual Date, our Proposed Date, and a history that is only added to.
-- Adds two empty tables, one empty column and two indexes on tables that are there. No existing row changes.
-- SAFETY-REVIEWED: nothing is emptied or dropped; the word TRUNCATE below is the guard that refuses it.

-- AlterTable
ALTER TABLE "TenantSettings" ADD COLUMN     "deadlinesSince" DATE;

-- CreateTable
CREATE TABLE "ComponentDeadline" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "round" INTEGER NOT NULL DEFAULT 1,
    "actualDate" DATE NOT NULL,
    "proposedDate" DATE,
    "noRoomReason" TEXT,
    "source" TEXT NOT NULL,
    "setBy" UUID NOT NULL,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "ComponentDeadline_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComponentDeadlineEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "round" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "actorUserId" UUID,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComponentDeadlineEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ComponentDeadline_tenantId_selectionId_round_key" ON "ComponentDeadline"("tenantId", "selectionId", "round");

-- CreateIndex
CREATE INDEX "ComponentDeadlineEvent_tenantId_selectionId_createdAt_idx" ON "ComponentDeadlineEvent"("tenantId", "selectionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "User_tenantId_id_key" ON "User"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "DocCasePolicyComponent_tenantId_id_key" ON "DocCasePolicyComponent"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "ComponentDeadline" ADD CONSTRAINT "ComponentDeadline_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentDeadline" ADD CONSTRAINT "ComponentDeadline_tenantId_setBy_fkey" FOREIGN KEY ("tenantId", "setBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentDeadlineEvent" ADD CONSTRAINT "ComponentDeadlineEvent_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentDeadlineEvent" ADD CONSTRAINT "ComponentDeadlineEvent_tenantId_actorUserId_fkey" FOREIGN KEY ("tenantId", "actorUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- What Prisma cannot write: the rules the database keeps by itself.
ALTER TABLE "ComponentDeadline"
  ADD CONSTRAINT "ComponentDeadline_proposed_before_actual" CHECK ("proposedDate" < "actualDate"),
  ADD CONSTRAINT "ComponentDeadline_source_given" CHECK (char_length(btrim("source")) BETWEEN 1 AND 300),
  -- Without a Proposed Date there is a reason, unless the Actual Date had already passed in India.
  ADD CONSTRAINT "ComponentDeadline_no_room_reason" CHECK
    ("proposedDate" IS NOT NULL OR btrim(COALESCE("noRoomReason", '')) <> '' OR "actualDate" < ("setAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date);

CREATE UNIQUE INDEX "ComponentDeadline_one_open" ON "ComponentDeadline"("tenantId", "selectionId") WHERE "closedAt" IS NULL;

CREATE FUNCTION deadline_history_refuse() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'The deadline history is only added to'; END $$;
CREATE TRIGGER deadline_history_no_change BEFORE UPDATE OR DELETE ON "ComponentDeadlineEvent"
  FOR EACH ROW EXECUTE FUNCTION deadline_history_refuse();
CREATE TRIGGER deadline_history_no_truncate BEFORE TRUNCATE ON "ComponentDeadlineEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION deadline_history_refuse();
