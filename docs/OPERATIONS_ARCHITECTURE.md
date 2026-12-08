# Habitat operations architecture (Missions 052–055)

This is the integration contract for the supervised operating layer. Every workstream implements
one of the modules below against these exact names and shapes. Nothing here redeploys, migrates or
enables execution: it is the layer that *can* be enabled by the owner later.

```
OWNER (phone cockpit /control)
  ↓  authenticated Ax token + owner device attestation for consequential actions
AX CORE (status + control routes)
  ↓
MISSION / APPROVAL / TASK CONTROL
  ↓  ax-execution-controls.mjs  (pause · resume · emergency stop · limits · risk classes · audit)
NEXUS COORDINATION            ax-coordination-contract.mjs
  ↓
BOUNDED SCHEDULER             ax-bounded-scheduler.mjs (disabled by default, one tick at a time)
  ↓
EXECUTION WORKER              nexus-runtime.mjs (claim → risk gate → adapter → checkpoint → complete)
  ↓
D1: habitat_command_tasks · habitat_ax_run_checkpoints · habitat_ax_tick_runs · control + audit rows
  ↓
RECOVERY / AUDIT / NOTIFICATIONS   ax-exceptions.mjs + ax-notifications.mjs
  ↓
OWNER COCKPIT (same status payload; no second source of truth)
```

## One source of truth per concept

| Concept | Owner module | Stored in |
|---|---|---|
| Execution state (running/paused/stopped), limits | `ax-execution-controls.mjs` | `habitat_ax_execution_control` (singleton row) |
| Owner/agent decisions and control events | `ax-execution-controls.mjs` (`audit`) | `habitat_ax_control_events` (append-only) |
| Task state | existing `d1-command-task-repository.mjs` / `universal-command-engine.mjs` | `habitat_command_tasks` |
| Tick runs | existing `ax-tick-run-repository.mjs` | `habitat_ax_tick_runs` |
| Checkpoints | existing `ax-checkpoint-d1.mjs` | `habitat_ax_run_checkpoints` |
| Approvals | existing `ax-approval-gate.mjs` | approval gateway tables |
| Scheduler health | `ax-bounded-scheduler.mjs`, projected through `system-status.mjs` | tick runs + control row |
| Exceptions | `ax-exceptions.mjs` → `ax-notifications.mjs` | notification tables |

No module may keep a second copy of task state, approval state, or scheduler health.

## Risk classes

```js
RISK_CLASSES = ["read_only", "reversible_internal", "consequential_external", "destructive_irreversible"]
```

- `read_only` — may execute without approval (today: `repo.inspect`, `task.inspect`, `runtime.health`).
- `reversible_internal` — durable internal writes with a documented undo; approval by policy, not by default.
- `consequential_external` — publishing, outreach, listings, purchases; **blocked until an owner approval is consumed**.
- `destructive_irreversible` — deletion, credential or permission changes; always approval-gated and never automated.

Unknown adapters are `consequential_external`, so a missing classification fails closed.

## Control contract (`ax-execution-controls.mjs`)

```js
const controls = createExecutionControls({ repository, auditRepository, now, nowMs });

await controls.snapshot()
// { ok, state: "running"|"paused"|"stopped", pausedAt, pausedBy, pauseReason,
//   stoppedAt, stoppedBy, stopReason, limits: {...}, version }

await controls.pause({ by, reason })        // blocks new claims; running work is untouched
await controls.resume({ by })               // only from "paused"; "stopped" needs an explicit reset
await controls.emergencyStop({ by, reason })// blocks all execution; recoverable work stays recoverable
await controls.reset({ by, reason })        // stopped -> running, audited
await controls.setLimits(patch, { by })     // validated, bounded, audited
await controls.gateClaim({ queueSize, runningCount })
// { ok, code: "paused"|"stopped"|"concurrency_limit"|"queue_saturated"|null }
await controls.gateTask({ task, approvals })
// { ok, code: "approval_required"|"risk_blocked"|null, riskClass, requiresApproval }
await controls.evaluateInvariants({ databaseIdentityOk, schemaOk, checkpointOk, workerOwnershipOk })
// { ok, failures[] } — a failed invariant triggers emergencyStop automatically and is audited
await controls.audit({ event, actor, subject, detail, outcome })
await controls.events({ limit })
```

Limits (all bounded, all safe by default):

```js
{ maxConcurrentTasks: 1, maxTaskDurationMs: 120000, maxAttempts: 3, retryBackoffMs: 30000,
  maxQueueSize: 100, maxTasksPerTick: 1, maxTickDurationMs: 60000,
  failureThreshold: 5, staleWorkerMs: 120000 }
```

Persistence uses idempotent `CREATE TABLE IF NOT EXISTS` at initialization, exactly like
`NEXUS_HEARTBEAT_TABLE_SQL`; **no migration file is applied to any database.**

A control row that cannot be read is a hard failure in the execution path (`control_unavailable`),
never an implicit "running".

## Scheduler contract (`ax-bounded-scheduler.mjs`)

```js
const scheduler = createBoundedScheduler({ controls, tickRuns, runOnce, nowMs });
await scheduler.status()
// { ok, enabled, state, intervalMs, lastRun, lastRunAgeMs, missedTicks, stale,
//   consecutiveFailures, failureThreshold, nextExpectedAt, limits }
await scheduler.configure({ enabled, intervalMs, maxTasksPerTick, maxTickDurationMs, failureThreshold }, { by })
await scheduler.tick({ executionClass, oneShot })
// { ok, ran, code: "disabled"|"paused"|"stopped"|"overlap"|"duration_exceeded"|"failure_threshold"|
//   "scheduler_authorization_required", runId, executionClass, result }
await scheduler.emergencyStop({ by, reason })
```

