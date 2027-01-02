# MISSION 072R — Startup D1 429 failure on the Render staging deployment

Date: 2026-12-10
Failed deployment: `dep-dcd3p1c0916s73b92qqg`
Commit: `07a2cfc8a7b432c5a049207df0e33966e60d8986`
Prior live deployment retained: `a46f6dc27eaf0205e1b36a429613534350ed1432`
Remediation PR: https://github.com/kushxwookiex420/Habitat/pull/282
Code head: `b19d7378eb241a5e002f914014746ed238bd59e2` (this document is the next commit on the same
branch; the PR shows the exact final head).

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
seal retry wrapper                    no retry is possible after this line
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

## 3. Startup-only retry boundary

The retry wrapper exists **only for startup initialisation**. It is created at the top of
`server.mjs`, passed to the startup construction sites, and **sealed before `app.listen()`**:

```
d1StartupFetch.seal();
console.log("D1_STARTUP_RETRY_SEALED", ...);
```

After `seal()` the returned function passes every request straight to the underlying `fetch`. It
makes no extra request, waits for nothing and inspects no status. Long-lived repositories may still
hold the function; it is inert. This is the enforced boundary between startup retry and runtime
traffic:

- startup: bounded retry of 429/500/502/503/504, for schema probes and idempotent DDL/DML only;
- runtime: one request, original response returned to the repository, no retry of a write whose 5xx
  response may have been lost.

Sealing also stops retries that are already in flight:

- `sealed` is re-checked immediately after every awaited fetch, before status inspection, so a late
  429/5xx returns unchanged instead of entering the retry path;
- `sealed` is re-checked after every awaited backoff and before the next attempt;
- calls that begin after sealing take the fast path: one ordinary fetch, no inspection;
- a request that began before sealing is never retried after sealing.

Tests: a held fetch sealed mid-flight makes exactly one request and returns the original 429; a held
backoff sealed mid-sleep makes no second request; a task repository initialised with the wrapper,
then sealed, then a failing write makes exactly one request and rejects; a sealed wrapper makes one
request on 500.

### Pre-seal timers

Interval length is not used as a guarantee. **Every timer and background worker starts only after
`seal()`**:

- server heartbeat monitor interval;
- MCP dispatch interval;
- task sweeper (`taskSweeper.start()`);
- workforce heartbeat loop (`startHeartbeatOnInitialize: false`, then `startHeartbeat()` after seal);
- Nexus worker (`initialize({ startWorker: false })`, then `startNexusWorker()` after seal).

They are queued in `postSealStarts` and run immediately after the seal line, before `app.listen()`.
No timer can therefore call D1 before retries are disabled, even when startup takes longer than the
timer interval. Workforce deferral has a regression test.

## 4. Startup D1 consumer coverage matrix

"Startup retry" means the repository receives the wrapper and its **initialisation** call can retry.
Every one becomes ordinary fetch after `seal()`.

| Consumer | Created at startup | Startup fetch | Failure behaviour | Required? |
| --- | --- | --- | --- | --- |
| Execution controls (`createQueryControlRepository`) | yes | startup retry | caught in bridge, reports `control_store_unavailable` | required for gating; startup continues |
| Task store + dispatch leases | yes | startup retry | throws, no catch | **required, fail closed** |
| Secret vault | when key valid | startup retry | throws in main chain | optional by design, fatal today |
| Content-job storage | when D1 configured | startup retry | throws in main chain | optional by design, fatal today |
| Workforce runtime (agents, leases, heartbeat) | when enabled | startup retry via `d1StartupRowQuery` | caught, logs `WORKFORCE_INITIALIZATION_FAILED` | optional, degrades |
| Mission service / runtime | when enabled | shares the workforce query | caught, logs `MISSION_RUNTIME_FAILED` | optional, degrades |
| Mission runtime fallback store | only if no shared service | **ordinary fetch** (own `createD1RowQuery`) | caught | optional, degrades |
| Integration gateway | when flag on | startup retry | caught, `AX_GATEWAY_STORAGE_UNAVAILABLE` | optional, degrades |
| Heartbeat monitor repository | when flag on | startup retry | caught, `AX_HEARTBEAT_STORAGE_UNAVAILABLE` | optional, degrades |
| MCP events repository | when flag on | startup retry | caught, `AX_MCP_STORAGE_UNAVAILABLE` | optional, degrades |
| Ax browser repository | when flag on | startup retry | caught, `AX_BROWSER_STORAGE_UNAVAILABLE` | optional, degrades |
| Cockpit repository | when D1 configured | startup retry | caught, `AX_COCKPIT_STORAGE_UNAVAILABLE` | optional, degrades |
| Opportunity pipeline repository | when D1 configured | startup retry | caught, `AX_PIPELINE_STORAGE_UNAVAILABLE` | optional, degrades |
| Device command store | yes | startup retry | `store.initialize()` throws, no catch | required for the bridge, fail closed |
| Additive bridge stores: memory, notifications, objectives, incidents, security events, scheduler, messages, screenshots | yes | startup retry | each caught in its own loop iteration | optional, degrades |
| Tick-run ledger (strict) | yes | startup retry during construction | read-only queries later; strict contract unchanged | required for scheduler proof; never written here |
| Nexus runtime / command-task query | when bridge starts | startup retry during init | init catch, deferred retry | optional, degrades |
| Bridge cost ledger | lazily | startup retry; ordinary after seal | lazy queries only | optional |
| Provider runtime schema probe | yes | startup retry | caught, `PROVIDER_RUNTIME_INIT_FAILED` | optional, degrades |

