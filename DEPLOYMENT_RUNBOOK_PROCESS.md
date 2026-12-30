# Process Department (Phase 0 → 1e) — Consolidated Deploy Runbook

> Since 30/12/2026 there is no Redis: permissions are read from the database at every request. Skip every step below that
> mentions `perm_version`, `redis-cli` or `invalidatePermissionCache`.

**Target SHAs:** backend `505554c`, frontend `3c209e9` (`origin/main`). If HEAD has moved past
these, this runbook may be stale — re-verify the migration list before deploying.

All migrations in this series are **additive** (new tables, nullable columns, new enum values, new
permission rows) — nothing destructive. Run migrate steps against the DIRECT (non-pooled)
`DATABASE_URL`, as usual.

---

## 1. Apply migrations — `prisma migrate deploy`

`migrate deploy` applies unapplied migrations in timestamp order automatically. For this series:

| # | Migration | Kind |
|---|---|---|
| 1 | `20261127000000_process_rbac_phase0` | perms + roles (Process Manager / Executive) |
| 2 | `20261127000100_process_manager_user_view` | perm-row (Manager `user:view`) |
| 3 | `20261130000000_process_assignable_marker` | perm-row (`process:assignable`) |
| 4 | `20261130010000_process_activity` | **schema** (ProcessActivity table + enums, `PROCESS_*` notif values) |
| 5 | `20261130020000_process_activity_write_perm` | perm-row (`process:activity:write`) |
| 6 | `20261130030000_process_stage_perms` | perm-row (engine `case-*` grants to Process roles) |
| 7 | `20261130040000_process_requirement_status` | **schema** (`DocCaseDocument.processRequirementStatus` + enum) |
| 8 | `20261130050000_process_requirement_annotate_perm` | perm-row (`process:requirement:annotate`) |

```
npx prisma migrate deploy
npx prisma migrate status   # expect: "Database schema is up to date!"
```

Phase 1e added **no migration** — it is the `requireProcessCaseVisible` guard + its regression test only.

---

## 2. Seed permissions + confirm Redis `perm_version` bump

Raw-SQL perm migrations do NOT touch Redis. This step creates/upserts the Process roles &
permission mappings per tenant **and** bumps `perm_version` so live sessions pick up the new perms.

```
npx tsx prisma/seed-permissions.ts
redis-cli GET "tenant:<tenantId>:perm_version"   # must be higher than before the seed
```

(If Redis is unreachable the manifest falls back to a per-request DB rebuild — functional, but bump
it so caching stays correct.)

---

## 3. Enable the engine per tenant (opt-in — only where stages are wanted)

Nothing is auto-enabled. For each tenant that should get stage timelines, an admin holding
`case-engine:manage` flips the flag:

```
POST /api/v1/settings/crm/case-operations-engine
Authorization: Bearer <admin token>     # holds case-engine:manage
{ "enabled": true }
```

Tenants left off keep the Stages tab in its graceful "not enabled" state (403 → degraded). Each
enabled tenant also needs a `CaseType` (ACTIVE) + `CaseStageTemplate`s before a Manager can
"Initialize timeline" — seed those per subsidy type.

---

## 4. Post-deploy prod smoke (fast pass, one case)

Run as a **Process Manager** and a **Process Executive** on an engine-enabled tenant:

1. **Login** — both authenticate; `/users/me` returns their Process perms.
2. **Queue + KPIs** — `/process` loads; KPI tiles (Incoming/Processing/Returned/Overdue) and pills return 200 (no 400).
3. **Assign persists** — Manager assigns a case to the exec; the Assigned column shows the exec's name after refetch.
4. **Activity** — add an activity (scheduled → Pending) then Complete it; list refreshes; confirm it does NOT appear on the Documentation activities surface.
5. **Requirement annotation** — set a requirement's Process status (e.g. Blocked); it persists and the **Doc status chip is unchanged**.
6. **Stages (engine ON)** — Manager "Initialize timeline" (pick the CaseType) → stages appear; exec Starts/Completes a stage (200); a re-initialize returns 409.
7. **Bell** — trigger a transfer and a return; the notification bell shows `PROCESS_CASE_IN_QUEUE` / `PROCESS_CASE_RETURNED`.
8. **Security spot-check** — as the exec, hit another case's stage route (`GET /cases/<not-mine>/timeline` or a stage action) → **404**; the manager (`view-all`) → 200.

Any failure → see Rollback.

---

## 5. Rollback

All migrations are additive — no column drops, no type changes, no data rewrite — so rollback is
**code-only**:

- **Redeploy the prior backend + frontend SHA** (pre-`da0e8ad` / pre-`767e594`). The added DB
  objects simply go unused — old code never references them. **No migration-down, no data backfill.**
- Seeded Process roles/permissions are inert without the code paths that check them; leave them in
  place.
- For an engine-only issue on a tenant, no full rollback is needed: flip
  `caseOperationsEngineEnabled` **off** for that tenant (step 3 with `false`) — the Stages tab
  degrades; everything else keeps working.
