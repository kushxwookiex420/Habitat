# Mission 075-R — Autonomy finish line

**Base:** `staging/integration` at `79ee956bfe1030bb2671af431ac8a29306cef2a8` (PR #237 merged here).
**Claim:** Habitat is a supervised operator, not an autonomous one. This page says exactly which parts
are proven, which are simulated, and what still requires the owner.

Status words used below:

| Word | Meaning |
|---|---|
| TESTED | Production code, exercised by tests that pass in this repository. |
| SIMULATED | Proved with a fake or a simulated process, not against the live service. |
| LIVE | Read back from staging, read-only, at the SHA named beside it. |
| OWNER | Cannot proceed without an explicit owner action. |
| NOT PROVEN | No evidence. Treat as absent. |

## The loop

`GOAL → ADMISSION → PLAN → ASSIGN → EXECUTE → VERIFY → CHECKPOINT → RECOVER → SELECT NEXT WORK`

| Stage | Real implementation | Durable state | Failure handling | Evidence | Status / gap |
|---|---|---|---|---|---|
| GOAL | Owner submits an objective (`POST /ax/command/runs`, mission intake) | `habitat_ax_missions.record_json` | Refused when the control plane is not affirmatively running | `tests/ax-native-orchestrator.test.mjs` (paused, stopped, unknown, unreadable, running) | TESTED. No autonomous goal selection exists: every goal comes from the owner. |
| ADMISSION | `executionRefusal` at the route boundary; `gateClaim`, `gateTask`, `gateAdmission` in the runtime, control plane, command routes and acceptance mode | `habitat_ax_execution_control` (singleton `global`) | Missing, unreadable, malformed, paused, stopped → refuse; refusal is read-only | `tests/ax-execution-controls.test.mjs`, `tests/ax-execution-controls-enforcement.test.mjs`, `tests/ax-native-orchestrator.test.mjs` | TESTED at the entry points listed in the audit below. Direct calls into `ax-orchestrator`, `ax-work-cycle`, `ax-objective-dispatch`, `ax-recovery` and `mission-pipeline` have no gate of their own: they trust their caller. NOT PROVEN as independent entry points. |
| PLAN | Orchestrator plan → mission plan | Mission record | Plan failure fails the mission; no task is assigned | `tests/ax-orchestrator-lifecycle.test.mjs` | TESTED (provider mocked; no provider call made). Plans are not verified against a budget. `maxTasksPerRun` caps a run. |
| ASSIGN | `ax-durable-workforce` + workforce v1 leases (`habitat_ax_worker_assignments`, `habitat_ax_workforce_leases`) | Assignment and lease rows | No eligible agent, capacity, lease held, persist failure → release and block with a code | `tests/mission-064-assignment-recovery.test.mjs` (17 cases) | TESTED. |
| EXECUTE | Executor per adapter; at-most-once ledger (`habitat_ax_workforce_executions`) | Execution row `inflight` → `succeeded`/`failed`/`uncertain` | Uncertain throw is never retried; lease loss fails the task | `tests/mission-070-durable-execution-continuity.test.mjs`, `tests/mission-075r-hard-restart.test.mjs` | TESTED with no provider call. Provider adapters themselves are not exercised. |
| VERIFY | Independent verifier agent (`selectVerifier`, excludes the executing agent) | Verification evidence on the task and result row | No independent verifier → task fails `no_independent_verifier` | `tests/mission-064-assignment-recovery.test.mjs` | TESTED. Verification recomputes evidence in-process; it does not re-read an external system. |
| CHECKPOINT | `ax-checkpoint-store` SQLite ledger | Checkpoint rows, thread owner | A stale owner cannot advance a thread; a duplicate save is idempotent | `tests/ax-checkpoint-restart.test.mjs` (real separate processes) | TESTED across processes. |
| RECOVER | `reconcile()` in `ax-mission-engine`; lease expiry, abandoned leases; recovery queue | Lease, execution ledger, mission record, audit events | Dead-owner execution settles as `outcome_uncertain`, never re-executed | `tests/mission-075r-hard-restart.test.mjs`, `tests/mission-064-assignment-recovery.test.mjs` | TESTED in simulation: a real subprocess is killed inside the executor and a second process recovers from the file database. Live hard restart: OWNER, not proven. |
| SELECT NEXT WORK | One scheduler tick per run; owner ticks only | `habitat_ax_tick_runs`, `habitat_ax_scheduler_state` (`global`) | Recurring scheduling is off; a stale or failed tick is surfaced as stalled/failed by the operational reader | `tests/mission-075-reader-schema.test.mjs`, `tests/ax-tick-runs.test.mjs` | SIMULATED. No automatic continuation: the next tick is owner-started. A recurring schedule has not been enabled. |

## Entry-point audit

Every path that can start execution:

| Path | Gate | Refusals proven | Notes |
|---|---|---|---|
| Scheduler admission and tick | `tick()` strict state; `gateTask` in acceptance mode | paused, stopped, unreadable, unknown, uninitialized | Tick does not run while the control plane is not running. |
| Nexus task claims | `nexus-runtime.mjs` `gateClaim` | same five | Claim refusal writes no assignment. |
| Control plane task start | `nexus-control-plane.mjs` `gateTask` | same five | |
| Command routes (`/ax/command/runs`, mission runs, admission) | `executionRefusal`, `gateAdmission` | same five; refusal is a 409 before any orchestrator call | Route test asserts no agent run is launched. |
| Native orchestrator | No gate inside; called only from the gated route | The route's refusal stops it | Treated as an internal stage, not an entry point. |
| Work cycle, objective dispatch, mission pipeline, recovery | No gate inside | None | Each is reached from a gated caller in staging code. A new caller would bypass the gate. NOT PROVEN that no such caller exists outside this repository. |
| Direct provider invocation | `grep` shows provider calls only through adapter executors and the scheduler's `nexus_tick` lane | Refused when the control plane is not running | No scheduled or background caller found in the repository. |

Read-only paths never create control state: `snapshot()` issues a `SELECT` only, and `initialize()`
creates tables but not a control row. A missing row is `control_uninitialized`, never a default permit.

## Hard restart: what is proved

`tests/mission-075r-hard-restart.test.mjs` runs two real child processes on one file database:

1. Process A starts the mission, records the durable attempt, then exits inside the executor. Nothing is
   released or finalized.
2. Process B, a new process, sees only the file. While the dead process's lease is unexpired it refuses
   `execution_in_flight` and makes no call.
3. After the lease expires, process B settles the attempt as `outcome_uncertain`, marks the task failed,
   leaves the dependent task pending, and records `task.outcome_uncertain`. The executor call count stays
   at one across all three processes.
4. A further process reads the same result and changes nothing.
5. A paused or uninitialized control plane refuses the recovery path and creates no control row.

This is a process-level proof on SQLite. It is not a proof against the live Render service, and it is not
a proof about Cloudflare D1 latencies, connection death mid-write, or a crash between the provider call
and the ledger write. Those remain NOT PROVEN.

## What is still missing before "autonomous"

1. Owner-initiated goal selection. The loop starts only when an owner submits work.
2. A recurring, bounded schedule. Recurring scheduling remains disabled by owner decision.
3. A live hard-restart window (OWNER): restart the staging service during a task, then read back the
   settlement from `/system/status` and the recovery queue.
4. Independent verification against an external system. Current verification recomputes in-process
   evidence.
5. A control gate inside the four internal dispatch modules, or a documented rule that they are internal.
6. Real provider adapters with their own deduplication keys, exercised at staging.

## Owner decisions required

- Merge of the hard-restart settlement change and the operational reader.
- A restart window, with `services.read_write` on the Render key or a manual dashboard restart.
- Whether recurring scheduling is turned on, and at what interval.
- Any deployment of `staging/integration` to the staging service.

## Mission 078 — scheduler bypass closure (staging `88927205` + this branch)

Three execution paths reached work without the control plane. Each is closed at the authoritative
boundary, using `executionRefusal` and the existing control store. No second policy system was added.

| Defect | Before | After | Test |
|---|---|---|---|
| Manual tick without a control check | `POST /ax/command/scheduler/tick` ran the full supervision pass on authentication alone | The route refuses with 409 (`paused`, `stopped`, `control_uninitialized`, `control_unavailable`) before `scheduler.tick` is called | `tests/mission-078-scheduler-bypass.test.mjs` |
| Silent recurring activation | `createSchedulerCompat` defaulted to `autoEnable: true`, and a tick whose bounded scheduler answered `disabled` called `configure({enabled:true})` | `autoEnable` defaults to `false`; enabling also needs an explicit `authorizeEnable()` authorization; `bounded.configure` refuses to write `enabled: true` unless the plane is running; the only owner path is `bridge.enableSchedule()` | same file |
| Legacy scheduler without a gate | `ax-scheduler.mjs` ran recovery, reconciliation, approval expiry, missions and the autonomy callback with no control reference | `tick()` refuses first; no lease, no scan, no callback, no provider | same file |

The scheduler policy row is durable and stays `enabled = 0` unless an owner turns it on. A manual tick
cannot change it, and enabling while paused writes nothing.

Still NOT PROVEN: a live hard restart of the Render service, a live recurring schedule, and real provider
adapters at staging. These tests run on SQLite with the real control DDL and the real scheduler policy DDL.
