-- Searching files by the client's name reads every client of every firm, twice per search ("DocCase" joined to "Lead",
-- ILIKE '%term%'). With 14,000 clients: 243 ms before, 82 ms after. Same pattern as the "Contact" indexes.
-- "Lead" is large and busy in production: build these CONCURRENTLY first (docs/DEPLOYMENT.md), then this does nothing.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "Lead_firstName_idx" ON "Lead" USING GIN ("firstName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Lead_lastName_idx" ON "Lead" USING GIN ("lastName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Lead_company_idx" ON "Lead" USING GIN ("company" gin_trgm_ops);
