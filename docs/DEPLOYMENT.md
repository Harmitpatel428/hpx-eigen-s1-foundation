# Deployment runbook — database migration + permission cache

> Base deploy: see [`docs/deploy.md`](deploy.md) (Docker/ClamAV path, currently
> the rollback path) and [`docs/deploy-native.md`](deploy-native.md) (the live
> native-Node posture, Stage 2). This document does not repeat that material —
> it covers one thing: the database half of a deploy, and why the permission
> seed step must run every time migrations run.

## (a) Canonical deploy sequence

1. Deploy application code (see `docs/deploy.md` / `docs/deploy-native.md` for
   the platform-specific build/start commands).
2. `npx prisma migrate deploy`
3. Seed permissions — run **`npm run deploy:db`**, which chains steps 2 and 3
   (this is also what all three production entry points run automatically —
   see RESOLVED below). The underlying seed command is `npm run
   prisma:seed-permissions`, i.e. `tsx prisma/seed-permissions.ts` (local
   binary; `tsx` is a declared devDependency).
4. Verify: see (d) below.

`deploy:db` script (`package.json`):
```
"deploy:db": "npx prisma migrate deploy && npm run prisma:seed-permissions"
```

> **Since 30/12/2026** the server reads permissions from the database at every request, so a new grant counts at once.
> The delay described in (b) and (c) only applies to a release from before that date, for example after a rollback. The
> seed stays mandatory: it hands new permissions to every Organization Admin.

## (b) Why step 3 is mandatory

Some migrations grant permissions via raw SQL (`INSERT INTO "Permission"` /
`"RolePermission"` rows) instead of going through the seed script. Raw-SQL
inserts do **not** bump the Redis `perm_version` key that the permission
cache is keyed on. `prisma/seed-permissions.ts` is what actually calls
`invalidatePermissionCache` per tenant (see the two call sites in that file,
once for the tenant loop and once per admin-email assignment). Skipping the
seed after such a migration means:

- Cached permission manifests (Redis TTL 3600s) keep serving the **old**
  permission set.
- Newly granted slugs are invisible to already-cached sessions.
- Organization Admins get **403** on newly gated routes for up to 3600s after
  the migration lands, even though the DB rows are correct.

## (c) Rule

Every future migration that inserts `Permission` / `RolePermission` rows via
raw SQL **must** be followed by the permission seed (`npm run
prisma:seed-permissions`, or `npm run deploy:db` if migrations haven't run
yet) in the same deploy. Do not rely on the Redis TTL to "catch up" — that's
a silent up-to-60-minute outage for admins on the new capability.

## (d) Verification

After running `npm run deploy:db` (or the equivalent manual sequence):

1. Log in as an Organization Admin.
2. Exercise a route gated by a recently added permission slug, e.g.:
   ```
   POST /api/v1/settings/crm/case-operations-engine
   { "enabled": true }
   ```
3. Confirm the response is **not** a 403, and that a `TENANT_ENGINE_FLAG_UPDATED`
   audit row was written for the tenant.

## (e) Environment rule

Use `prisma migrate deploy` in **all** environments (local, CI reconciliation,
staging, production). Do **not** use `prisma migrate dev` outside local schema
reconciliation work — it is currently broken by pre-existing schema drift
(DROP INDEX / ALTER COLUMN DROP DEFAULT differences between `schema.prisma`
and the migration history) and will prompt to generate a corrective migration
you don't want in a deploy context.

## (f) Rollback notes

- Phase 1 (Case Operations Engine governance) migrations are additive only.
  Rollback = redeploy the previous application code; do **not** revert
  applied migrations without an explicit reviewed plan.
- The engine feature flag `caseOperationsEngineEnabled` is a per-tenant kill
  switch, independent of any code rollback:
  ```
  POST /api/v1/settings/crm/case-operations-engine
  { "enabled": false }
  ```

### Rolling back past component assignment (to a build older than `3108e44`)

Redeploying old code is **not** enough here. Builds older than `3108e44` do not
know the event types `PROCESS_COMPONENT_ASSIGNED` and
`PROCESS_COMPONENT_STATUS_CHANGED`, and answer 500 for every case and every
notification list that contains one ("Value ... not found in enum"). Park those
rows. The tables, columns and assignments stay; old code ignores them.

