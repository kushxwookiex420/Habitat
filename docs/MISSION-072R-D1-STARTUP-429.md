# MISSION 072R — Startup D1 429 failure on the Render staging deployment

Date: 2026-12-10
Failed deployment: `dep-dcd3p1c0916s73b92qqg`
Commit: `07a2cfc8a7b432c5a049207df0e33966e60d8986`
Prior live deployment retained: `a46f6dc27eaf0205e1b36a429613534350ed1432`
Remediation PR: https://github.com/kushxwookiex420/Habitat/pull/282
Implementation head inspected: `571a05dbdc3d4a1da489e610cb61499e42bb0971`

No deploy, restart, tick, mission, D1 write, migration, credential or variable change was made.
Providers and recurring scheduling stayed off.

## 1. Evidence

### What could and could not be inspected

| Source | Result |
| --- | --- |
| Render deployment logs / events | **Not retrieved.** No Render API key is available in this environment (`GET https://api.render.com/v1/services` → 401). The evidence below uses the owner-supplied log signature plus the merged code. |
| Live `/system/status` | HTTP 200, SHA `a46f6dc2…`, environment `staging`, guard active, executor off, providers off, scheduler failed (`duration_exceeded`). The prior deployment is still serving. |
| Staging D1 (read-only) | `habitat_ax_scheduler_locks` and `habitat_ax_tick_runs` exist; lock rows 0. A direct read query succeeded, so the database, account and token were valid during the audit. |
| GitHub CI on `07a2cfc8` | `test` success. The failure is at Render runtime, not build time. |

### Failure signature (owner supplied)

- Build succeeded.
- The runtime process exited with status 1 during startup.
- Startup logs show Cloudflare D1 HTTP 429.
- Several initializers failed: workforce registration, AX network seed, missions, content-job storage.
- Render kept `a46f6dc2` live.

### Why this is rate limiting, not the other candidates

| Candidate | Verdict |
| --- | --- |
| Invalid credentials | No. The same credentials serve the live deployment and a read-only audit query succeeded. A bad token returns 401, not 429. |
| Wrong database selection | No. Staging guard is active, the audit query hit the staging database, and the prior deployment initializes the same database id. |
| Transient upstream failure | Partly: 429 is exactly the D1 answer for an overloaded database or a request queue that is too long (Cloudflare error `7429`, "DB overloaded"). |
| Application-level request amplification | **Yes.** Startup issues a burst of independent D1 HTTP requests, each one request per statement, with no retry. This is the amplifier that turns a short D1 overload into a hard crash. |

This matches Cloudflare's documented behaviour: the D1 HTTP API returns 429 when the database is
overloaded, and Cloudflare advises retrying with exponential backoff and jitter.

## 2. Startup request timeline and dependency map

Startup is a sequential chain in `server.mjs`:

```
providerRuntime.initialize()          (floating promise, runs beside startup)
initializeTaskStorage()               task table, index, lease table, index, list
  -> secretVault.initialize()         vault table, deleteExpired, tiktok token get
  -> workforceRuntime.initialize()    schema probes, hydrate, register agents, register workers, heartbeat
       -> createMissionService()      mission schema probe, worker re-seed
  -> missionRuntime.initialize()      adopts the same service (no second engine)
  -> contentEngine.initialize()       content table, index, list, optional upserts
  -> deviceCommandBridge.initialize() command table, plus 8 additive stores (table + index each),
                                       control row, identity, bootstrap pairing
server.listen()
```

| Initializer | Repository | D1 round-trips (static count) | Concurrency | On failure | Required for startup |
| --- | --- | --- | --- | --- | --- |
| `initializeTaskStorage` | task + dispatch lease | 5 | sequential | throws, no catch | yes (explicit fail-closed design) |
| secret vault | `d1-secret-vault` | 3 | sequential | throws inside same await chain | no, but thrown error aborts the process today |
| workforce | `d1-workforce-repository`, `d1-workforce-v1-repository` | about 10–20 (2 schema probes, hydrate, 2 registrations, worker seed, heartbeat) | sequential | caught, logged `WORKFORCE_INITIALIZATION_FAILED` | no (degrades) |
| missions | mission service / repository | 1–3 | sequential | caught, logged `MISSION_RUNTIME_FAILED` | no (degrades) |
| content jobs | `d1-content-job-repository` | 3 | sequential | throws, no catch | no by design, but aborts today |
| device bridge | command + 8 additive repositories + control store | about 20–25 | sequential | command/control failures are caught; command store throws | command store yes, additive stores no |
| provider runtime | provider execution repository | 0 while disabled | floating promise | caught | no |

Total: roughly **45–55 D1 HTTP requests in the first seconds of a cold start**. Each statement is a
separate HTTP POST; there is no batching. `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT
EXISTS` are repeated on every boot and still cost a round-trip each. There is no deduplication
between the control-row query in `server.mjs` and the same table check inside the bridge.

### Failure behaviour before this fix

- No retry existed anywhere in the startup D1 path (`createD1Query` and every repository query
  simply throw on any non-2xx).
