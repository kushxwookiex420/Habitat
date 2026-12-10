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
| `ax-bounded-scheduler.mjs` | Guard 1: a ledger read that returns a non-object/non-null value refuses with `tick_ledger_unavailable` before lock acquisition, maintenance or mission work. Guard 2 (F-1B): a missing `tickRuns.latest` is a refusal, not `null`; a non-null summary must carry a non-empty `runId`, a `lane`, a known `outcome`, a parseable `startedAt` and (when present) `finishedAt`, or the tick refuses. Only a valid `null` means "empty ledger". |
| `ax-tick-run-repository.mjs` | F-1B: the internal `all()` now throws `TickRunConflict` on a non-array query response instead of returning `[]`; `latest()` refuses a row without a run id or usable start time. `supportsFencing()` therefore returns false for a malformed probe response, because the throw lands in its existing catch. |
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
| Legacy compatibility path cannot execute after any fencing failure | `the legacy compatibility path cannot execute after any fencing failure` (4 failure codes, legacy tick and recovery counters stay 0) |
| Valid fenced execution unchanged | `a fenced success passes through…`; all 21 existing fencing tests; full suite |
| No mission advancement or side effects after refusal | legacy tick/recovery counters 0; bounded `runOnce` counter 0 in the malformed-ledger test |

Fencing, authentication, lock ownership, lease expiry and ledger-close checks were not weakened;
no code in those paths was edited beyond the ledger-contract guards.

### F-1B: ledger contract hardening

| Hole | Fix |
| --- | --- |
| `typeof tickRuns.latest !== "function"` silently became `null` (empty ledger) | Refuse `tick_ledger_unavailable` before probe completion, lock acquisition or work |
| `all()` in `createQueryTickRuns` turned any non-array answer into `[]` | Throw `TickRunConflict`; `supportsFencing()` then returns false through its catch |
| `latest()` mapped a partial row into a summary | Reject a row without `run_id` or a parseable `started_at` |
| A non-null but partial summary was treated as a normal previous run | Require `runId`, `lane`, known `outcome`, parseable `startedAt`, and valid `finishedAt` when present |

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
| `node --test tests/mission-072-f1-fail-closed.test.mjs` | 13 tests, 13 pass, 0 fail, 0 skipped | 0 |
| `node --test tests/mission-072-f1-fail-closed.test.mjs tests/mission-078-scheduler-bypass.test.mjs tests/mission-078-scheduler-gates.test.mjs tests/scheduler-lock-fencing.test.mjs tests/ax-nexus-e2e.test.mjs tests/ax-tick-runs.test.mjs tests/command-routes.test.mjs tests/scheduler-status-wiring.test.mjs` | 109 tests, 109 pass, 0 fail, 0 skipped | 0 |
| `npm test` | 2835 tests, 2835 pass, 0 fail, 0 cancelled, 0 skipped | 0 |
| `npm run check` | pass | 0 |

Baseline before this branch: 2822 tests; the 13 new tests account for the difference.

### Diff hygiene

- Changed code: `ax-scheduler-compat.mjs`, `ax-bounded-scheduler.mjs`, `ax-tick-run-repository.mjs`.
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
7. **Residual adapter note (F-1B scope):** `createD1RowQuery` (`nexus-runtime.mjs:241-245`) still flattens a
   malformed D1 envelope into `[]` for shared non-scheduler callers. The scheduler path is guarded by
   `all()` and the summary validation above, but the shared adapter itself was not changed in this PR.

Verdict for this PR: F-1 and F-1B are closed in code and covered by isolated tests. Gate 2R is
still **NOT READY** until the fix is deployed and items 2–7 are resolved by the owner.
