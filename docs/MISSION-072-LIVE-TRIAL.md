# Mission 072 — Controlled live autonomy trial: state, audit and trial plan

Status: **prepared, not executed.** No merge, deployment, D1 write, scheduler tick, supervisor cycle,
provider activation or mission submission was performed in this mission. Every live check below was a
read-only GET or a read-only `SELECT`.

Observation window: 2026-12-09T23:53Z – 2026-12-10T00:10Z.

---

## 1. Identity

| Item | Value | Evidence |
| --- | --- | --- |
| Repository | `kushxwookiex420/Habitat` | `git remote -v` |
| `staging/integration` head | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` | `GET /repos/.../branches/staging/integration` |
| Deployed staging commit | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` | `/health.commit`, `/system/status.commit`, `/system/autonomy.components.api.evidence.commit` |
| Runtime identity | environment `staging`, `marked=true`, `databaseGuardActive=true`, `productionDatabaseRefused=false` | `/system/status.components.environment` |
| Staging service | `https://habitat-staging-e3ie.onrender.com` | live responses |
| Staging D1 | `ax-nexus-habitat-nonprod` / `0fdf1ac9-65a3-4e83-8042-f3fa52282068` | D1 list API |
| Production D1 | `3a906029-bc64-4e2a-b648-163e34a2d502` | repo variable `HABITAT_D1_DATABASE_ID`; not contacted |
| Production deployment | untouched | no request sent to any production host |
| CI at deployed head | `Habitat Build Test` run 48430497846 — success | `gh run list` |

Deployment is **aligned**: the process reports the same commit as the branch head. There is no
deployment backlog to recommend.

## 2. Repository reconciliation

The previous report said PRs #272–#274 were awaiting owner merge approval. That is no longer the
live state.

| PR | Head | Merge commit | State |
| --- | --- | --- | --- |
| #267 | `mission/020-read-verify` | `a0685ff8` | merged |
| #268 | `mission/020-recovery-only` | `8f696c5a` | merged |
| #269 | `mission/021-finish-line` | `cb944574` | merged |
| #270 | `mission/022-finish-line` | `eb720047` | merged |
| #272 | `mission/023-fail-closed` | `800dee76` | merged |
| #273 | `security/mission-023-completion-provenance` | `3bd775c6` | merged |
| #274 | `mission/024-reconcile` | `1c5fcf20` | merged |
| #275 | `mission/024-reconcile` | `1e5fb4cc` | merged (staging integration) |
| #271 | `security/mission-023-artifact-provenance` | — | **open, superseded by #273** |

`staging/integration` advanced from `8f696c5a` to `1e5fb4cc`. #275 merged the reconciled Mission
023–024 work into it, and CI is green at that head.

## 3. Deployed staging, read-only

| Surface | Result |
| --- | --- |
| `/health` | HTTP 200. `nexus.worker=true`, heartbeat ok at 23:55:52Z, `providerGateway.executionEnabled=false`, providers `0`, reasons `["provider_adapters_missing"]`, verifier `durable-artifacts` ready, artifact schema `0032_ax_artifacts` verified, version `0.5.0`, commit `1e5fb4cc`. |
| `/system/status` | HTTP 200, `ok=true`, `secretsExposed=false`. API, authentication, storage, workers, missions, gateway healthy. Executor gate on: "queued command objectives can claim and run". |
| `/system/autonomy` | `overall=STALE`, `operational=false`, `verified=false`. |
| Scheduler | `state=stale`, `enabled=true`, `missedTicks=272`, last run `2026-12-09T01:12:53.264Z`. |
| Recovery | `state=stale`, last successful run `2026-12-09T01:12:53.264Z`, mounted count `0`. |
| Worker | `nexus_worker=HEALTHY`, `started=true`, `canExecute=true`, `heartbeatVerified=true`. |
| Task queue | `HEALTHY`, total `1`, stale `false`. |
| Mission runtime | `HEALTHY`, `9` missions: `4 completed`, `3 failed`, `1 blocked`, `1 approval_required`. |
| Workforce | `HEALTHY`, `initialized=true`, `verified=true`. |
| Artifacts | store `HEALTHY` (`schemaVerified=true`), verifier `HEALTHY` (`verifier:durable-artifacts`), object counts `0`. |
| Device bridge | `DEGRADED`, `paired_offline`, last seen `2026-12-08T09:14:48.626Z`. |
| Cockpit | `UNKNOWN` (not observed in this surface). |
| Supervisor | **no component on `/system/status` or `/system/autonomy`.** |

Cold start can exceed 120 s on the free instance. The first two probes timed out; the instance
answered after the third.

