-- Who holds a component, the three people behind the deadlines, leave, confirmed holiday years and the daily check.
-- Adds five empty tables and five columns to TenantSettings (empty, or 5 and 3 safety days). No existing row changes.

-- AlterTable
ALTER TABLE "TenantSettings" ADD COLUMN     "administratorId" UUID,
ADD COLUMN     "deputyId" UUID,
ADD COLUMN     "keeperId" UUID,
ADD COLUMN     "minimumSafetyDays" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "suggestedSafetyDays" INTEGER NOT NULL DEFAULT 5;

-- CreateTable
CREATE TABLE "ComponentHold" (
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "holderId" UUID,
    "since" TIMESTAMP(3) NOT NULL,
    "answerBy" TIMESTAMP(3),
    "answeredOn" DATE,
    "idle" INTEGER NOT NULL DEFAULT 0,
    "papers" INTEGER NOT NULL DEFAULT 0,
    "settledTo" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "stepText" TEXT,
    "stepDay" DATE,
    "stepOn" DATE,
    "askDay" DATE,
    "askReason" TEXT,
    "askBy" UUID,
    "askAt" TIMESTAMP(3),
    "askNo" TEXT,

    CONSTRAINT "ComponentHold_pkey" PRIMARY KEY ("tenantId","selectionId")
);

-- CreateTable
CREATE TABLE "ComponentPassedOver" (
    "tenantId" UUID NOT NULL,
    "selectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,

    CONSTRAINT "ComponentPassedOver_pkey" PRIMARY KEY ("tenantId","selectionId","userId")
);

-- CreateTable
CREATE TABLE "UserAway" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "from" DATE NOT NULL,
    "to" DATE NOT NULL,
    "setBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserAway_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HolidayYear" (
    "tenantId" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "confirmedBy" UUID NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HolidayYear_pkey" PRIMARY KEY ("tenantId","year")
);

-- CreateTable
CREATE TABLE "DeadlineDayCheck" (
    "tenantId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "closedBy" UUID NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lines" INTEGER NOT NULL,

    CONSTRAINT "DeadlineDayCheck_pkey" PRIMARY KEY ("tenantId","day")
);

-- CreateIndex
CREATE INDEX "UserAway_tenantId_to_idx" ON "UserAway"("tenantId", "to");

-- AddForeignKey
ALTER TABLE "ComponentHold" ADD CONSTRAINT "ComponentHold_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentHold" ADD CONSTRAINT "ComponentHold_tenantId_holderId_fkey" FOREIGN KEY ("tenantId", "holderId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentHold" ADD CONSTRAINT "ComponentHold_tenantId_askBy_fkey" FOREIGN KEY ("tenantId", "askBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentPassedOver" ADD CONSTRAINT "ComponentPassedOver_tenantId_selectionId_fkey" FOREIGN KEY ("tenantId", "selectionId") REFERENCES "DocCasePolicyComponent"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComponentPassedOver" ADD CONSTRAINT "ComponentPassedOver_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "UserAway" ADD CONSTRAINT "UserAway_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "UserAway" ADD CONSTRAINT "UserAway_tenantId_setBy_fkey" FOREIGN KEY ("tenantId", "setBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "HolidayYear" ADD CONSTRAINT "HolidayYear_tenantId_confirmedBy_fkey" FOREIGN KEY ("tenantId", "confirmedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DeadlineDayCheck" ADD CONSTRAINT "DeadlineDayCheck_tenantId_closedBy_fkey" FOREIGN KEY ("tenantId", "closedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TenantSettings" ADD CONSTRAINT "TenantSettings_tenantId_keeperId_fkey" FOREIGN KEY ("tenantId", "keeperId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TenantSettings" ADD CONSTRAINT "TenantSettings_tenantId_deputyId_fkey" FOREIGN KEY ("tenantId", "deputyId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TenantSettings" ADD CONSTRAINT "TenantSettings_tenantId_administratorId_fkey" FOREIGN KEY ("tenantId", "administratorId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- By hand, because Prisma cannot write a check.
ALTER TABLE "TenantSettings"
  ADD CONSTRAINT "TenantSettings_deadlines_need_three" CHECK ("deadlinesSince" IS NULL OR
    ("keeperId" IS NOT NULL AND "deputyId" IS NOT NULL AND "administratorId" IS NOT NULL)),
  ADD CONSTRAINT "TenantSettings_three_different" CHECK
    ("keeperId" <> "deputyId" AND "deputyId" <> "administratorId" AND "keeperId" <> "administratorId"),
  ADD CONSTRAINT "TenantSettings_safety_days" CHECK
    ("minimumSafetyDays" >= 3 AND "suggestedSafetyDays" BETWEEN "minimumSafetyDays" AND 30);
ALTER TABLE "UserAway" ADD CONSTRAINT "UserAway_from_to" CHECK ("from" <= "to");
