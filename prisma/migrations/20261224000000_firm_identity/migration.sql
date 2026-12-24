-- Firm identity (additive only): each firm's own name, mark, contact details, Case ID prefix and
-- portal address, sign-up requests, and the issuer's name frozen on sent invoices.
-- The running release ignores every new column, so it keeps working while this is applied.

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN "brandColor" VARCHAR(7),
ADD COLUMN "casePrefix" VARCHAR(6),
ADD COLUMN "contactAddress" TEXT,
ADD COLUMN "contactEmail" TEXT,
ADD COLUMN "contactPhone" TEXT,
ADD COLUMN "nameHeldAt" TIMESTAMP(3),
ADD COLUMN "pendingName" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN "age" INTEGER;

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "issuerName" TEXT;

-- AlterTable
ALTER TABLE "DocCase" ADD COLUMN "caseCode" VARCHAR(8);

-- AlterTable
ALTER TABLE "TenantSettings" ADD COLUMN "portalLanguage" TEXT NOT NULL DEFAULT 'en',
ADD COLUMN "portalOpen" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "portalShowDocuments" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "portalShowExpected" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "portalShowUpdates" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "portalWelcome" TEXT;

-- CreateTable
CREATE TABLE "PortalAddress" (
    "value" TEXT NOT NULL,
    "tenantId" UUID NOT NULL,
    "isCurrent" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PortalAddress_pkey" PRIMARY KEY ("value")
);

-- CreateTable
CREATE TABLE "TenantLogo" (
    "tenantId" UUID NOT NULL,
    "bytes" BYTEA NOT NULL,
    "contentType" TEXT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantLogo_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "SignupRequest" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "data" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignupRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PortalAddress_tenantId_idx" ON "PortalAddress"("tenantId");

-- CreateIndex
CREATE INDEX "TenantLogo_sha256_idx" ON "TenantLogo"("sha256");

-- CreateIndex
CREATE UNIQUE INDEX "SignupRequest_tokenHash_key" ON "SignupRequest"("tokenHash");

-- CreateIndex
CREATE INDEX "SignupRequest_email_idx" ON "SignupRequest"("email");

-- CreateIndex
CREATE UNIQUE INDEX "DocCase_caseCode_key" ON "DocCase"("caseCode");

-- CreateIndex
CREATE INDEX "PortalAuthAttempt_ipAddress_attemptedAt_idx" ON "PortalAuthAttempt"("ipAddress", "attemptedAt");

-- AddForeignKey
ALTER TABLE "PortalAddress" ADD CONSTRAINT "PortalAddress_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TenantLogo" ADD CONSTRAINT "TenantLogo_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One current address per firm. Prisma cannot describe a partial index, so it lives only here.
CREATE UNIQUE INDEX "PortalAddress_one_current" ON "PortalAddress"("tenantId") WHERE "isCurrent";

-- The 8 characters of the Case IDs given out so far. Odd hand-made test IDs keep exact lookup.
UPDATE "DocCase" SET "caseCode" = replace(right("caseNumber", 9), '-', '')
WHERE "caseNumber" ~ '^HPX-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$';

-- Sign-up never set its owner to ACTIVE, so sessions could not renew after 7 days and owners were
-- missing from assignee lists. Only people who confirmed their email are touched.
UPDATE "User" SET "status" = 'ACTIVE'
WHERE "status" = 'NEW' AND "emailVerified" IS NOT NULL AND "deletedAt" IS NULL;

-- Sent invoices were printed as "HPX EIGEN". From now on they carry the firm that sent them.
UPDATE "Invoice" i SET "issuerName" = t."name"
FROM "Tenant" t WHERE t."id" = i."tenantId" AND i."status" <> 'DRAFT';
