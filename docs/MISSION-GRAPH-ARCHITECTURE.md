# Mission graph and scheduler architecture

This document describes the implemented mission loop after Missions 050 and phase 5. It is written
from the code and the acceptance evidence, not from intended behaviour.

## Authority boundaries

| Concept | Authority | Module | What it may write |
| --- | --- | --- | --- |
| Mission identity, status, version/CAS | `habitat_ax_missions` | `d1-mission-repository.mjs` | `record_json`, `status`, `version` through `save(record, expectedVersion)` only |
| Mission task graph | `habitat_ax_mission_graphs`, `habitat_ax_mission_graph_tasks` (migration 0030) | `ax-mission-graph-repository.mjs` | graph rows, by state compare-and-set |
| Command task identity, claim, lease, fence, completion | `habitat_command_tasks` | `universal-command-engine.mjs` + `nexus-runtime.mjs` worker | task records; the graph never claims or completes |
| Verification | separate verifier | `ax-task-verifier.mjs` | a verdict only; it never writes task state |
| Scheduling policy, lock, tick ledger | scheduler state, tick-run ledger | `ax-bounded-scheduler.mjs`, `ax-tick-run-repository.mjs` | when a tick may run |
| External agent execution | provider (OpenCode / OpenHands / Goose / local) | `ax-agent-provider.mjs` + adapters | its own execution state; never Habitat verification |

A mission graph is admitted only for an existing mission row, and only when the supplied objective
matches the objective stored in that mission's record. A mission record that already carries the
mission engine's own task list is refused with `mission_owned_by_engine`: one mission must never have
two task authorities.

## One scheduler, one loop

`ax-bounded-scheduler.mjs` remains the only scheduler. Phase 5 adds one optional collaborator:

```js
createBoundedScheduler({ controls, tickRuns, store, runOnce, missions })
```

`missions` is `createMissionAdvancer({ runtime, missions, graph })` from `ax-scheduler-missions.mjs`.
It is not a second scheduler and owns no state. Inside a single `tick()`:

1. control plane state is read (`stopped` and `paused` refuse before anything runs);
2. the scheduler policy row decides `disabled`;
3. a previous overlong run refuses the tick (`duration_exceeded`);
4. the durable overlap lock is acquired;
5. stale tick runs are reaped;
6. `runOnce` runs inside the tick deadline;
7. if `runOnce` succeeded, the mission advancer runs inside the same deadline and abort signal;
8. the tick is closed in the ledger, the lock released, and the failure streak updated.

A failed `runOnce` does **not** advance missions. A mission pass that cannot read its queue fails the
tick with `mission_queue_unavailable` instead of reporting a quiet success.

## Progression rules

For each non-terminal mission (`planned`, `running`), the runtime (`ax-mission-graph-runtime.mjs`):

- reconciles every graph task with its command task (`queued`, `working`, `needs_approval`, `done`,
  `failed`, `cancelled`), writing graph transitions with `UPDATE … WHERE state = ?`;
- submits a command task only when every dependency is `verified`, using the deterministic key
  `mission-task:<missionId>:<taskKey>` (`taskIdForKey` derives the command id from it);
- blocks a task whose dependency failed, was cancelled or blocked;
- on a `done` command task, recomputes `evidenceDigest` for that task and attempt and asks the separate
  verifier to re-derive the artifact; only a true verdict with the independent verifier identity makes
  the graph task `verified`;
- derives the mission status and writes it only when it changed, through the aggregate's CAS.

Status mapping reuses the aggregate vocabulary: `completed`, `running`, `planned`, `blocked`,
`approval_required`, `verification_failed`, `failed`. Cancellation has no aggregate status, so a
cancelled mission is `failed` with a `mission.graph.cancelled` event naming actor and reason.

## Cancellation

`runtime.cancel(missionId, { by, reason })`:

- refuses with `cancel_refused` when a command task is `working` under a live worker fence
  (`command_claim_required`), because only the worker/lease path may stop possibly side-effecting work;
- cancels queued/working-unfenced/awaiting-approval command tasks through the engine, transitions the
  remaining open graph tasks to `cancelled`, and marks the mission terminal;
- is idempotent: a second call reports `replay` and changes nothing;
- skips a completed or rejected mission (`mission_terminal`).

## Version conflicts

`createMissionAdvancer` retries only `mission_conflict` / `mission_version_conflict`, at most
`retries` times (`1 + retries` attempts, default 3). A retry is safe because a pass is idempotent:
graph transitions are state CAS and command identity is deterministic. Exhaustion is reported as
`mission_conflict_exhausted` and the pass continues with the next mission. Non-conflict refusals are
reported without a retry.

## Restart and resume

Every fact needed to continue is durable: graph task state, command task id, mission version, tick
ledger. A new process that calls `scheduler.tick()` or `runtime.resume()` re-reads them and adopts
existing command tasks instead of creating new ones. The scheduler acceptance proves this with child
processes at every advancing step.

## What is deliberately not wired

- The scheduler is not enabled by default, is not started by server boot, and no worker activation
  flag was changed. Enabling it remains an explicit owner action through `configure({enabled:true})`
  on a running control plane.
- Provider executions do not yet drive graph tasks. The command engine's adapter allowlist
  (`repo.inspect`, `task.inspect`, `runtime.health`, `contained.artifact`) is a public contract that
  phase 5 was not allowed to change, so `ax-agent-provider.mjs` is an independently tested execution
  seam, not a replacement for command execution. Wiring providers into graph progression requires an
  approved command-engine contract change.

## Evidence

- `scripts/mission-graph-acceptance.mjs` — admission A–E (5/5).
- `scripts/mission-graph-lifecycle-acceptance.mjs` — lifecycle A–N (14/14).
- `scripts/scheduler-mission-acceptance.mjs` — scheduler integration A–L (12/12), cross-process.
- `tests/ax-scheduler-missions.test.mjs` — retry policy and scheduler hook (11/11).
- `tests/ax-bounded-scheduler.test.mjs` — existing scheduler safety suite, unchanged.
