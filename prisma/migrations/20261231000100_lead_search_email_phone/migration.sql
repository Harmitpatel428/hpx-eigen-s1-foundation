-- The client search also looks at email and phone. While these two had no index, it read every client, twice per search.
-- With 14,000 clients: 227 ms before, 33 ms after, together with the change in leads.router.ts. Adds indexes only.
-- "Lead" is large and busy in production: build these CONCURRENTLY first (docs/DEPLOYMENT.md), then this does nothing.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "Lead_email_idx" ON "Lead" USING GIN ("email" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "Lead_phone_idx" ON "Lead" USING GIN ("phone" gin_trgm_ops);