- `Retry-After` was never read.
- The top-level startup chain has no guard around `initializeTaskStorage`, the vault, content storage
  or the bridge's command store, so one 429 threw and Node exited 1.
- Render restarts a failed start, which repeats the whole burst — exactly the retry storm that turns
  a short overload into a loop.

### Comparison with the prior working commit

`git diff a46f6dc2 07a2cfc8` changes only 3 lines in `device-command-bridge.mjs` (the strict tick-run
store from PR #281). `server.mjs`, the task/lease/content/vault repositories, the workforce runtime
and the mission runtime are byte-identical. **PR #281 did not cause the 429.** The merge exposed a
latent crash-on-transient-error defect that a cold start can hit at any time.

## 3. Remediation

PR: https://github.com/kushxwookiex420/Habitat/pull/282
Branch: `fix/gate2r-d1-startup-retry`
Implementation commit: `571a05db`

Smallest change that addresses the confirmed defect:

1. New `d1-transient-retry.mjs` — a `fetch` wrapper used by the server startup path.
   - retries only 429, 500, 502, 503, 504;
   - at most 3 attempts per request;
   - exponential backoff (300 ms, 600 ms) with jitter;
   - `Retry-After` honoured (delta-seconds and HTTP-date); a value larger than the total wait cap is
     not shortened — the request fails closed instead of hammering early;
   - per-request wait cap (5 s) so startup can never hang;
   - 400/401/403/404 and all other statuses return immediately.
2. `server.mjs` — one wrapper instance is passed to the execution-control query, the task and lease
   repositories, the content-job repository, the secret vault, the device bridge, and the workforce
   runtime's durable query.
3. `package.json` — the new module and test file are added to `npm run check`.

Not done, deliberately: no shared request queue, no batching rewrite, no startup barrier, no schema
probe deduplication. The burst is already sequential; the defect is the missing retry, so retrying
is the narrow fix. A queue would be speculative infrastructure.

Safety preserved:

- The strict scheduler ledger from PR #281 is untouched. `scripts/nexus-tick.mjs`,
  `scripts/nexus-recovery.mjs`, `d1-strict-row-query.mjs` and the scheduler adapter are not edited.
- No unreadable ledger becomes an empty ledger.
- Scheduler and mission execution still refuse when required durable storage is unavailable.
- After retry exhaustion the original error is thrown; storage failures stay explicit and fail closed.
- No secret, token or database id is added to the diff.

## 4. Tests

New file `tests/d1-transient-retry.test.mjs` — 8 deterministic tests:

| Test | What it proves |
| --- | --- |
| 429 then success | one retry completes the request |
| Retry-After seconds | waits 1000 ms, not the exponential default |
| Retry-After HTTP-date | parsed to the correct delay |
| exhaustion | 3 attempts, then the 429 is returned |
| 400/401/403/404 | no retry, immediate return |
| oversized Retry-After | no wait, no retry, fail closed |
| concurrent startup | two concurrent requests keep separate budgets, both complete |
| repository exhaustion | `createD1TaskRepository.initialize()` rejects with HTTP 429; never an empty success |

Commands and results:

| Command | Result | Exit |
| --- | --- | --- |
| `node --test tests/d1-transient-retry.test.mjs` | 8 / 8 pass | 0 |
| `node --test tests/nexus-tick.test.mjs tests/nexus-recovery.test.mjs` | 40 / 40 pass (scheduler unchanged) | 0 |
| `npm test` | 2861 / 2861 pass, 0 fail, 0 skipped | 0 |
| `npm run check` | pass | 0 |

## 5. Remaining risks

1. If D1 stays overloaded for longer than the retry budget, startup still fails closed and the old
   deployment stays live. That is intentional; it is not a fix for a sustained outage.
2. Startup still issues roughly 45–55 requests. Retries add load under stress (at most 2 extra
   requests per failed request). A later change could batch the DDL probe statements, but that is a
   larger change and was not justified by this incident.
3. 5xx retries can, in theory, repeat a write whose response was lost. The startup writes are
   idempotent (`CREATE ... IF NOT EXISTS`, upserts, deterministic ids); task row inserts use the task
   id as primary key.
4. Render logs were not available, so exact timestamps, request order and the precise first failing
   initializer are inferred from code plus the owner's log summary. The code-level defect is
   independent of that ordering: any 429 on any startup request aborts the process.
5. Deployed SHA is still `a46f6dc2`. This PR is not deployed and must not be deployed without owner
   approval.

## 6. Verdict

**CODE DEFECT CONFIRMED — smallest safe remediation prepared, tests green, PR open, not merged.**

Root cause: a cold-start burst of ~45–55 unbatched D1 HTTP requests, with no retry and no guard, so
one transient D1 429 aborted the Node process (exit 1) and failed the Render deployment. It is not a
credential, database-selection or PR #281 regression. PR #282 retries only 429/5xx with bounded
backoff and honours `Retry-After`; the scheduler remains fail-closed.

Owner approval still needed before deployment. No deployment was started.