Intentionally on ordinary fetch (no retry at all):

- mission runtime fallback store (only when no shared workforce service exists);
- standalone scripts, including `scripts/nexus-tick.mjs`, `scripts/nexus-recovery.mjs` and the
  staging acceptance scripts;
- any repository built outside `server.mjs` and the bridge.

These keep their existing fail-closed behaviour. The strict ledger and recovery paths from PR #281
are untouched and still refuse on an unreadable ledger.

## 5. Retry contract

- Retryable: **429, 500, 502, 503, 504 only**, and only before `seal()`.
- Everything else (400, 401, 403, 404, …) returns immediately. No retry.
- At most **3 attempts per request**; local backoff 300 ms then 600 ms with jitter.
- **Retry-After is used unchanged** (seconds or HTTP-date).
  - above the 5 s total cap: return the original response without retry and without sleeping;
  - would push cumulative wait over the cap: same, even on a later attempt. A first 3 s wait followed
    by a second 3 s Retry-After returns the second 429 immediately, total wait 3 s;
  - `maxDelayMs` (2 s) applies only to local backoff when the header is absent or invalid.
- Invalid Retry-After falls back to bounded local backoff.
- Exhaustion returns the original response; the repository throws its own error. No failed read
  becomes an empty success.
- A thrown network error is **not retried**; it propagates as before.
- `onRetry` receives only `{ attempt, status, delayMs, requestedDelayMs }` — no SQL, URL,
  credentials, database id or body.

## 6. Tests

`tests/d1-transient-retry.test.mjs` — 19 deterministic tests, plus 1 deferred-heartbeat test in
`tests/ax-workforce-runtime.test.mjs`:

| Test | Proves |
| --- | --- |
| seal during in-flight fetch | original 429 returned, exactly one request |
| seal during retry sleep | no second request, original 429 returned |
| workforce heartbeat deferred | loop starts only when `startHeartbeat()` is called after seal |
| 429 then success | one retry completes |
| Retry-After 1 s, 3 s, 4 s | used unchanged, above the 2 s backoff cap |
| Retry-After HTTP-date | parsed; 3 s used unchanged |
| Retry-After exactly 5 s | honoured at the cap |
| Retry-After 600 s | no retry, no wait |
| two 3 s Retry-After responses | second 429 returned immediately; total wait 3 s ≤ 5 s |
| invalid Retry-After | bounded local backoff (300 ms) |
| exhaustion | 3 attempts, 429 returned |
| 400/401/403/404 | one attempt, no wait |
| concurrent startup requests | separate budgets, both complete |
| shared startup fetch | task + lease + list + content + vault complete with one 429; 9 requests |
| sealed wrapper, 500 | exactly one request |
| sealed wrapper retained by task repo | runtime write makes one request and rejects with HTTP 503 |
| repository exhaustion | `initialize()` rejects with HTTP 429 |

| Command | Result | Exit |
| --- | --- | --- |
| `node --test tests/d1-transient-retry.test.mjs` | 19 / 19 pass | 0 |
| `node --test tests/ax-workforce-runtime.test.mjs` | 13 / 13 pass | 0 |
| `node --test tests/nexus-tick.test.mjs tests/nexus-recovery.test.mjs` | 40 / 40 pass | 0 |
| `npm test` | 2873 / 2873 pass, 0 fail, 0 skipped | 0 |
| `npm run check` | pass | 0 |

## 7. Limitations

1. Exact Render log timestamps, order and first failing initializer are not available. The defect is
   order-independent: any 429 on any startup request aborted the process.
2. A sustained D1 overload beyond the retry budget still fails startup and keeps the old deployment
   live. Intended fail-closed behaviour.
3. Optional store failures still degrade; required stores still throw. This PR does not turn optional
   services into required services.
4. The vault and content-job initializers are optional in name but remain unguarded in the startup
   chain, so failure is still fatal. Changing that would change durable-write semantics; out of scope.
5. Startup still issues the same 45–55 statements; retries add at most 2 requests per failed request
   and do not batch or deduplicate probes.
6. During startup only, a 5xx retry can repeat a write whose response was lost. Every startup write is
   idempotent (`IF NOT EXISTS`, upserts, deterministic ids, task id primary key). After `seal()` no
   write is ever retried, in flight or new, so runtime command, mission, gateway, scheduler,
   notification, MCP and cost-ledger writes are never duplicated by this wrapper.
7. Timers and workers are all started after the seal. If a future timer is added before the seal,
   the seal re-checks still stop in-flight retries, but the timer would be outside this guarantee.
8. The mission runtime fallback store and standalone scripts are not wired to the retry wrapper.
9. The PR is not deployed. Deployed SHA remains `a46f6dc2`.

## 8. Verdict

**DEFECT FIXED IN CODE, STARTUP/RUNTIME RETRY BOUNDARY ENFORCED, TESTS GREEN, PR OPEN, NOT MERGED.**

Root cause: cold-start burst of ~45–55 unbatched D1 HTTP requests, no retry, no guard around
required awaits; one transient 429 exited the process. Retry is now startup-only and sealed before
the server accepts traffic, Retry-After is never shortened, and the strict ledger contract from
PR #281 is unchanged.
