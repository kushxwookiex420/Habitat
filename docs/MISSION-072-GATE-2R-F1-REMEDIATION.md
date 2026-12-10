# MISSION 072 — Gate 2R F-1 Remediation (fail-closed scheduler compatibility)

Date: 2026-12-10
Base: `a46f6dc27eaf0205e1b36a429613534350ed1432` (`staging/integration`)
Mode: implement F-1 only, plus a read-only database-variable audit.

No merge, deploy, restart, D1 write, migration, tick, mission submission, provider activation,
credential change, GitHub variable/secret change, Render change or production access was made.
The executor stays disabled.

## 1. What changed

| File | Change |
| --- | --- |
| `ax-scheduler-compat.mjs` | Removed the legacy fallback tick. A `tick_ledger_unavailable` answer now returns a structured refusal before any work. Added `drive()` so a thrown call or a non-object answer refuses instead of executing (`scheduler_unavailable`, `scheduler_protocol_error`). `legacy` is now documented and used for read-only status fields only. |
| `ax-bounded-scheduler.mjs` | Guard 1: a ledger read that returns a non-object/non-null value refuses with `tick_ledger_unavailable` before lock acquisition, maintenance or mission work. Guard 2 (F-1B): a missing `tickRuns.latest` is a refusal, not `null`; a non-null summary must carry a non-empty `runId`, a `lane`, a known `outcome` and a parseable `startedAt`. Guard 3 (F-1C): a closed outcome (`ok`, `failed`, `interrupted`, `incomplete`) must also carry a parseable `finishedAt`; a close earlier than the start is refused; a `running` row may omit `finishedAt`. Only a valid `null` means "empty ledger". |
| `ax-tick-run-repository.mjs` | F-1B: the internal `all()` now throws `TickRunConflict` on a non-array query response instead of returning `[]`; `latest()` refuses a row without a run id or usable start time. `supportsFencing()` therefore returns false for a malformed probe response, because the throw lands in its existing catch. |
| `d1-strict-row-query.mjs` (new) | F-1C: scheduler-only strict adapter. It rejects a missing `result` array, a non-array envelope, and any result item without a `results` array. A genuine empty SELECT still returns `[]`. The shared `createD1RowQuery` is unchanged. |
| `device-command-bridge.mjs`, `scripts/nexus-tick.mjs`, `scripts/nexus-recovery.mjs` | F-1C: every production tick-ledger query is built with `createStrictD1RowQuery`. Other repositories keep the shared adapter. |
| `scripts/nexus-tick.mjs` | F-1D/F-1E-A: the one-shot worker is an execution path. A failed ledger `verify()`/`begin()` returns exit 1 with `state: tick_ledger_unavailable` before the engine, worker, adapters, claim or mission work. A `begin()` answer must be an object with `ok: true`, no `duplicate: true`, and the exact submitted non-empty `runId`; anything else refuses with `tick_run_begin_rejected`. |
| `tests/mission-072-f1-fail-closed.test.mjs` | Regression suite for F-1 and F-1B (13 tests). |
| `tests/mission-078-scheduler-bypass.test.mjs` | The old test that asserted the fallback ran is replaced by one that asserts the legacy tick is never called on a ledger refusal. |
| `tests/ax-nexus-e2e.test.mjs` | Fixture now applies `0028_ax_tick_runs.sql` as well as `0033`, so the end-to-end exchange runs on the fenced path instead of the removed fallback. Test-only change; production migrations untouched. |

Refusal shape for an unreadable ledger:

```json
{ "ok": false, "ran": false, "tickId": null, "code": "tick_ledger_unavailable",
  "reason": "tick_ledger_unavailable",
  "error": "The scheduler refused to run: the durable tick ledger is unavailable. …",
  "bounded": { "version": 1, "code": "tick_ledger_unavailable", "degraded": false, "fallback": null } }
```

### Requirement → evidence

