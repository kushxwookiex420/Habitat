# MISSION 072R — Startup D1 429 failure on the Render staging deployment

Date: 2026-12-10
Failed deployment: `dep-dcd3p1c0916s73b92qqg`
Commit: `07a2cfc8a7b432c5a049207df0e33966e60d8986`
Prior live deployment retained: `a46f6dc27eaf0205e1b36a429613534350ed1432`
Remediation PR: https://github.com/kushxwookiex420/Habitat/pull/282
Head: `faaa8344` (code + tests) on branch `fix/gate2r-d1-startup-retry`; this document is the next
commit on the same branch. The PR shows the exact final head SHA.

No deploy, restart, tick, mission, D1 write, migration, credential or variable change was made.
Providers and recurring scheduling stayed off.

## 1. Evidence and limits

| Source | Result |
| --- | --- |
| Render deployment logs / events | **Not retrieved.** No Render API key is available (`api.render.com` → 401). Analysis uses the owner-supplied log signature plus the merged code. |
| Live `/system/status` | At audit time HTTP 200, SHA `a46f6dc2…`, staging guard active, executor and providers off, scheduler failed (`duration_exceeded`). A later cold-start read timed out, so live flag values were not re-read. |
| Staging D1 (read-only) | `habitat_ax_scheduler_locks` and `habitat_ax_tick_runs` exist; lock rows 0. A direct read query succeeded, so credentials and database selection were valid during the audit. |
| GitHub CI on `07a2cfc8` | `test` success. The failure happened at Render runtime, not build time. |

Failure signature: build succeeded, runtime exited 1, logs show Cloudflare D1 HTTP 429, workforce
registration / AX network seed / missions / content-job storage failed, Render kept the old deploy.

Why 429 and not the other candidates: the same credentials serve the live deployment and a read-only
query succeeded (not 401/invalid), the target is the guarded staging database (not production or a
wrong id), and Cloudflare documents HTTP 429 for an overloaded D1 database (error 7429, queue too
long or excessive resources in a 10 s window). No retry existed, so one 429 became a crash.

## 2. Startup timeline

```
providerRuntime.initialize()          floating promise, schema probe (optional, caught)
executionControls init                control row probe (caught in bridge; required for gating)
initializeTaskStorage()               task table, index, lease table, index, list   (required)
  -> secretVault.initialize()         vault table, deleteExpired, tiktok get        (unguarded)
  -> workforceRuntime.initialize()    schema probes, hydrate, agent/worker registration, heartbeat (optional, caught)
       -> createMissionService()      mission schema probe, worker re-seed          (optional, caught)
  -> missionRuntime.initialize()      adopts the same service (no second engine)   (optional, caught)
  -> contentEngine.initialize()       content table, index, list                     (unguarded)
  -> deviceCommandBridge.initialize() command store + 8 additive stores + identity + pairing
server.listen()
```

Sequential request burst, roughly **45–55 statements** on a cold start, one HTTP POST per statement.
`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` probes repeat on every boot. There is no
batching and no deduplication between the control-row probe in `server.mjs` and the same table check
inside the bridge.

Before the fix there was no retry anywhere in this path and no guard around the required awaits, so a
single 429 threw, Node exited 1, Render restarted, and the full burst repeated.