## 4. Durable state (read-only D1 `SELECT`)

| Table | Rows |
| --- | --- |
| `habitat_command_tasks` | 5 |
| `habitat_ax_run_checkpoints` | 2 |
| `habitat_ax_tick_runs` | 17 |
| `habitat_ax_missions` | 9 |
| `habitat_ax_notifications` | 3 |
| `habitat_ax_supervisor_cycles` | 3 |
| `habitat_ax_worker_assignments` | 14 |
| `habitat_ax_workforce_leases` | 13 |
| `habitat_ax_recovery_decisions` | 9 |
| `habitat_ax_operational_events` | 21 |
| `habitat_ax_artifact_objects` | 0 |
| schema tables | 89 |

Latest tick runs:

| Started | Finished | Outcome | Code |
| --- | --- | --- | --- |
| 01:12:20Z | 01:12:53Z | `ok` | — |
| 01:07:55Z | 01:08:43Z | `ok` | — |
| 01:04:41Z | 01:05:42Z | `interrupted` | `duration_exceeded` |
| 00:53:25Z | 00:54:26Z | `interrupted` | `duration_exceeded` |

Completed missions:

| Mission | Tasks | Worker / verifier | Completed (UTC) |
| --- | --- | --- | --- |
| `msn_206e29fbdfaa547b66afdfd4` | 1 | `worker-engineering` / `worker-verifier` | 2026-12-08T23:48:17Z |
| `msn_29613eb338cb95f2f7300d34` | 2 | `worker-engineering` / `worker-verifier` | 2026-12-09T00:06:55Z |
| `msn_686a5e649ce473afb61c83ce` | 2 | `worker-engineering` / `worker-verifier` | 2026-12-09T00:54:45Z |
| `msn_41ffe47af2d5ee78c0facd1c` | 3 | `worker-engineering` / `worker-verifier` | 2026-12-09T01:08:42Z |

Execution control row: `state=running`, `maxTasksPerTick=1`, `maxTickDurationMs=60000`,
`maxAttempts=3`. Scheduler policy row: `id=global`, `enabled=1`, `interval_ms=300000`,
`consecutive_failures=0`, `lock_owner=null`.

## 5. Phase 2 — the ten fail-closed invariants

| # | Invariant | Code path | Verdict | Evidence |
| --- | --- | --- | --- | --- |
| 1 | Tick-read failure never reports success | `ax-bounded-scheduler.mjs` `status()`/`tick()` | **Holds** | A ledger read error returns `ok:false`, `code:"tick_ledger_unavailable"`, never `ran:true`. `tests/ax-bounded-scheduler.test.mjs` "ledger down"; `/system/status` reports `recovery.state=stale`, not healthy. |
| 2 | Decision-read failure never becomes empty or successful evidence | `ax-supervisor-service.mjs` `describe()`, `command-routes.mjs` GET `/ax/command/supervisor` | **Defect found and fixed** | The three history reads were `.catch(() => [])` and the route always answered 200. Now each read is explicit; a failure returns `ok:false`, `code:"supervisor_history_unavailable"`, `decisions:null` and HTTP 503. Tests added in two files. |
| 3 | Inventory completeness is authoritative | `ax-supervisor-operational-reader.mjs` worker/scheduler/approval reads; `ax-subsystem-health.mjs` `evaluateSchema` | **Holds** | Truncated worker inventory returns `unavailable` with `inventoryComplete=false`. Schema `checked!==true` or non-array `missing` returns `UNKNOWN`; missing tables are `UNAVAILABLE`, never `DEGRADED`. |
| 4 | Execution authorization stays fail-closed | `ax-execution-controls.mjs` `executionRefusal` at scheduler tick, mission engine, supervisor, run route | **Holds** | Only an affirmatively readable `running` snapshot permits work; unknown state refuses. Tests `mission-078-entrypoint-controls`, `mission-079-engine-controls`, `mission-078-scheduler-gates`. Live control row is `running`, provider execution separately disabled by owner. |
| 5 | Uncertain execution is never silently retried | `ax-notifications.mjs` claim/deliver, `universal-command-engine.mjs`, provider gateway `maxRetries=0` | **Holds in code and tests** | Ambiguous delivery is quarantined as `uncertain`, not retried; a lost lease is recorded for reconciliation. Live uncertain path not exercised. |
| 6 | Lease ownership correct across restarts | `ax-mission-engine.mjs` lease keepers + fencing, `ax-durable-workforce.mjs` | **Holds in tests** | Tests `mission-070-durable-execution-continuity`, `mission-064-assignment-recovery`, `mission-073-restart-window`. No live restart performed in this mission. |
| 7 | Recovery does not duplicate completed work | idempotency keys in `universal-command-engine.mjs`, mission store replay checks | **Holds in code and tests**; live partially observed | `tests/mission-079-settlement-recovery`. Live: the 3-task recovery mission reached `completed` after two `duration_exceeded` ticks; D1 holds one row per mission id, no duplicate task ids. |
| 8 | Supervisor failures are observable | `/system/status`, `/system/autonomy` | **Gap (open)** | No supervisor component exists on either surface. Last supervisor cycle is `2026-12-06T21:33:25Z` (`overall=DEGRADED`) and nothing reports that it is 3 days old. |
| 9 | Notification failures stay recoverable | `ax-notifications.mjs` | **Holds in code**; delivery unproven | Bounded attempts, exponential backoff, `pending`→`failed`, stale-claim recovery, ambiguous responses quarantined. No external transport is configured, so no external delivery can be proven. |
| 10 | Scheduler failure does not silently disable supervision | `ax-bounded-scheduler.mjs`, `ax-autonomy-status.mjs` | **Holds as reporting**; supervision is in fact not running | The stale scheduler is reported (`STALE`, `missedTicks=272`) and autonomy is `operational=false`. But supervision runs only from the same manual trigger, so while the scheduler is stale no supervision pass happens. This is reported, not silent. |

