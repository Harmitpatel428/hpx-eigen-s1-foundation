-- Billing check: lists invoices and payments whose money does not add up. It changes nothing
-- (SELECT only); each proposed correction is for a person to decide.
-- Run:  psql "$DATABASE_URL" -f scripts/billing-check.sql
-- No rows means no problem found.
WITH money AS (
  SELECT i.*,
    COALESCE((SELECT SUM(p.amount) FROM "Payment" p
      WHERE p."invoiceId" = i.id AND p."deletedAt" IS NULL AND p.status = 'RECEIVED'), 0) AS received
  FROM "Invoice" i
),
problems AS (
  SELECT id, 'Stored as PAID but money is still owed' AS problem,
    'Record the missing payment if it was received; otherwise nothing: the app shows the balance as owed' AS correction
  FROM money WHERE "deletedAt" IS NULL AND status = 'PAID' AND "totalAmount" > received
  UNION ALL
  SELECT id, 'Received more than the total', 'Refund the extra payment to the client'
  FROM money WHERE "deletedAt" IS NULL AND received > 0 AND received > "totalAmount"
  UNION ALL
  SELECT id, 'Cancelled but still holding money', 'Refund the payments'
  FROM money WHERE "deletedAt" IS NULL AND status = 'CANCELLED' AND received > 0
  UNION ALL
  SELECT "invoiceId", 'Payment ' || id || ' has an amount of ' || amount,
    CASE status
      WHEN 'RECEIVED' THEN 'Check with the client what it was; if it was a refund, refund the original payment '
        || '(record any part kept as a new payment); then mark this entry as refunded so the record stays'
      WHEN 'PENDING' THEN 'Check with the client what it was, then mark this entry as failed so the record stays'
      ELSE 'No change needed: it does not count towards the balance and stays on record'
    END
  FROM "Payment" WHERE "deletedAt" IS NULL AND amount <= 0
  UNION ALL
  SELECT p."invoiceId", 'Payment ' || p.id || ' (' || p.amount || ') is on a deleted invoice',
    CASE p.status
      WHEN 'RECEIVED' THEN 'Check with the client what it was for; if the money was kept, record it on a new invoice; '
        || 'then mark this entry as refunded so the record stays'
      WHEN 'PENDING' THEN 'If the money is still expected, issue a new invoice and record it there; '
        || 'then mark this entry as failed so the record stays'
      ELSE 'No change needed: it does not count as money received and stays on record'
    END
  FROM "Payment" p JOIN "Invoice" i ON i.id = p."invoiceId"
  WHERE p."deletedAt" IS NULL AND i."deletedAt" IS NOT NULL
  UNION ALL
  -- Deleted invoices are counted: they keep their numbers.
  SELECT id, 'Invoice number used more than once',
    CASE WHEN status = 'CANCELLED' THEN 'No action needed for this one: it is already cancelled'
      ELSE 'Renumber the drafts; cancel and reissue the sent ones' END
  FROM (SELECT id, status, "invoiceNumber", count(*) OVER (PARTITION BY "tenantId", lower("invoiceNumber")) AS uses
        FROM "Invoice") d
  WHERE "invoiceNumber" IS NOT NULL AND uses > 1
  UNION ALL
  SELECT id, 'Total of zero or less',
    CASE WHEN status = 'DRAFT' THEN 'Correct the amount or discount, or delete the draft' ELSE 'Cancel and reissue the invoice' END
  FROM money WHERE "deletedAt" IS NULL AND status <> 'CANCELLED' AND "totalAmount" <= 0
  UNION ALL
  SELECT id, 'Total differs from amount - discount + tax + charges', 'Cancel and reissue the invoice'
  FROM money WHERE "deletedAt" IS NULL AND "totalAmount" <>
    amount - COALESCE(discount, 0) + COALESCE("taxAmount", 0) + COALESCE("otherCharges", 0)
)
SELECT t.name AS tenant, m.id AS invoice_id, m."invoiceNumber" AS invoice_number, m.status AS stored_status,
  m."totalAmount" AS total, m.received, m."totalAmount" - m.received AS balance,
  p.problem, p.correction AS proposed_correction
FROM problems p
JOIN money m ON m.id = p.id
JOIN "Tenant" t ON t.id = m."tenantId"
ORDER BY t.name, m."invoiceNumber", p.problem;