1. Take a backup.
2. Deploy the old build. As soon as it is live (so the new build cannot add more
   rows), run the block below. Until then the affected screens fail.
   ```sql
   BEGIN;
   CREATE TABLE "_parked_DocCaseEvent" AS SELECT * FROM "DocCaseEvent" WHERE "eventType" IN ('PROCESS_COMPONENT_ASSIGNED', 'PROCESS_COMPONENT_STATUS_CHANGED');
   CREATE TABLE "_parked_Notification" AS SELECT * FROM "Notification" WHERE "type" = 'PROCESS_COMPONENT_ASSIGNED';
   DELETE FROM "DocCaseEvent" WHERE id IN (SELECT id FROM "_parked_DocCaseEvent");
   DELETE FROM "Notification" WHERE id IN (SELECT id FROM "_parked_Notification");
   COMMIT;
   ```
3. The old build's seed grants `process:accept` back to Process Executive roles.
   Remove it again when you roll forward: migration `20261222000100` does not
   run twice.

To roll forward, deploy the new build and put the rows back:

```sql
BEGIN;
INSERT INTO "DocCaseEvent" SELECT * FROM "_parked_DocCaseEvent";
INSERT INTO "Notification" SELECT * FROM "_parked_Notification";
DROP TABLE "_parked_DocCaseEvent", "_parked_Notification";
COMMIT;
```

Checked on a database copy on 2026-12-22: 500s before parking, every request 200
after it, and all tables identical once the rows were put back. Rolling back to
`3108e44` or later needs none of this.

## (g) Preset roles

A preset (`src/domain/preset-roles.ts`) is applied once, when the role is
created: at signup, or by the seed for an organisation that lacks it.

- Changing a preset does **not** change existing roles. To roll a change out to
  them, write a reviewed migration (then run the seed, per (c)).
- A deleted preset role is recreated, with the current preset, at the next deploy.
- Seed step 4e lists preset-named roles that differ from their preset. It only
  reports; nothing is changed.
- Redeploying a version older than commit `81b823f` re-adds preset permissions that
  admins removed.
- If an organisation has no full admin left, a seed run with `SEED_ADMIN_EMAILS`
  restores Organization Admin.

## (h0) Before the release that brings the limits: does the server see the visitor's own address?

Sign-in, sign-up, "Forgot password" and the client page count wrong tries per address. The server learns the address from
`TRUST_PROXY_HOPS` (Render → Environment). If it is missing or too low, everybody shares the address of a proxy, and some
wrong passwords (17 in an hour, from all firms together) make everybody wait. If it is too high, an attacker can invent an address for every try.

Check it on the version that runs now. Sign in to the live site, then run this in the database console. It only reads:

```sql
SELECT "actorIp", count(*) FROM "AuditLog" WHERE "createdAt" > now() - interval '1 day' GROUP BY 1 ORDER BY 2 DESC LIMIT 20;
```

Your own address (search the web for "what is my IP") must be in the list. If only addresses you do not know are there,
raise the number by one, sign in again and look again. The route is visitor → Vercel → Render, so 1 is probably too low.

## (h) Sign-in codes

A device that is new to someone needs a 6-digit code from their email. The website of the release before cannot ask for
one, so the first release goes like this:

1. Render → Environment: set `SIGN_IN_CODES=off`. Then deploy the backend. Everyone signs in as before.
2. Deploy the website and sign in once.
3. Delete `SIGN_IN_CODES` (Render restarts the service). Sign in again from a private window: a letter "Your sign-in code"
   must arrive. From now on everyone types one code on each device they use, once.

Without step 1 nobody can sign in between the two deploys: the old website shows "Reload this page, then sign in again".

- **Mail is down.** New devices get "We could not send the email with your code", known devices sign in as usual. If it
  lasts, set `SIGN_IN_CODES=off` until mail works again. The server logs a warning at every start while it is off.
- **What makes a device known.** The code itself, or a link that came by email (sign-up, invitation, new password). It
  lasts a year from the last sign-in. A new password forgets all of them; "Log out from all devices" does not.
- **How long a sign-in lasts.** 30 days with "Keep me signed in", otherwise 12 hours. Sessions from before keep their 7 days.
- **One email, several firms.** The password is compared with every account of the address (five at most). If it fits several
  open ones, the website asks "Which firm?", after the code. A website that cannot ask opens the firm joined last. "Forgot
  password" sends one letter for each firm.
