# Mission 048 — cancellation and deadline boundaries

Mission 048 closes the gap between "the scheduler has a timeout" and "the same bounded execution
context actually reaches every layer that can start work". One `AbortSignal`, one absolute deadline
and one run ID travel from the bounded scheduler to the durable event store, and every layer stops at
a boundary it can honour.

## The single context

```
bounded scheduler          ax-bounded-scheduler.mjs
  one AbortController per tick, one deadline, one run ID
        │  runOnce({ runId, limits, deadlineMs, signal })
        │  missions.advance({ limit, signal, deadlineMs, runId })
        ▼
advance coordinator        ax-advance-loop.mjs  (via ax-mission-runtime.mjs advance)
  stops before lane 1, between lanes, and before the graph pass
        │  missions.advance({ limit, signal, deadlineMs, runId })
        ▼
mission engine             ax-mission-engine.mjs
  stops before reading state, after load, after reconcile, between missions, between tasks,
  and after a started task's verification boundary
        │  runTask(mission, task)
        ▼
task executor              mission-pipeline.mjs / worker-executors.mjs
  a started task is never killed mid-write; it finishes its verification boundary
        │  emit(mission.id, "mission.interrupted", { code, runId, processed })
        ▼
durable event store        d1-mission-repository.mjs → habitat_ax_mission_events
```

`recover` is `advance`. In `ax-mission-engine.mjs` the returned object contains
`recover: advance` — the same function reference, not a second implementation. The advance loop
prefers `missions.advance` and only falls back to `recover` for older embedders.

## Stop semantics

| Boundary | Code | What is guaranteed |
| --- | --- | --- |
| Before the first lane | `advance_aborted` | no mission is read or mutated; `missions` is `null` |
| Before the first lane on deadline | `deadline_exceeded` | same, nothing starts |
| Between advancement lanes | `advance_aborted` / `deadline_exceeded` | work-order scan/recover and the mission graph do not run |
| Between missions | `advance_aborted` | the next mission is never loaded; it stays `planned` with no `mission.run` event |
| Between tasks | `advance_aborted` / `deadline_exceeded` | the started task completes and is verified; no later task starts |
| Scheduler timeout | `duration_exceeded` | the tick is recorded `interrupted` with its run ID and the signal is aborted |

A deliberate skip is not a failure: with missions disabled the runtime returns
`ok: true, skipped: true, status: SKIPPED, code: missions_disabled`, so a scheduler tick stays `ok`
instead of tripping its failure threshold.

## Durable interruption evidence

`mission.interrupted` is written to `habitat_ax_mission_events` with:

- `code` — the reason (`advance_aborted` or `deadline_exceeded`);
- `runId` — the scheduler run ID that caused it;
- `processed` — how many tasks were executed in that pass.

## Acceptance

```
node scripts/mission-048-cancellation-acceptance.mjs
```

18 checks over the real engine, coordinator, scheduler, executors and mission store. Persistence is
SQLite behind the D1 query shape, so the report records `liveD1: false`. It performs no merge,
deployment, migration, provider activation or external call.

Covered by `tests/mission-048-cancellation-acceptance.test.mjs` and by the staging package
(`npm run acceptance:staging`).
