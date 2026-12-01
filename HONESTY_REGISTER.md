# Honesty Register

This engagement exists because a destructive Prisma command wiped the only copy of production
data. This register is its counterweight: every unproven claim, deferred capability, and pending
fix — each with an owner and a verification step. **A row closes ONLY with a link to pasted
evidence** (a commit, a console screenshot, a drill log). Every PR references the rows it touches.

Status legend: `UNVERIFIED` (needs human/console) · `PENDING` (planned, not done) · `IN-PROGRESS`
· `ADOPTED` (rule in force) · `DONE` (evidenced) · `[NEXT]` (not yet installed).

| # | Marker | Status | Owner | Verification / action |
|---|--------|--------|-------|-----------------------|
| 1 | Render PITR ON, retention ≥ 7d | UNVERIFIED | Platform-Eng | Render dashboard → DB → Recovery; screenshot into RESTORE_RUNBOOK §5 |
| 2 | Backup object-lock available | UNVERIFIED | Platform-Eng | Verify bucket lock policy on chosen provider (reg #6) |
| 3 | Postgres hot standby in plan | UNVERIFIED | Platform-Eng | Render plan check; else document "minutes-scale restart" |
| 4 | BYPASSRLS grantable on Render | UNVERIFIED | Platform-Eng | WP-3: `CREATE ROLE … BYPASSRLS` test; else tenant-iteration sweeps |
| 5 | Stripe billing | [NEXT] not installed | Billing | Integrate; unblocks PSP reconciliation (WP-7 uses internal-only until then) |
| 6 | Object storage provider | [NEXT] not installed | Platform-Eng | Pick S3-compatible (Oregon); off-site backup dest (used by scripts/db/backup-offsite.sh) |
| 7 | Admin MFA | UNVERIFIED / interim | Security | Decide: pull `mfa_factors` forward for admins, or IP-allowlist + dated milestone |
| 8 | First DR game-day | PENDING (2026-09-10) | Platform-Eng lead | Execute; record `restore_drill_rto/rpo` |
| 9 | ACCESS_TTL = 15m (login path) | DONE | Backend | Commit `fix(auth): single ACCESS_TTL=15m …` + tests/unit/token-ttl.regression.test.ts (3/3 pass) |
| 10 | V10 `user:impersonate` removal | DONE (backend); frontend deferred | Backend | Commit `refactor(auth)!: remove admin impersonation backend`. Endpoints + toggle + permission slug + seed entry removed; SAFETY-REVIEWED delete migration verified (perm count=0 after full chain); anti-resurrection + gone-route guards pass. User decision: backend-only now. **Follow-up:** paired frontend cleanup (ImpersonationBanner, AuthContext, PermissionMatrix); drop `Session.impersonatedByUserId` + `TenantSettings.allowImpersonation` at the Phase-12 support-access cutover. |
| 11 | `restore_erasure_replay` job + manifest | PENDING (not built) | Backend | Build job + off-site manifest (Phase 19) |
| 12 | DSAR backup template | PENDING (never-send until #11) | DPO | Gate until #11 ships |
| 13 | DR environment (cold restore-on-demand) | ADOPTED (documented) | Platform-Eng | No warm standby; staging not kept in sync |
| 14 | `JWT_REFRESH_SECRET` vestigial | DONE | Backend | Commit `chore(auth): remove vestigial JWT_REFRESH_SECRET` — zero src refs proven; removed from tracked templates + ci.yml (local .env is gitignored, dev's own) |
| 15 | PG version drift (14/15/16) | DONE | Platform-Eng | docker-compose + ci.yml pinned to 16-alpine (commit `ci(db): pin PG16`); prod already 16; local proofs ran on 16; CI run 33851090060 applied migrations + guard green on postgres:16-alpine |
| 16 | `messages`/junction `tenant_id` backfill | PENDING | Backend | WP-2 |
| 17 | `crm_invoices/crm_payments.deleted_at` drop | PENDING | Backend | WP-2 (expand/contract) |
| 18 | Staged RLS enablement | PENDING | Platform-Eng | WP-5; staging suite green before prod |
| 19 | Deny-by-default grants flip + generator | IN-PROGRESS | Backend | Stage-1 bootstrap DONE (scripts/db/bootstrap-roles.sql, 5 proofs pasted in RESTORE_RUNBOOK §WP-0); Stage-2 REVOKE + matrix = WP-3 |
| 20 | Initial-partitions-in-migration rule | ADOPTED | Backend | Enforced in WP-2 audit_log partitioning |
| 21 | argon2id migration (from bcrypt) | PENDING | Backend | WP-6 upgrade-on-login; auth.service.ts:2 imports bcryptjs |
| 22 | `hpx_readonly` column scoping | PENDING | Platform-Eng | WP-3 (Stage-1 grants SELECT on all; tighten to non-secret columns) |
| 23 | `role_permissions.tenant_id` (3rd junction) | PENDING | Backend | WP-2 (add + backfill + RLS + composite FK) |
| 24 | Phase-21 test ledger | PENDING (designed) | QA/Backend | Suites + guard mutation fixtures across WPs |
| 25 | `archiver@7.0.1` prod advisories (1 critical + 5 moderate) deferred | ACCEPTED-RISK (deferred 2026-12-01) | Backend | `npm audit --omit=dev` reports 6, ALL from one root: `archiver` → `archiver-utils@5.0.2` → `glob@10.5.0` (+`minimatch`, +`foreground-child` → `cross-spawn@7.0.6`). **Reachability = NIL (proven):** `cross-spawn` is imported only by glob's `dist/esm/bin.mjs` (the CLI — never the library), and its vector is Windows batch-file spawning on a Linux host; `glob`/`minimatch` are reached only via `archiver-utils/file.js:65` `glob.sync`, i.e. archiver's `.glob()`/`.directory()`/pattern-`.file()` APIs, and our single call site (`src/routes/documentation.router.ts:583`) uses `.append(stream, { name })` only. **Clear it by:** bumping `archiver` to `^8.0.0` — v8 drops `archiver-utils` (and therefore glob/minimatch/cross-spawn) from its dependency tree entirely, so `0 vulnerabilities` with no `overrides` block; engines `node>=18` vs our `>=20`. **Gate — do NOT ship the bump without:** regression + load test of `GET /api/v1/documentation/cases/:caseId/documents/download-all` covering multi-MB payloads, concurrent downloads, mid-stream interruption/backpressure and ZIP integrity (major bump of a streaming lib = silent failure modes). Next maintenance window, not the deploy pipeline. |
| 26 | Phase 2 (Process dept) production smoke | PARTIAL — prod-verified except the role gate + `CASE_OVERDUE` | Backend / QA | Driven live on `hpxeigen.com` 2026-12-01, **zero writes** (Org Admin session). **Verified in prod:** `/health` commit = `ca71f88` = BE main HEAD; `GET /process/cases`, `/process/dashboard`, `/process/reports/summary`, `/process/activities?filter=ALL` all 200 through the same-origin proxy; 2b "Last 30 days" tiles + the new Completed KPI render; 2c Cases\|Activities toggle swaps to the dept feed with case identity resolved and defaults to `ALL` for a view-all holder (ruling Q5); 2a Complete action present. `"process:case:complete": true` in `/users/me` and a role matrix reading **94** total permissions ⇒ the raw-SQL perm migration AND the Redis cache invalidation both landed; `/process/dashboard` counting `processHandoffState = COMPLETED` returning 200 ⇒ migration `20261201000000`'s enum value is applied, i.e. `deploy:db` (migrate deploy + seed-permissions) ran — they are start-gated by `Dockerfile:23`, NOT a manual step. **Role gate NOT user-tested:** prod has **0 users in both the Process Manager and Process Executive roles** (all Process work runs as Org Admin), so instead verified from prod RBAC data — `GET /roles/:id/permissions` gives Process Manager **20/94 WITH** `process:case:complete`, `process:assign`, `process:case:view-all`, `user:view`; Process Executive **13/94 WITHOUT** all four. The behavioural 403 stays covered by test only: `tests/integration/process-handoff.test.ts:205`. **`CASE_OVERDUE` unobservable:** Overdue KPI = 0 and 0 notifications — no Process-owned open case has a past `dueDate`, so the sweep has nothing to fire on. Recheck when a case genuinely slips; do NOT backdate prod data to force it. **2a write path deliberately NOT exercised** — reopen was deferred, so completing a real client case is one-way. |

## WP-0 additions to the register (discovered during execution — see HUMAN_TASKS)
| A | Prod owner must be **non-superuser** (REASSIGN OWNED refuses a superuser's system objects) | VERIFIED locally | Platform-Eng | Render's managed owner is non-superuser — confirm the owner role name (HUMAN_TASKS #4) |
| B | Prod owner must have **CREATEROLE** (bootstrap `CREATE ROLE` dies otherwise) | VERIFIED locally | Platform-Eng | Confirm CREATEROLE on the Render owner before prod bootstrap (HUMAN_TASKS #4) |
| C | `Dockerfile:22` runs `prisma migrate deploy` at container start with the **app credential** | VERIFIED | Platform-Eng | Move to CI-only per HUMAN_TASKS #3 cutover chain |