- **Undo.** `SIGN_IN_CODES=off` is enough. Nothing is stored in the database.

## RESOLVED — production deploy path now runs the seed automatically

`render-deploy.sh`, `render.yaml` (`startCommand`), `Dockerfile` (`CMD`) and `deploy/supervisord.conf`
(`tests/unit/start-paths.test.ts` watches them) all now run `npm run deploy:db` (`prisma migrate deploy && prisma:seed-permissions`)
instead of a bare `prisma migrate deploy`. Step 3 above is automated in every
deploy path — no manual post-deploy seed step is required. A start command typed into Render's dashboard is not
in this repository: it must be `npm run deploy:db && node dist/src/server.js`. On 2026-12-27 administrators online
lacked `firm:manage`, which only the seed hands out, so new permissions also belong in a migration.

Failure semantics are fail-loud by construction, not by extra scripting: each
entry point chains the seed with `&&` (`render.yaml`, `Dockerfile`) or relies
on `render-deploy.sh`'s existing `set -e`, so a non-zero exit from either half
of `deploy:db` aborts before the app starts (`exec npm run start` / `node
dist/src/server.js` never runs).

`tsx` (the seed's TS runner) is now a declared `devDependency` and
`prisma:seed-permissions` invokes the local `node_modules/.bin/tsx` binary
directly (no `npx` registry fetch at boot). The seed also now closes the
Redis client (`redisClose()`) in its `finally`, alongside `prisma.$disconnect()`
— without this, the deploy would hang. See the `finally` block in
`prisma/seed-permissions.ts` for the underlying ioredis mechanism.

The manual sequence in (a)–(c) above remains the documented fallback for any
environment outside Render's three entry points (e.g. a bare VM or a manual
hotfix run).

## CI

The `build` job in `.github/workflows/ci.yml` does not run `prisma migrate
deploy` — it only runs `npm ci` and `npm run build` (`prisma generate &&
tsc`) against no database. No CI change was needed for this runbook.

A separate `drift` job (added for Workstream F, see below) does spin up a
disposable Postgres service for `npm run drift:check` — that DB is scratch
space for `prisma migrate diff` only, never a target for `migrate deploy`,
and has no bearing on the permission-cache runbook above.

## Workstream F — prod apply sequence (Prisma drift reconciliation)