| Requirement | Test |
| --- | --- |
| Ledger read succeeds → fenced path only | `a fenced success passes through and the legacy path is never touched` |
| Ledger read fails → execution refused | `an unreadable ledger refuses execution and does not call the legacy tick` |
| Ledger table missing → execution refused | `a missing ownership/ledger table (fencing_unavailable) refuses execution` |
| Ledger malformed/unexpected → refused | `a malformed or unexpected scheduler answer refuses instead of executing`; `the bounded scheduler refuses malformed ledger data before it acquires the lock` |
| Missing `latest()` → refused before work | `a missing latest() is a ledger refusal, not an empty ledger` (lock acquire counter 0) |
| Non-array query response → refused | `a non-array query response is rejected instead of becoming an empty result` (`latest()` and `verify()` reject; probe false) |
| Malformed ownership-probe response → refused | `a malformed ownership-probe response refuses before any lock is acquired` |
| Malformed latest-run summary → refused | `a malformed latest-run summary refuses before any lock is acquired` (6 shapes: no runId, no lane, no startedAt, bad startedAt, bad finishedAt, blank runId) |
| Valid empty ledger → fenced path still runs | `a genuinely empty, valid ledger still permits the fenced path` (tick ok, one run, ledger row written) |
| Malformed D1 envelope → no empty ownership table | `a malformed strict D1 envelope cannot become an empty ownership table` (4 envelope shapes) |
| Malformed D1 envelope → no empty tick ledger | `a malformed strict D1 envelope cannot become an empty tick ledger or evade the refusal` (probe false, acquire 0, run 0) |
| Valid empty SELECT stays valid | `a valid empty SELECT stays valid under the strict adapter` |
| D1 HTTP/query errors fail closed | `D1 HTTP and query errors stay fail-closed` (HTTP 500, thrown fetch) |
| Closed outcome without `finishedAt` refused | `a malformed latest-run summary refuses before any lock is acquired` (adds `ok`/`failed` without close time) |
| Running outcome without `finishedAt` accepted | `a running summary without finishedAt is valid and permits the tick` |
| Invalid timestamp ordering refused | summary test case `finishedAt < startedAt` |
| All production sites are strict | `every production scheduler ledger query is constructed in strict mode` |
| Non-scheduler repositories unchanged | `non-strict repositories keep their existing empty-array behaviour` |
| Missing tick table refuses the one-shot worker | `a missing tick-run table refuses before any claim, adapter or worker work` |
| Malformed envelope refuses the one-shot worker | `a malformed D1 envelope for the ledger refuses execution` |
| Network/query failure refuses the one-shot worker | `a ledger network or query failure refuses execution` |
| Failed run-row write refuses | `a failed run-row write refuses execution even when the read succeeds` |
| Valid empty ledger still ticks | `a valid empty ledger still executes and writes its run row` |
| Recovery: malformed ledger is not empty and applies nothing | `a malformed ledger read is reported, never treated as empty, and applies nothing` |
| Every invalid `begin()` answer refuses | `every invalid begin() answer refuses before the worker runs` (11 shapes, each exit 1, adapter 0, task queued, no reap) |
| Recovery fails before the supervisor on malformed/missing/failed ledger | `an unreadable required tick ledger fails the pass before the supervisor: <mode>` (malformed, missing, query failure, reap failure): `ok:false`, exit 1, no cycle/decision rows, stale run and delivery untouched |
| Legacy compatibility path cannot execute after any fencing failure | `the legacy compatibility path cannot execute after any fencing failure` (4 failure codes, legacy tick and recovery counters stay 0) |
| Valid fenced execution unchanged | `a fenced success passes through…`; all 21 existing fencing tests; full suite |
| No mission advancement or side effects after refusal | legacy tick/recovery counters 0; bounded `runOnce` counter 0 in the malformed-ledger test |

Fencing, authentication, lock ownership, lease expiry and ledger-close checks were not weakened;
no code in those paths was edited beyond the ledger-contract guards.

### F-1E: result contracts and recovery fail-pass

**F-1E-A** — `scripts/nexus-tick.mjs` validates the `begin()` result, not just its exception path.
Rejected: `null`, non-objects, `{ok:false}`, `{duplicate:true}`, missing/blank `runId`, a run id that
does not equal the submitted one, and non-boolean `ok`. All return exit 1 with
`reason: tick_run_begin_rejected` before the engine exists. The reaper only runs after a valid row.