Authorization is explicit and credential-scoped (`POST /ax/command/scheduler/tick`):

| Credential | `executionClass` | Recurrence disabled | Recurrence enabled |
| --- | --- | --- | --- |
| Ax command / bridge token | `manual`, `oneShot: true` | one bounded tick runs | one bounded tick runs |
| `X-Scheduler-Token` | `recurring`, `oneShot: false` | refused `disabled` | normal recurring tick |
| both presented | — | refused `scheduler_auth_ambiguous` | refused |

A manual one-shot never persists `enabled`. Operational stop is `controls.state` (`paused`/`stopped`),
which is checked before the disabled gate and therefore blocks both classes. Every executed tick
records `execution_class` and `trigger` in `habitat_ax_tick_run_authorization` (migration 0033); when
that ledger is unavailable the tick is refused (`tick_run_authorization_schema_missing`) rather than
run unclassified. There is no fallback to the raw legacy scheduler for execution.

Defaults: `enabled:false`, `intervalMs:300000`, bounded minimum 60000. The scheduler never starts a
timer and never schedules itself; `tick()` is the only entry point. Overlap is prevented by a durable
conditional lock, missed ticks are computed from the interval, and `failureThreshold` consecutive
failures stop the scheduler through the control plane.

## Cockpit contract (`ax-cockpit.mjs`, routes in `ax-control-routes.mjs`)

One composed payload, no duplicated state:

```js
GET /ax/command/cockpit -> { ok, generatedAt, commit,
  core: { backend, brain, nexus, environment }, scheduler, workers, queue,
  tasks: { running, completed, failed }, recovery, approvals, events, exceptions,
  controls: { state, limits, schedulerEnabled } }
```

Controls (all authenticated; stop/cancel/approve require the existing owner-device authorization):

```
POST /ax/command/control/pause        { reason }
POST /ax/command/control/resume       { }
POST /ax/command/control/stop         { reason }      owner attestation
POST /ax/command/control/reset        { reason }      owner attestation
POST /ax/command/control/limits       { ...patch }    owner attestation
POST /ax/command/control/cancel/:id   { reason }      owner attestation
GET  /ax/command/control/events?limit=
GET  /ax/command/cockpit
```

Every mutation returns the post-write durable state; the UI must render only that, never an
optimistic success.

## Coordination contract (`ax-coordination-contract.mjs`)

```js
CONTRACT_VERSION = 1
DIRECTIONS = {
  ax_to_nexus:  { supported: true,  transport: "POST /ax/command/tasks + command handoff ledger" },
  nexus_to_ax:  { supported: true,  transport: "GET /ax/command/messages + task result read" },
  chatgpt_to_ax:{ supported: "requires_external_configuration", blocker: "ChatGPT connector credentials + tunnel" }
}
createRequest({...}) / validateRequest(envelope) / toTaskSubmission(envelope) / toReport(task)
```

An envelope that fails validation is refused; a direction marked
`requires_external_configuration` must never be reported as working.

## Workload contract (`ax-workloads.mjs`)

```js
WORKLOAD_KINDS = ["research","lead_qualification","website_analysis","draft_creation",
                  "product_analysis","listing_analysis","profit_calculation","workflow_tracking"]
defineWorkload({ kind, objective, inputs, economics, externalActions })
// economics: { expectedRevenueMinor, expectedCostMinor, currency, marginPercent, assumptions[] }
requiresApproval(workload) -> boolean   // true when externalActions is non-empty
```

`externalActions` non-empty means the workload can only run through a `consequential_external`
approval. Economics are estimates and are labelled `estimate` in every payload; nothing here spends,
publishes, contacts or purchases.

## Exceptions (`ax-exceptions.mjs`)

```js
EXCEPTION_KINDS = ["task_failed","retry_exhausted","scheduler_stale","worker_crashed",
                   "recovery_event","approval_requested","emergency_stop","queue_saturated",
                   "integration_failure"]
detectExceptions({ status, queue, controls, tickRuns, approvals }) -> [{ kind, severity, dedupeKey, title, detail, action }]
recordExceptions({ notifications, detections }) -> { created, duplicates, failed }
```

Concise, actionable, deduplicated by `dedupeKey`. In-cockpit by default; external delivery needs an
owner-approved integration and is not implemented here.

## Enforcement rules

1. A pause blocks **claims**, not writes already in flight; a task that is `working` completes or fails
   normally so no work is corrupted.
2. Emergency stop blocks claims and recovery requeue; a `working` row keeps its lease and stays
   recoverable after `reset`.
3. `maxTasksPerTick` and `maxTickDurationMs` are enforced by the caller of the tick, and the tick
   refuses to start a second unit once either is reached.
4. Retry backoff delays requeue by `retryBackoffMs`; `maxAttempts` remains the existing ceiling.
5. Every refusal returns a machine code (`paused`, `stopped`, `approval_required`, `approval_consumed`,
   `risk_blocked`, `concurrency_limit`, `queue_saturated`, `queue_state_unavailable`,
   `duration_exceeded`) and is audited when it is an owner decision.
6. The queue cap is enforced at **admission** (`gateAdmission`, called before `engine.submit`), never
   at the claim: refusing the claim that drains a full queue would deadlock it.
7. A stop that lands after a claim but before the adapter run blocks that run too: the task keeps its
   lease, recovery stays frozen, and `reset` resumes it. Pause still lets an already-claimed task
   finish.
8. Only an **unconsumed** `approved` grant authorizes consequential work. A `consumed` approval is
   refused with `approval_consumed`, so a retried or replayed task cannot perform the action twice;
   replay needs a fresh owner decision.
