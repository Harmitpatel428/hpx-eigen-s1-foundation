# Dependency risk acceptance & override justification

**Status:** active
**Created:** 2026-12-08
**Next review:** 2027-03-08 (quarterly)
**Scope:** `hpx-eigen-s1-foundation` (backend) npm dependency tree
**Baseline commit:** `227f3ac` (the commit live on Render at the time of audit)

Remediation taken at the same time as this memo moved the backend from
`24 vulnerabilities (23 moderate, 1 critical)` to `18 moderate severity
vulnerabilities`, with `npm audit --omit=dev` reporting **`found 0
vulnerabilities`**. This memo covers (1) the approved dependency override and
(2) the 18 residual development-only findings that are accepted.

---

## 1. Approved override — `archiver-utils` → `glob`

```json
"overrides": {
  "archiver-utils": { "glob": "^14.0.8" }
}
```

Resolves `glob@10.5.0 → 14.0.8` and `minimatch@9.0.9 → 11.0.11` inside the
`archiver` subtree, clearing four production advisories:

| Advisory | Package | Was | Now |
|---|---|---|---|
| GHSA-3g3m-2fjr-6pw4 | glob | 10.5.0 | 14.0.8 |
| GHSA-c6wh-w8c3-cv3g | glob | 10.5.0 | 14.0.8 |
| GHSA-g3hv-75wg-m249 | minimatch | 9.0.9 | 11.0.11 |
| GHSA-c859-jr93-m5j4 | minimatch | 9.0.9 | 11.0.11 |

### Why an override rather than an upstream upgrade

* **The parent is abandoned.** `archiver-utils` has no release above `5.0.2`
  (`npm view archiver-utils versions`). It hard-pins `glob@^10.0.0`, while the
  fixes land at glob `13.0.7` / `14.0.6`. **No in-range fix can ever exist.**
* **`archiver@8.0.0` was evaluated and rejected.** It drops `archiver-utils`
  altogether, but it is **pure ESM** (`"type": "module"`, `"exports":
  "./index.js"`, no CJS entry). This service is `"type": "commonjs"` built by
  `tsc` with `module: "commonjs"`, so `import archiver` compiles to
  `require()` → `ERR_REQUIRE_ESM`. `require(esm)` is only unflagged from Node
  20.19 / 22.12 and the Dockerfile floats on `node:20-alpine`, so the
  behaviour is not deterministic across rebuilds. A dynamic `await import()`
  does not survive either — `tsc` downlevels it to `require()` under
  `module: commonjs`. Measured outcome: `archiver@8` still left **3**
  production moderates (`readdir-glob@3 → minimatch@10.2.6`), i.e. a strictly
  worse security result than this override, in exchange for a major upgrade
  plus an ESM migration.

### Why the override is safe

* **Narrowly scoped.** Keyed to `archiver-utils`, so the jest/`test-exclude`
  chain (which needs the glob v7 callback API) is untouched.
* **API-compatible, verified by measurement.** `archiver-utils/file.js:16`
  does `require('glob')` and calls `glob.sync(...)` at line 65. `glob@14.0.8`
  publishes a CJS entry (`exports["."].require`) and `require('glob').sync`
  introspects as a `function`.
* **The code path is dead anyway.** `grep -n "util\.file\." archiver/lib/core.js`
  returns no matches — `archiver` never calls `archiver-utils`' glob helper.
  `archiver`'s own `.glob()` is backed by `readdir-glob`, a different package.
  The single call site, `src/routes/documentation.router.ts:623`, uses only
  `archiver('zip', …)`, `.append(stream, {name})`, `.pipe(res)` and
  `.finalize()`; `.glob()` and `.directory()` are never called.
* **Bonus hardening.** `glob@14` has a leaner tree than `glob@10`, dropping
  `foreground-child` — and with it `cross-spawn` — from the **production**
  dependency graph entirely.

**Remove this override when** `archiver-utils` ships a release that accepts a
patched glob, or when a CJS-compatible `archiver` major lands. Re-audit and
delete the block; do not carry it indefinitely.

---

## 2. Accepted risk — 18 development-only `glob@7.2.3` findings

### What remains

All 18 residual nodes are a single advisory, **GHSA-c6wh-w8c3-cv3g**
(glob `<=14.0.5`, CWE-20/693: absolute `ignore` pattern silently bypassed when
`root`/`cwd` contains a matching path), reported against one installed copy —
`node_modules/glob@7.2.3`, a **devDependency-only** package. The other 17 are
npm's "depends on vulnerable versions of" propagation through the jest tree:

