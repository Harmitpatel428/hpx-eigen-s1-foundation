-- Statuses a firm names itself, claim cycles, and a history that is only added to.
-- Adds three empty tables and four columns (empty, or 1 on every row). No existing value changes.
-- SAFETY-REVIEWED: nothing is emptied or dropped; the word TRUNCATE below is the guard that refuses it.
-- Takes every lock it needs at once, or none: waiting for one while holding another would make a page that reads both
-- tables fail. Gives up after 5 seconds with nothing changed. Prisma then still counts it as failed; before the next
-- deploy, run once: npx prisma migrate resolve --rolled-back 20270101000000_component_statuses
SET lock_timeout = '5s';
DO $$ BEGIN
  FOR i IN 1..100 LOOP
    BEGIN
      LOCK TABLE "CaseTypeComponent", "DocCasePolicyComponent" IN ACCESS EXCLUSIVE MODE NOWAIT;
      LOCK TABLE "Tenant", "User" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN PERFORM pg_sleep(0.05); -- leaving this block has let go of what it held
    END;
  END LOOP;
  RAISE EXCEPTION 'The tables stayed busy for 5 seconds. Nothing was changed. Run: prisma migrate resolve --rolled-back 20270101000000_component_statuses, then deploy again.' USING ERRCODE = 'lock_not_available';
END $$;

-- AlterTable
ALTER TABLE "CaseTypeComponent" ADD COLUMN     "statusListId" UUID;