`begin()` callers audited: the bounded scheduler (`ax-bounded-scheduler.mjs`) already refuses
`ok:false`/`duplicate` as `tick_run_conflict`; the new validation is the one-shot path only. The
repository method itself is unchanged.

**F-1E-B** — `scripts/nexus-recovery.mjs` treats the tick ledger as a required read. A failed
`verify()` returns `ok:false`, `exitCode:1` with `tick_run_schema_missing` or
`tick_run_store_unavailable`; a failed `reapStale()` returns `tick_run_reap_failed`. The return
happens before the supervisor repository is created, before `supervisor.cycle()`, and before any
cycle or decision row is written. Recovery stays read-only: no task execution, no provider call,
no applied recovery action.

### F-1D: the one-shot worker fails closed

`scripts/nexus-tick.mjs` claims and runs tasks, so it is an execution entrypoint, not a diagnostic.
A missing 0028 table, a malformed envelope or a failed ledger query now returns `exitCode: 1` with
`state: tick_ledger_unavailable`, before the engine is built or any adapter runs. A failed
`begin()` refuses the same way. A valid empty ledger still ticks and writes its run row.

| Reachable execution path | Ledger gate |
| --- | --- |
| `POST /ax/command/scheduler/tick` (bridge) | Bounded scheduler probes fence + ledger and refuses before the lock; strict ledger adapter |
| Control Center tick button | Same route as above |
| `scripts/nexus-tick.mjs` (one-shot, used by the dormant `nexus-free-d1-scheduler.yml`) | Verify + begin refusal before the worker (F-1D) |
| `scripts/activation-live-test.mjs` | Calls `runTick`, so it inherits F-1D |
| `scripts/scheduler-tick-proof.mjs` | In-memory proof harness, no production wiring |
| `scripts/nexus-recovery.mjs` | Read-only pass: `applyRecovery: null`, `allowedActions: []`. A malformed/missing ledger read is reported as `tickRuns.available: false`, never as an empty ledger, and applies nothing. |
| `staging-scheduler-tick.yml`, `staging-scheduler-recurring.yml`, `nexus-free-d1-scheduler.yml` | Call the HTTP route or `nexus-tick`; both gates above apply. The two recurring files are not on `main` and their variables are absent. |

### F-1C: D1 envelope and closed-summary hardening

| Hole | Fix |
| --- | --- |
| `createD1Query` returned `payload.result || []`; `createD1RowQuery` flattened a missing result array to `[]` | New `d1-strict-row-query.mjs` throws on a missing/non-array `result` or an item without `results`; valid empty SELECT still `[]` |
| Scheduler used the shared adapter | Bridge, `nexus-tick` and `nexus-recovery` now build the tick ledger from the strict adapter; a static test pins all three |
| Closed summary without `finishedAt` skipped the overrun check | `isValidRunSummary` requires `finishedAt` for `ok`/`failed`/`interrupted`/`incomplete`, and refuses a close earlier than the start; `running` may omit it |
| Unknown outcome or bad timestamps | Refused with `tick_ledger_unavailable` before the lock |

F-1C regression coverage: malformed envelope → ownership probe false; malformed envelope → ledger
refusal; valid empty SELECT accepted; HTTP 500 and thrown fetch fail closed; closed-without-
`finishedAt` refused; running-without-`finishedAt` accepted; reversed ordering refused; non-strict
repositories keep `[]`; all three production sites use the strict adapter.

### F-1B: ledger contract hardening

| Hole | Fix |
| --- | --- |
| `typeof tickRuns.latest !== "function"` silently became `null` (empty ledger) | Refuse `tick_ledger_unavailable` before probe completion, lock acquisition or work |
| `all()` in `createQueryTickRuns` turned any non-array answer into `[]` | Throw `TickRunConflict`; `supportsFencing()` then returns false through its catch |
| `latest()` mapped a partial row into a summary | Reject a row without `run_id` or a parseable `started_at` |
| A non-null but partial summary was treated as a normal previous run | Require `runId`, `lane`, known `outcome`, parseable `startedAt`, and valid `finishedAt` when present |
| A malformed D1 envelope became `[]` inside `createD1RowQuery` before ledger validation | New strict scheduler adapter rejects it; wiring audit covers all three production sites |
| A closed summary without `finishedAt` skipped the overrun acknowledgement gate | Closed outcomes now require a valid `finishedAt`; impossible ordering is refused |