```
@jest/core, @jest/expect, @jest/globals, @jest/reporters, @jest/transform,
babel-jest, babel-plugin-istanbul, create-jest, glob, jest, jest-circus,
jest-cli, jest-config, jest-resolve-dependencies, jest-runner, jest-runtime,
jest-snapshot, test-exclude
```

Introduced by `jest@29.7.0`: `test-exclude@6`, `jest-config`, `jest-runtime`
and `@jest/reporters` all pin `glob@^7.1.x`.

### Why it is not fixed — three measured technical bars

1. **No patched glob 7 line exists.** The fix is only on glob `>=13.0.7` /
   `>=14.0.6`. Nothing in the `^7.1.x` range can satisfy it.
2. **`jest@30` buys nothing.** Measured: `jest@30.5.2` still yields **18
   moderate**, because `jest-config@30` and `test-exclude@8` ship
   `glob@^13.0.6` + `minimatch@^10.2.2` — both still inside the advisory
   ranges (GHSA-c6wh covers glob `<=14.0.5`; minimatch needs `>=11.0.8`).
   Upstream has not fixed this. A devDependency major with full
   test-migration risk and zero security gain is not justified.
3. **An override would break the test suite.** `test-exclude/index.js:5` is
   `const glob = promisify(require('glob'))` — the glob v7 **callback**
   signature, removed in glob `>=9`. Forcing a patched glob into the jest
   chain breaks it at runtime. This is a technical bar, not a policy choice.

npm's own suggestion, `jest@25.0.0`, is a **downgrade** from 29 and an
`npm audit fix` artifact, not a remedy.

### Containment rationale

* **Never executed in production.** The container entrypoint is
  `CMD ["sh","-c","npm run deploy:db && npm run start"]`, and `start` is
  `node dist/src/server.js`. jest and its glob are never loaded by the running
  service.
* **Not on any request path.** `glob` is not imported anywhere under `src/`
  (verified by grep). Its only inputs are our own jest config and test path
  patterns — not attacker-controlled. The advisory requires control over glob's
  `ignore`/`cwd` options to be meaningful.
* **Known gap:** the Dockerfile is single-stage and runs plain `npm ci`, so the
  dev tree (including `glob@7.2.3`) is **present as files** inside the
  production image even though it is never executed. Tracked as an open risk;
  a multi-stage build (`npm ci --omit=dev` in the runtime stage) would remove
  it and is the recommended hardening.

### Windows developer-machine exposure

The now-fixed `cross-spawn` critical (GHSA-ghv9-86vm-4v8m, CWE-78) was gated on
`process.platform === 'win32'` (`cross-spawn/lib/parse.js:8`) and so was never
exploitable on the Linux production image — but it **was** exploitable on
Windows developer workstations, which this project has. The same principle
applies to the accepted dev-only findings: they are a **developer-workstation
and CI** risk surface, not a production one. Keep dev toolchains patched on the
same cadence as production, and do not treat "dev-only" as "no risk".

### Revisit triggers

Re-evaluate this acceptance — do not wait for the quarterly date — when any of
these occurs:

1. `jest` or `test-exclude` ships a release depending on a **patched** glob
   line (glob `>=14.0.6` and minimatch `>=11.0.8`).
2. `archiver-utils` publishes any release above `5.0.2`.
3. A **CJS-compatible** `archiver` major is published.
4. The advisory is re-scored above moderate, or a production-reachable path to
   `glob@7.2.3` appears (e.g. a new runtime dependency pulls it).
5. The Dockerfile becomes multi-stage — at which point confirm the dev tree is
   genuinely absent from the runtime image and note it here.

### Review log

| Date | Reviewer | Outcome |
|---|---|---|
| 2026-12-08 | initial acceptance | 18 dev-only moderates accepted; production at 0 |

---

## Dependabot triage policy
- minor/patch: verify in isolation (npm ci; npm audit and --omit=dev; build; full test suite) against main's baseline; merge on exact match.
- major, dev-only: verify; merge only on explicit approval with fully green evidence.
- major, production or build-engine: close on sight; take as a planned migration when a security or feature need arises.
- Security-labelled Dependabot updates are never closed on sight.
- Library majors are never suppressed via dependabot.yml ignore (that could delay security-relevant majors); docker node majors are suppressed because runtime upgrades are planned migrations.
- Grouped PRs: apply the strictest member's path; close the group if any member is close-on-sight; merge only when every member is individually mergeable, with explicit approval where a member requires it.
