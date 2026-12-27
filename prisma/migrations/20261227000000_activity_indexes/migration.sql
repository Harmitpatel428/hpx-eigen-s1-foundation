-- Overview, the overdue lists and the "lost" and "closed" client lists read the activities of every firm to find one
-- firm's (measured with six firms of 14,000 clients each: sales figures 211 ms before, 155 ms after; overdue 128, 87).
-- "LeadActivity" is large and busy in production: docs/DEPLOYMENT.md says how to build these beforehand without a lock, then this does nothing.
CREATE INDEX IF NOT EXISTS "LeadActivity_tenantId_type_createdAt_idx" ON "LeadActivity" ("tenantId", "type", "createdAt");
CREATE INDEX IF NOT EXISTS "LeadActivity_tenantId_scheduledAt_idx" ON "LeadActivity" ("tenantId", "scheduledAt");