All four guards run before `schedulerStore.acquire`; the tests assert the acquire counter is 0
and the run callback is 0 after every refusal. There is still no legacy execution path.

## 2. Database-variable consumer matrix (read-only)

Repository variables present (names only): `HABITAT_D1_DATABASE_ID` (production id),
`HABITAT_STAGING_D1_DATABASE_ID`. `HABITAT_PRODUCTION_D1_DATABASE_ID` is **not** a repository
variable, but code already reads it as an optional production declaration
(`scripts/nexus-tick.mjs:190`, `d1-artifact-store.mjs:447`).

### Workflows (24 files mention `HABITAT_D1_DATABASE_ID`)

| Role | Files | Notes |
| --- | --- | --- |
| Production id used only as an exclusion / comparison | 20: `d1-staging-verify`, `staging-acceptance`, `staging-ax-command-roundtrip`, `staging-d1-0020-0021`, `staging-d1-0029-supervisor`, `staging-d1-0031-provider-executions`, `staging-d1-0032-artifacts`, `staging-d1-0033-scheduler-fencing`, `staging-d1-migrate-0023-0027`, `staging-d1-migrate-0024`, `staging-d1-migrate-0030`, `staging-d1-migrate-0032`, `staging-first-mission`, `staging-ingest-opportunities`, `staging-migrate`, `staging-post-deploy-verify`, `staging-readonly-audit`, `staging-scheduler-health`, `staging-scheduler-recurring`, `staging-scheduler-tick` | Target comes from `HABITAT_STAGING_D1_DATABASE_ID`. Example: `staging-scheduler-tick.yml:123` sets `PROD_DB`. |
| Staging target; production id compared | `staging-gateway-read-verify.yml:58-65` | `HABITAT_D1_DATABASE_ID` is set to the **staging** variable; production id is the refusal guard. |
| Comparison only, no connection | `staging-credential-inventory.yml:41-42` | Passes both ids to the inventory; it checks identity and booleans. |
| Production id only in an inequality check | `nexus-d1-live.yml:28-36` | Writes to `NEXUS_D1_TEST_DATABASE_ID`; production id must differ. Manual-only (`confirm=isolated`). |
| **Ambiguous: working database from a secret** | `nexus-free-d1-scheduler.yml:40,106` | Uses `secrets.HABITAT_D1_DATABASE_ID` as the DB it ticks, with `NEXUS_RUNTIME_ENABLED=true`. Not on `main`; gate `NEXUS_SCHEDULER_ENABLED` absent. |

### Runtime and configuration

| Consumer | Name | Meaning |
| --- | --- | --- |
| `server.mjs`, `device-habitat.mjs`, `capability-status.mjs`, `mission-runtime.mjs`, `scripts/nexus-tick.mjs`, `scripts/nexus-recovery.mjs` | `env.HABITAT_D1_DATABASE_ID` | Per-service working database id. On staging this must be the staging id. |
| `render.staging.yaml:27`, `deploy/render.staging.yaml:33` | `HABITAT_D1_DATABASE_ID` | Render env key, `sync: false`; value is set in the Render dashboard. |
| Staging scripts (`staging-readonly-audit`, `staging-credential-inventory`, `staging-tick-evidence`, `habitat-agent-worker`, `mission-049…`) | `HABITAT_STAGING_D1_DATABASE_ID` | Staging target / identity assertion. |
| GitHub secrets (names only) | `HABITAT_D1_API_TOKEN`, `HABITAT_AX_COMMAND_TOKEN`, `HABITAT_STAGING_TASKS_TOKEN`, `HABITAT_AUTONOMOUS_SCHEDULER_TOKEN`, `HABITAT_BASE_URL` | No `AX_SCHEDULER_TOKEN` exists yet. |

Risk: one name (`HABITAT_D1_DATABASE_ID`) means "production database" in the repository variable
namespace and "this service's database" in the runtime. The two meanings are only distinguishable
by context.

### Smallest safe migration plan (owner steps; not executed)