## 6. Defects fixed in this mission

1. **Supervisor history read was swallowed** (`ax-supervisor-service.mjs`). A failed
   `latestCycles`, `listEvents` or `listDecisions` call became `[]` while the response still said
   `ok:true`, so an unreadable decision ledger looked like "no owner action needed". The three reads
   are now explicit; any failure returns `ok:false`, `unavailable:[…]`, unread lists as `null`, and
   `recoveryRequired:null`.
2. **Route status did not match the verdict** (`command-routes.mjs`). GET `/ax/command/supervisor`
   answered 200 even for a failed read. It now answers 503 when `describe()` reports `ok:false`.

Tests: `tests/ax-supervisor-service.test.mjs` "a decision read failure is not empty evidence and not
a success"; `tests/supervisor-wiring.test.mjs` "an unreadable decision ledger is a 503, never an
empty success". Both run in the existing suite and pass.

## 7. Open blockers and gaps

| Severity | Item | Smallest action to unblock |
| --- | --- | --- |
| P1 | Repository variable `HABITAT_EXPECTED_STAGING_COMMIT` is `892d109f240b0e1fa944af2c05967351667d1267`, but the deployed commit is `1e5fb4ccd719146ddeb741f9edae71b18ea85e68`. The owner-gated trial workflow refuses before any tick. | Owner sets the variable to the deployed SHA after reviewing this head. Nothing else needs to change. |
| P1 | Supervisor has no freshness surface and last ran on 2026-12-06. Phase 3 "supervisor health" cannot be verified from a public surface. | Read-only supervisor component on `/system/status` built from `habitat_ax_supervisor_cycles` (separate small change), then one approved supervisor cycle. |
| P1 | Scheduler has no trigger. Policy row says `enabled=1` but the design installs no timer; 272 ticks were missed since 01:12Z. Continuous supervised operation is not running. | One manual dispatch of `staging-scheduler-tick.yml` (Gate 2). Recurring activation is a separate owner decision (Gate 6). |
| P2 | Two scheduler policy records disagree: `habitat_ax_execution_control.scheduler_json.enabled=false` vs `habitat_ax_scheduler_state.enabled=1`. The bounded scheduler reads the state table; the legacy row is stale. | Documentation note, or one cleanup migration. No behavior change observed. |
| P2 | No external notification transport. Delivery cannot be proven, only recording and bounded retry. | Owner decision; not needed for the trial. |
| P2 | Device bridge `paired_offline` since 2026-12-08T09:14Z; cockpit `UNKNOWN`. Neither blocks a server-side mission. | Re-pair the owner device when convenient. |
| P3 | PR #271 is open and superseded by merged #273. | Owner closes #271. |

No P0 defect was found. Nothing in this mission required a production change.

## 8. Trial T1 — one bounded read-only mission

The runner already exists and is reviewed: `scripts/staging-first-mission.mjs`, driven by
`.github/workflows/staging-scheduler-tick.yml` (manual dispatch only, `if: github.actor == github.repository_owner`).