`git diff a46f6dc2 07a2cfc8` changes only 3 lines in `device-command-bridge.mjs` (strict tick-run
store from PR #281). `server.mjs` and every startup repository are identical. PR #281 did not cause
the 429; the merge exposed a latent crash-on-transient-error defect.

## 3. Startup D1 consumer coverage matrix

"Wired" means the repository receives `d1StartupFetch` in `server.mjs` or `fetchImpl` in the bridge.
"Degrades" means the initializer catches its own error and the server still starts.

| Consumer | Created at startup | Fetch path after this PR | Failure behaviour | Required? |
| --- | --- | --- | --- | --- |
| Execution controls (`createQueryControlRepository`) | yes | **wired** (`d1StartupFetch`) | caught in bridge, reports `control_store_unavailable` | required for execution gating; startup continues |
| Task store + dispatch leases | yes | **wired** | throws, no catch | **required, fail closed** |
| Secret vault | when key valid | **wired** | throws in main chain | optional by design, but fatal today (unchanged) |
| Content-job storage | when D1 configured | **wired** | throws in main chain | optional by design, but fatal today (unchanged) |
| Workforce runtime (agents, leases, heartbeat) | when enabled | **wired** via shared `d1StartupRowQuery` | caught, logs `WORKFORCE_INITIALIZATION_FAILED` | optional, degrades |
| Mission service / runtime | when enabled | shares the workforce query | caught, logs `MISSION_RUNTIME_FAILED` | optional, degrades |
| Mission runtime fallback store | only if no shared service | **not wired** (own `createD1RowQuery`) | caught | optional, degrades |
| Integration gateway | when flag on | **wired** | caught, logs `AX_GATEWAY_STORAGE_UNAVAILABLE` | optional, degrades |
| Heartbeat monitor repository | when flag on | **wired** | caught, logs `AX_HEARTBEAT_STORAGE_UNAVAILABLE` | optional, degrades |
| MCP events repository | when flag on | **wired** | caught, logs `AX_MCP_STORAGE_UNAVAILABLE` | optional, degrades |
| Ax browser repository | when flag on | **wired** | caught, logs `AX_BROWSER_STORAGE_UNAVAILABLE` | optional, degrades |
| Cockpit repository | when D1 configured | **wired** | caught, logs `AX_COCKPIT_STORAGE_UNAVAILABLE` | optional, degrades |
| Opportunity pipeline repository | when D1 configured | **wired** | caught, logs `AX_PIPELINE_STORAGE_UNAVAILABLE` | optional, degrades |
| Device command store | yes | **wired** | `store.initialize()` throws, no catch | required for the bridge, fail closed |
| Additive bridge stores: memory, notifications, objectives, incidents, security events, scheduler, messages, screenshots | yes | **wired** | each caught in its own loop iteration | optional, degrades |
| Tick-run ledger (strict) | yes | **wired** (`createStrictD1RowQuery`) | read-only queries; strict empty/malformed contract unchanged | required for scheduler proof; not written here |
| Nexus runtime / command-task query | when bridge starts | **wired** via `fetchImpl` and `runtimeQuery` | init catch, deferred retry | optional, degrades |
| Bridge cost ledger | lazily | **wired** (`createD1CostLedgerStoreFromEnv(env, { fetchImpl })`) | lazy queries only | optional |
| Provider runtime schema probe | yes | **wired** (`fetchImpl`) | caught, logs `PROVIDER_RUNTIME_INIT_FAILED` | optional, degrades |

Not claimed: every D1 request is not covered. The two known gaps are the mission runtime fallback
store (only when no shared workforce service exists) and repositories built outside the server
startup path (standalone scripts, tick and recovery entry points). They keep their existing
fail-closed behaviour and do not retry.

## 4. Retry contract

Implemented in `d1-transient-retry.mjs`:

- Retryable: **429, 500, 502, 503, 504 only**.
- Everything else (400, 401, 403, 404, …) is returned immediately. No retry.
- At most **3 attempts per request**; backoff 300 ms then 600 ms with jitter.
- **Retry-After is used unchanged** when it is valid:
  - seconds and HTTP-date are both parsed;
  - a value above `maxTotalWaitMs` (5 s) returns the original response **without retrying and without
    sleeping**;
  - a value that would push the cumulative wait over the cap does the same;
  - `maxDelayMs` (2 s) applies **only** to locally calculated backoff when Retry-After is absent or
    unparseable.
- Total wait is capped per request; startup cannot hang.
- Exhaustion returns the original response. The repository then throws its own error. No failed read
  becomes an empty success.
- Network throw (fetch rejects): **not retried**; it propagates exactly as before. The wrapper only
  inspects HTTP responses.
- The optional `onRetry` callback receives `{ attempt, status, delayMs, requestedDelayMs }` only —
  no SQL, URL, credentials, database id or response body. It is not used in production wiring.

## 5. Tests

`tests/d1-transient-retry.test.mjs` — 13 deterministic tests:

| Test | Proves |
| --- | --- |
| 429 then success | one retry completes |
| Retry-After 1 s | server delay used |
| Retry-After 3 s and 4 s | used unchanged, above the 2 s backoff cap |
| Retry-After HTTP-date | parsed; 3 s date used unchanged |
| Retry-After exactly 5 s | honoured at the total cap |
| Retry-After 600 s | no retry, no wait, fail closed |
| exhaustion | 3 attempts, 429 returned |
| 400/401/403/404 | one attempt, no wait |
| concurrent startup requests | separate budgets, both complete |
| shared startup fetch | task + lease + list + content + vault initializers all complete with one 429 retried; exactly 9 requests |
| repository exhaustion | `createD1TaskRepository.initialize()` rejects with HTTP 429 |

| Command | Result | Exit |
| --- | --- | --- |
| `node --test tests/d1-transient-retry.test.mjs` | 13 / 13 pass | 0 |
| `node --test tests/nexus-tick.test.mjs tests/nexus-recovery.test.mjs` | 40 / 40 pass | 0 |
| `npm test` | 2866 / 2866 pass, 0 fail, 0 skipped | 0 |
| `npm run check` | pass | 0 |

## 6. Limitations

1. Exact Render log timestamps, order and first failing initializer are not available. The defect is
   order-independent: any 429 on any startup request aborted the process.
2. A sustained D1 overload beyond the retry budget still fails startup and keeps the old deployment
   live. That is intended fail-closed behaviour.
3. Optional store failures still degrade (as designed); required stores still throw. This PR does not
   turn optional services into required services.
4. The vault and content-job initializers are optional in name but remain unguarded in the startup
   chain, so their failure is still fatal. Changing that would change durable-write semantics; it is
   deliberately out of scope.
5. Startup still issues the same 45–55 statements; retries add at most 2 requests per failed request
   and do not batch or deduplicate probes.
6. 5xx retries can repeat a write whose response was lost. Startup writes are idempotent
   (`IF NOT EXISTS`, upserts, task id primary key).
7. The mission runtime fallback store and standalone scripts are not wired to the retry wrapper.
8. The PR is not deployed. Deployed SHA remains `a46f6dc2`.

## 7. Verdict

**DEFECT FIXED IN CODE, TESTS GREEN, PR OPEN, NOT MERGED.**

Root cause: cold-start burst of ~45–55 unbatched D1 HTTP requests, no retry, no guard around
required awaits; one transient 429 exited the process. Retry-After is now never shortened, retry is
bounded and fail-closed, and the scheduler ledger contract from PR #281 is untouched.