1. **Owner:** add repository variable `HABITAT_PRODUCTION_D1_DATABASE_ID` with the current
   production id (copy of `HABITAT_D1_DATABASE_ID`). Nothing breaks: no workflow reads it yet.
2. One reviewed PR: replace `vars.HABITAT_D1_DATABASE_ID` with
   `vars.HABITAT_PRODUCTION_D1_DATABASE_ID` in the 20 exclusion workflows, the gateway-read guard,
   the credential inventory and the `nexus-d1-live` inequality check.
3. Run the affected staging workflows once (manual, staging target) and confirm the guards still
   refuse production.
4. **Owner:** after a green run, retire repository variable `HABITAT_D1_DATABASE_ID`. From then on
   the name exists only as the Render per-service env value.
5. **Owner:** decide the dormant `nexus-free-d1-scheduler.yml` secret: point it at an explicit
   staging id or remove the workflow and secret.

Do not rename the Render env key: the runtime reads `HABITAT_D1_DATABASE_ID` by design.

## 3. Test evidence

Node v24.22.1. All tests are local; none connects to D1, Render, providers or production.

| Command | Result | Exit |
| --- | --- | --- |
| `node --test tests/mission-072-f1-fail-closed.test.mjs` | 20 tests, 20 pass, 0 fail, 0 skipped | 0 |
| Focused scheduler set (20-test suite + 078 bypass/gates + lock fencing + e2e + tick-runs + command routes + status wiring + intake + `nexus-tick` + `nexus-recovery`) | 174 tests, 174 pass, 0 fail, 0 skipped | 0 |
| `npm test` | 2853 tests, 2853 pass, 0 fail, 0 cancelled, 0 skipped | 0 |
| `npm run check` | pass | 0 |

Baseline before this branch: 2822 tests; the 20 new tests account for the difference.

### Diff hygiene

- Cumulative diff vs base `a46f6dc2` (F-1, F-1B, F-1C, F-1D): **22 files, +1192 / −72**.
- Changed code: `ax-scheduler-compat.mjs`, `ax-bounded-scheduler.mjs`, `ax-tick-run-repository.mjs`, `d1-strict-row-query.mjs` (new), `device-command-bridge.mjs`, `scripts/nexus-tick.mjs`, `scripts/nexus-recovery.mjs`.
- Test-only changes: the new `tests/helpers/apply-tick-ledger.mjs` and seven fixtures that now create
  the 0028 table the way the staging runner does. The old test that expected execution without a
  ledger now asserts the refusal.
- Changed tests: 3 files; docs: this file.
- Secret/identifier scan of the diff (`ghp_`, `github_pat`, `axcmd_`, `axbridge_`, `axnexus_`,
  `sk-…`, UUID pattern): no matches.
- `.scratch/mission-043/lifecycle.json` is rewritten by test runs and is excluded from the commit.

## 4. Remaining unverified for Gate 2R

1. **This fix is not deployed.** Staging still runs `a46f6dc2`, where the unfenced fallback exists.
   A deploy is required before Gate 2R and is out of scope here.
2. **No authenticated scheduler read.** `AX_SCHEDULER_TOKEN` is absent from repository secrets, so
   `GET /ax/command/scheduler/status` cannot be called with a real credential.
3. **No live fenced tick.** The runtime has not written a `habitat_ax_scheduler_locks` row
   (confirmed 0 rows). Fencing is unit-tested and code-reviewed, not live-proven.
4. **Stale expected-commit variable.** `HABITAT_EXPECTED_STAGING_COMMIT` is `1e5fb4cc…`, not
   `a46f6dc2…`.
5. **Scheduler state** remains `failed`/`duration_exceeded` from the 00:22Z run; the first new tick
   needs the audited overrun acknowledgement.
6. **Variable collision** remains until the owner runs the plan in §2.
7. **Shared adapter:** `createD1RowQuery` still flattens a malformed envelope into `[]` for unrelated
   repositories, by decision. The scheduler never uses it for the tick ledger: all three production
   sites use `createStrictD1RowQuery`, and a static test pins that wiring.

Verdict for this PR: F-1, F-1B, F-1C, F-1D and F-1E are closed in code and covered by isolated
tests. Gate 2R is still **NOT READY** until the fix is deployed and items 2–7 are resolved by the
owner.
