-- A person's own filters over components in Process. Two empty tables, and one index so that a tick can only point at a
-- component of the same firm. No existing row changes.
-- Takes every lock it needs at once, or none, and gives up after 5 seconds with nothing changed. Prisma then still counts it as
-- failed; before the next deploy, run once: npx prisma migrate resolve --rolled-back 20270102000000_process_filters
SET lock_timeout = '5s';
DO $$ BEGIN
  FOR i IN 1..100 LOOP
    BEGIN
      LOCK TABLE "CaseTypeComponent", "User" IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN PERFORM pg_sleep(0.05); -- leaving this block has let go of what it held
    END;
  END LOOP;
  RAISE EXCEPTION 'The tables stayed busy for 5 seconds. Nothing was changed. Run: prisma migrate resolve --rolled-back 20270102000000_process_filters, then deploy again.' USING ERRCODE = 'lock_not_available';
END $$;

-- CreateTable
CREATE TABLE "ProcessFilter" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "words" TEXT[],
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProcessFilter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessFilterPick" (
    "tenantId" UUID NOT NULL,
    "filterId" UUID NOT NULL,
    "componentId" UUID NOT NULL,

    CONSTRAINT "ProcessFilterPick_pkey" PRIMARY KEY ("filterId","componentId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProcessFilter_tenantId_id_key" ON "ProcessFilter"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessFilter_tenantId_userId_nameKey_key" ON "ProcessFilter"("tenantId", "userId", "nameKey");

-- CreateIndex
CREATE INDEX "ProcessFilterPick_tenantId_componentId_idx" ON "ProcessFilterPick"("tenantId", "componentId");

-- CreateIndex
CREATE UNIQUE INDEX "CaseTypeComponent_tenantId_id_key" ON "CaseTypeComponent"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "ProcessFilter" ADD CONSTRAINT "ProcessFilter_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ProcessFilterPick" ADD CONSTRAINT "ProcessFilterPick_tenantId_filterId_fkey" FOREIGN KEY ("tenantId", "filterId") REFERENCES "ProcessFilter"("tenantId", "id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ProcessFilterPick" ADD CONSTRAINT "ProcessFilterPick_tenantId_componentId_fkey" FOREIGN KEY ("tenantId", "componentId") REFERENCES "CaseTypeComponent"("tenantId", "id") ON DELETE CASCADE ON UPDATE RESTRICT;


-- What Prisma cannot write.
ALTER TABLE "ProcessFilter"
  ADD CONSTRAINT "ProcessFilter_name_length" CHECK (char_length("name") BETWEEN 1 AND 40 AND "name" = btrim("name"));

RESET lock_timeout;