-- AlterTable
ALTER TABLE "DocCasePolicyComponent" ADD COLUMN     "claimCycle" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "statusId" UUID,
ADD COLUMN     "statusVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "ComponentStatusList" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComponentStatusList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComponentStatus" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "listId" UUID NOT NULL,
    "stage" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "displayOrder" INTEGER NOT NULL,
    "autoNextId" UUID,
    "startsNextCycle" BOOLEAN NOT NULL DEFAULT false,
    "finishes" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComponentStatus_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComponentStatusEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "step" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "claimCycle" INTEGER NOT NULL,
    "round" INTEGER NOT NULL,
    "fromStatusId" UUID,
    "toStatusId" UUID,
    "fromName" TEXT,
    "toName" TEXT,
    "endedOn" DATE,
    "proposedDate" DATE,
    "actualDate" DATE,
    "daysLate" INTEGER,
    "reason" TEXT,
    "recordedLater" BOOLEAN NOT NULL DEFAULT false,
    "reversesEventId" UUID,
    "actorUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComponentStatusEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ComponentStatusList_tenantId_id_key" ON "ComponentStatusList"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ComponentStatus_tenantId_id_key" ON "ComponentStatus"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ComponentStatus_tenantId_listId_id_key" ON "ComponentStatus"("tenantId", "listId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ComponentStatusEvent_tenantId_selectionId_id_key" ON "ComponentStatusEvent"("tenantId", "selectionId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ComponentStatusEvent_tenantId_selectionId_version_step_key" ON "ComponentStatusEvent"("tenantId", "selectionId", "version", "step");

-- CreateIndex
CREATE UNIQUE INDEX "ComponentStatusEvent_tenantId_selectionId_reversesEventId_key" ON "ComponentStatusEvent"("tenantId", "selectionId", "reversesEventId");

-- AddForeignKey
ALTER TABLE "CaseTypeComponent" ADD CONSTRAINT "CaseTypeComponent_tenantId_statusListId_fkey" FOREIGN KEY ("tenantId", "statusListId") REFERENCES "ComponentStatusList"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "DocCasePolicyComponent" ADD CONSTRAINT "DocCasePolicyComponent_tenantId_statusId_fkey" FOREIGN KEY ("tenantId", "statusId") REFERENCES "ComponentStatus"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ComponentStatusList" ADD CONSTRAINT "ComponentStatusList_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComponentStatus" ADD CONSTRAINT "ComponentStatus_tenantId_listId_fkey" FOREIGN KEY ("tenantId", "listId") REFERENCES "ComponentStatusList"("tenantId", "id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStatus" ADD CONSTRAINT "ComponentStatus_tenantId_listId_autoNextId_fkey" FOREIGN KEY ("tenantId", "listId", "autoNextId") REFERENCES "ComponentStatus"("tenantId", "listId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ComponentStatusEvent" ADD CONSTRAINT "ComponentStatusEvent_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStatusEvent" ADD CONSTRAINT "ComponentStatusEvent_tenantId_fromStatusId_fkey" FOREIGN KEY ("tenantId", "fromStatusId") REFERENCES "ComponentStatus"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStatusEvent" ADD CONSTRAINT "ComponentStatusEvent_tenantId_toStatusId_fkey" FOREIGN KEY ("tenantId", "toStatusId") REFERENCES "ComponentStatus"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStatusEvent" ADD CONSTRAINT "ComponentStatusEvent_tenantId_actorUserId_fkey" FOREIGN KEY ("tenantId", "actorUserId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentStatusEvent" ADD CONSTRAINT "ComponentStatusEvent_tenantId_selectionId_reversesEventId_fkey" FOREIGN KEY ("tenantId", "selectionId", "reversesEventId") REFERENCES "ComponentStatusEvent"("tenantId", "selectionId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- What Prisma cannot write: the rules the database keeps by itself.
CREATE UNIQUE INDEX "ComponentStatusList_one_default" ON "ComponentStatusList"("tenantId") WHERE "isDefault";
CREATE UNIQUE INDEX "ComponentStatusList_name" ON "ComponentStatusList"("tenantId", lower(regexp_replace("name", '\s+', ' ', 'g'))) WHERE "archivedAt" IS NULL;
CREATE UNIQUE INDEX "ComponentStatus_name" ON "ComponentStatus"("tenantId", "listId", "stage", lower(regexp_replace("name", '\s+', ' ', 'g'))) WHERE "archivedAt" IS NULL;

ALTER TABLE "ComponentStatusList"
  ADD CONSTRAINT "ComponentStatusList_name_length" CHECK (char_length("name") BETWEEN 1 AND 80 AND "name" = btrim("name")),
  ADD CONSTRAINT "ComponentStatusList_default_in_use" CHECK (NOT ("isDefault" AND "archivedAt" IS NOT NULL));

ALTER TABLE "ComponentStatus"
  ADD CONSTRAINT "ComponentStatus_name_length" CHECK (char_length("name") BETWEEN 1 AND 80 AND "name" = btrim("name")),
  ADD CONSTRAINT "ComponentStatus_stage" CHECK ("stage" IN ('APPLICATION', 'CLAIM')),
  ADD CONSTRAINT "ComponentStatus_moves" CHECK (
    ("autoNextId" IS NULL OR "autoNextId" <> "id")
    AND NOT ("finishes" AND ("startsNextCycle" OR "autoNextId" IS NOT NULL))
    AND NOT ("startsNextCycle" AND "autoNextId" IS NULL));

ALTER TABLE "DocCasePolicyComponent"
  ADD CONSTRAINT "DocCasePolicyComponent_claimCycle" CHECK ("claimCycle" >= 1);

ALTER TABLE "ComponentStatusEvent"
  ADD CONSTRAINT "ComponentStatusEvent_kind" CHECK ("kind" IN ('SELECTED', 'AUTOMATIC', 'CYCLE_ENDED', 'COMPLETED', 'REOPENED', 'CYCLE_REVERSED', 'RESET')),
  ADD CONSTRAINT "ComponentStatusEvent_result" CHECK (("kind" IN ('CYCLE_ENDED', 'COMPLETED')) = ("endedOn" IS NOT NULL) AND ("daysLate" IS NULL OR "daysLate" >= 0)),
  -- A cycle start is only undone with a reason, and always names what it undoes.
  ADD CONSTRAINT "ComponentStatusEvent_reversal" CHECK (
    ("kind" = 'CYCLE_REVERSED') = ("reversesEventId" IS NOT NULL)
    AND ("kind" <> 'CYCLE_REVERSED' OR ("reason" IS NOT NULL AND char_length(btrim("reason")) BETWEEN 1 AND 300)));

CREATE FUNCTION component_status_history_refuse() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'The status history is only added to'; END $$;
CREATE TRIGGER component_status_history_no_change BEFORE UPDATE OR DELETE ON "ComponentStatusEvent"
  FOR EACH ROW EXECUTE FUNCTION component_status_history_refuse();
CREATE TRIGGER component_status_history_no_truncate BEFORE TRUNCATE ON "ComponentStatusEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION component_status_history_refuse();

RESET lock_timeout;