| Item | Value |
| --- | --- |
| Mission identifier | returned by the service as `msn_…`; submission key `staging-first-mission-067-<run_id>` unless a fixed key is passed |
| Objective | analyse the repository tests tree and report deterministic evidence |
| Task | `t1`, requires `engineering`; worker `worker-engineering` (`eng.repo`) |
| Independent verifier | `worker-verifier` (`verifier.recompute`), a different agent id |
| Expected outcome | mission `completed`; `classifyMission` returns `VERIFIED_INDEPENDENT_RESULT`; second read matches; task has `verifier:recomputed=true` and `verifier:evidence_match=true` |
| Limits | one tick, `maxTasksPerTick=1`, `maxTickDurationMs=60000`, `maxAttempts=3`, `maxRetries=0` |
| Side effects | none external: fixed read of files in the checkout; no network, shell, write, publish or spend |
| Durable checkpoints | `habitat_ax_run_checkpoints`, mission events, assignment and result rows, tick-run row |
| Recovery procedure | if a tick overruns, the scheduler refuses later ticks with `duration_exceeded`; the owner re-dispatches with `acknowledge_overrun=true` and resumes the same mission id with `mission_id=` |
| Audit trail | mission event stream (ordered `mission.planned`, `mission.run`, `task.assigned`, `task.verified`, `mission.completed`), `habitat_ax_worker_audit`, `habitat_ax_gateway_audit`, tick-run row, workflow artifact `first-staging-mission` |
| Stop conditions | any non-2xx on the identity preflight; `ok:false` from the tick; a task error; a readback mismatch; a second `mission.completed`; any production host in the response chain |

Write footprint: 1 mission row, 1 command task with its states, checkpoints, 1 tick-run row,
assignment/result rows, events. No schema change, no migration.

## 9. Trial T2 — interruption and recovery

Same runner with `first_mission=submit-recovery`.

| Item | Value |
| --- | --- |
| Shape | 3 chained read-only tasks (`t1` → `t2` → `t3`), one more than one tick runs |
| Expected after tick 1 | mission durable and **incomplete**; `t1` completed and verified; `t2`/`t3` still queued |
| Expected after tick 2 | `t2` then `t3` complete and verified; mission `completed`; one `mission.completed` event |
| Duplicate check | exactly one assignment event per task id; the same mission id keeps one row; no second `task.assigned` after verification |
| Checkpoint check | task evidence digest present and unchanged between the checkpoint read and the final read |
| Failure handling | if the mission is still incomplete after tick 2, stop, keep both JSON reports, and do not promote it to verified |
| Not covered | lease expiry by killing a worker, and notification retry. Both need a separate approved fault-injection run; neither is attempted against an existing user mission |

## 10. Approvals required

Each gate is separate. Approval for one gate is not approval for the next.

| Gate | Action | Exact phrase | Persistent writes |
| --- | --- | --- | --- |
| 1 | Set repo variable `HABITAT_EXPECTED_STAGING_COMMIT` to `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` | `approve-mission-072-gate-1` | none (repo config) |
| 2 | Dispatch the trial workflow once: `confirm=tick`, `first_mission=submit-first` | `approve-mission-072-gate-2` | 1 mission, 1 tick run, task/assignment/result rows, checkpoints, events |
| 3 | One supervisor cycle, then read `GET /ax/command/supervisor` and notifications | `approve-mission-072-gate-3` | 1 cycle, supervision events, decisions |
| 4 | Dispatch the recovery trial once: `confirm=tick`, `first_mission=submit-recovery` | `approve-mission-072-gate-4` | 1 mission, 2 tick runs, task rows |
| 5 | Acknowledge owner notifications (writes `acknowledged_at`) | `approve-mission-072-gate-5` | 1 acknowledgement |
| 6 | Enable a recurring staging scheduler trigger | `approve-mission-072-gate-6` | recurring execution |

Gates 2, 3 and 4 each need the previous gate's evidence reviewed first. The provider gateway stays
disabled; it is not required for any trial above.

## 11. Autonomy scorecard

### A. Repository and deployment identity
`staging/integration` = deployed = `1e5fb4cc`; CI green; production untouched.

### B. Confirmed merged capabilities
Provider completion provenance bound to task and execution id; durable artifact verification;
fail-closed controls on every entry point; bounded tick ledger with overlap lock and overrun refusal;
bounded scheduler with explicit manual trigger; supervisor with observe-only default and three
independent refusals; recovery safety and worker fencing; Mission 024 acceptance plan.

### C. Confirmed staging runtime capabilities
API, D1, artifact store, artifact verifier, nexus worker, task queue, mission runtime and workforce
report healthy at `1e5fb4cc`. Environment guard active and production refused. Executor gate on;
provider execution off. Scheduler and recovery stale.

