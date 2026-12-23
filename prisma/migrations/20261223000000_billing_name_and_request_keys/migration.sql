-- Billing (additive only): the billing name kept on each invoice, and a request key on
-- invoices and payments so a repeated save is stored once. Existing rows stay NULL.

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "billingName" TEXT,
  ADD COLUMN "idempotencyKey" TEXT;
ALTER TABLE "Payment" ADD COLUMN "idempotencyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_tenantId_idempotencyKey_key" ON "Invoice"("tenantId", "idempotencyKey");
CREATE UNIQUE INDEX "Payment_tenantId_idempotencyKey_key" ON "Payment"("tenantId", "idempotencyKey");