Context: `scripts/expected-drift.sql` and the CI `drift` job (above) guard
against schema.prisma / migration-history drift going forward. The
corrective migrations that first closed the drift (item #1 `DROP INDEX`,
item #3 `CREATE INDEX`, item #5 index rename, items #6–14 `DROP DEFAULT`)
are plain, transactional Prisma migrations — safe on any table size, except
items #1 and #3, whose non-concurrent `DROP INDEX` / `CREATE INDEX` take a
share lock for the duration of the operation. On a small table this is
instant; on a large, busy `AuditLog` or `Lead` table in prod it can hold up
writes. `CONCURRENTLY` cannot run inside Prisma's transactional migration
wrapper, so it is applied here, as a manual ops step, instead of inside the
migration SQL (`grep -rn CONCURRENTLY prisma/migrations` must stay empty).

1. **Record baseline row counts** (for the decision log, and to sanity-check
   nothing unexpected happened):
   ```sql
   SELECT count(*) FROM "AuditLog";
   SELECT count(*) FROM "Lead";
   ```
2. **Optional but recommended — pre-apply the two lock-sensitive indexes
   concurrently**, via `psql` or `npx prisma db execute --stdin`, *before*
   `migrate deploy` runs:
   ```sql
   DROP INDEX CONCURRENTLY IF EXISTS "AuditLog_currentHash_idx";
   CREATE INDEX CONCURRENTLY IF NOT EXISTS "Lead_tenantId_stage_idx"
     ON "Lead" ("tenantId", "stage");
   ```
   `CONCURRENTLY` cannot run inside a transaction, so this must be a
   standalone `psql`/`db execute` call, not part of `migrate deploy`.
3. **Deploy as usual**: `npm run deploy:db` (`prisma migrate deploy && prisma
   :seed-permissions`, per (a) above). Migrations M1 (`DROP INDEX IF EXISTS`)
   and M2 (`CREATE INDEX IF NOT EXISTS`) no-op if step 2 already ran; M3
   (index rename) and M4 (`DROP DEFAULT` ×10) apply normally either way —
   both are fast, non-locking catalog-only operations safe to run inside the
   transactional migration wrapper.
4. **Fallback**: skipping step 2 is correct too — `migrate deploy` will then
   build the two indexes non-concurrently as part of M1/M2, taking a brief
   write lock on `AuditLog`/`Lead` for the duration. Record which path was
   taken (concurrent pre-apply vs. in-migration) in the deploy log; there is
   no functional difference afterward, only a difference in lock duration
   during the deploy window.
5. **Then the standing seed-permissions step** — already covered by
   `deploy:db` in step 3; do not skip it (see (b)/(c) above for why).

### Contact trigram search indexes (migration `20261010000000_add_contact_trgm_search_indexes`)

Same lock-sensitivity rule as items #1/#3 above. Lead search runs two
`contacts.some` ILIKE semi-joins; without a trigram index these are full
`Seq Scan`s on `Contact` (measured at 150k rows: 301.8ms + 23.0ms; search
query exec 379.9ms → 76.0ms with the indexes, route p50 617ms → 293ms).

`Contact` is large and write-hot, so **pre-apply concurrently before
`migrate deploy`**, via `psql` or `npx prisma db execute --stdin`:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Contact_phone_idx"
  ON "Contact" USING GIN ("phone" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Contact_email_idx"
  ON "Contact" USING GIN ("email" gin_trgm_ops);
```

The migration's own statements are `CREATE INDEX IF NOT EXISTS`, so they
no-op once the above has run. Skipping the pre-apply is also correct — the
migration then builds both GIN indexes non-concurrently, holding a write
lock on `Contact` for the duration. Record which path was taken in the
deploy log. If a `CREATE INDEX CONCURRENTLY` is interrupted it can leave an
`INVALID` index behind; check and drop before retrying:

```sql
SELECT i.indexrelid::regclass AS idx FROM pg_index i WHERE NOT i.indisvalid;
-- DROP INDEX CONCURRENTLY IF EXISTS "<name>";  -- then re-run the CREATE
```

### Client search indexes (migration `20261225000000_lead_search_indexes`)

Same rule again. Searching the file lists matches the client's name against `Lead` with ILIKE, and without these
indexes that reads every client of every firm (14,000 clients: 243 ms before, 82 ms after). `Lead` is large and
write-hot, so **pre-apply concurrently before `migrate deploy`**; each statement on its own, outside a transaction:

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Lead_firstName_idx" ON "Lead" USING GIN ("firstName" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Lead_lastName_idx" ON "Lead" USING GIN ("lastName" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Lead_company_idx" ON "Lead" USING GIN ("company" gin_trgm_ops);
```

The migration then finds them and does nothing. The check for an `INVALID` index above applies here too.
Undo: `DROP INDEX CONCURRENTLY IF EXISTS` for the three names; the code works without them, only slower.

### Client search by email and phone (migration `20261231000100_lead_search_email_phone`)

Same rule again. The client search also looks at email and phone; without these two indexes it reads every client, twice
per search (14,000 clients: 227 ms before, 33 ms after). **Pre-apply concurrently before `migrate deploy`**; each
statement on its own, outside a transaction:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Lead_email_idx" ON "Lead" USING GIN ("email" gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Lead_phone_idx" ON "Lead" USING GIN ("phone" gin_trgm_ops);
```

The migration then finds them and does nothing. The check for an `INVALID` index above applies here too.
Undo: `DROP INDEX CONCURRENTLY IF EXISTS` for the two names; the code works without them, only slower.

### Activity indexes (migration `20261227000000_activity_indexes`)

Same rule again. Overview, the overdue lists and the "lost" and "closed" client lists read the activities of every firm
to find one firm's. `LeadActivity` is large and write-hot, so **pre-apply concurrently before `migrate deploy`**; each
statement on its own, outside a transaction:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "LeadActivity_tenantId_type_createdAt_idx" ON "LeadActivity" ("tenantId", "type", "createdAt");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "LeadActivity_tenantId_scheduledAt_idx" ON "LeadActivity" ("tenantId", "scheduledAt");
```

Undo: drop the two indexes; nothing else depends on them.