### D. Full mission execution evidence
One captured live run: `msn_206e29fbdfaa547b66afdfd4` at deployed commit `f00550ad`, state
`VERIFIED_INDEPENDENT_RESULT`, task `t1` completed by `worker-engineering`, verified by
`worker-verifier` with recomputed evidence, second read matched. Three later missions completed
durably (`msn_29613…`, `msn_686a…`, `msn_41ffe…`). **None of these ran on the current head
`1e5fb4cc`.**

### E. Recovery acceptance evidence
`msn_41ffe47af2d5ee78c0facd1c` (3 chained tasks) reached `completed` after two ticks were interrupted
with `duration_exceeded` and later ticks succeeded. That is recovery across ticks. Lease expiry,
worker kill and notification retry are **not** proven.

### F. Authentication and authorization
`/system/status` reports authentication configured, per-device tokens, owner device count 1, durable
pairing. Supervisor level changes require the device-capable credential; a command token is refused
with 403. Trial routes require the Ax command token. No credential was read, printed or committed.

### G. Scheduler and supervisor
Scheduler: enabled in policy, no timer, manual trigger only, `STALE` with 272 missed ticks.
Supervisor: unmounted from status surfaces, last cycle 2026-12-06, autonomy row absent (defaults to
`OBSERVE`).

### H. Notification delivery
Recording and bounded retry implemented; 3 rows exist in staging D1; no external transport, so
delivery is unproven.

### I. Remaining defects
No P0. Three P1 (expected-commit variable, supervisor observability, scheduler trigger), three P2,
one P3. Listed in section 7.

### J. Required owner approvals
Gates 1–6 in section 10.

### K. Autonomy percentage, with method

Method: the definition-of-success pipeline has 10 stages — ADMIT, PLAN, ASSIGN, EXECUTE, CHECKPOINT,
VERIFY, COMPLETE, SUPERVISE, REPORT, RECOVER — each worth 10 points. A stage scores 10 only when a
real staging run at the stated commit produced the evidence, 5 when it is implemented and covered by
tests but not run live, and 0 otherwise. Scores are not averaged across commits.

| Stage | Any deployed staging commit | Current head `1e5fb4cc` |
| --- | --- | --- |
| ADMIT | 10 | 5 |
| PLAN | 10 | 5 |
| ASSIGN | 10 | 5 |
| EXECUTE | 10 | 5 |
| CHECKPOINT | 10 | 5 |
| VERIFY | 10 | 5 |
| COMPLETE | 10 | 5 |
| SUPERVISE | 0 | 5 (implemented and tested; not run since 2026-12-06) |
| REPORT | 10 | 5 (harness and readback exist; no run at this head) |
| RECOVER | 5 (ticks resumed; no lease-expiry proof) | 5 |
| **Total** | **85%** | **50%** |

The 85% describes proven live behavior on earlier deployed commits. The 50% describes the current
head: everything is implemented and tested, nothing in the live pipeline has been re-proven there.
Neither number is a readiness verdict, and neither should be quoted without the method above.

### L. Ready for supervised continuous staging operation?
**No.** The pipeline works and has run live, but continuous operation needs a trigger (Gate 6), a
supervisor freshness surface, and one green trial at the current head (Gates 1–2). Until then
`/system/autonomy` correctly reports `operational=false`.

### M. Exact next steps to production readiness
1. Gate 1: align `HABITAT_EXPECTED_STAGING_COMMIT` with the deployed head.
2. Gate 2: one trial mission at `1e5fb4cc`; review the JSON report and readback.
3. Gate 3: one supervisor cycle; then add the read-only supervisor freshness component.
4. Gate 4: the recovery trial; review the incomplete-then-complete transition.
5. Add lease-expiry and notification-retry fault injection in an isolated trial (needs its own
   mission; not started here).
6. Gate 6: move from one-shot triggers to a recurring trigger with an owner kill switch.
7. Only then propose a production plan. No production change belongs in this mission.

## 12. Evidence classes

| Class | What it means here |
| --- | --- |
| Implemented | Code exists on `1e5fb4cc`. |
| Unit tested | A `node --test` file asserts it. |
| Integration tested | Multiple real modules wired together in a test or an acceptance script. |
| Staging runtime verified | A read-only live request or `SELECT` observed it on the deployed staging service. |
| Live mission verified | A real mission produced the evidence at a named commit, with independent verification and a matching second read. |
| Independently verified | A second agent or a second read re-derived the result, not the same code path. |

The only live-mission-verified entries in this report are `msn_206e29fbdfaa547b66afdfd4` (commit
`f00550ad`) and the durable completed rows at commits before `1e5fb4cc`. Nothing in this report is
live-mission-verified at the current head.
