# Mission 045 — one authoritative execution loop

> **Canonical map:** see [`MISSION_047_CANONICAL_STACK.md`](./MISSION_047_CANONICAL_STACK.md).
> The coordinator described here now runs on the canonical
> `mission/045-authoritative-advance-loop` branch and calls `engine.advance()`, the single
> progression implementation. The original `mission/045-unified-execution-loop` branch is
> superseded; its coordinator, tests and acceptance suite were transplanted, not duplicated.

This document describes the contract implemented by `ax-advance-loop.mjs` on the canonical
Mission 045 branch. It is written from the code and the acceptance run, not from intended
behaviour.

## Dependency and base

The branch is based on the current mission stack:

- `mission/041-autonomy-breakthrough` (#190, head `375ea0585b131e9b4f643bcffc4be78bd7a78306`)
- `mission/042-execution-loop-closure` (#191, head `c912c821275c69bc6140443aa12e980cf7eba531`)
- `mission/044-operations-runtime-integration` (#192, head `da3e482cf50194f252e816bfcb4b3902bf17079c`)

The 045 branch merges #192 into #191. The pull request targets
`mission/042-execution-loop-closure`, so #192 is an explicit stack dependency and must not be
reviewed as if it were already on staging.

## The contract

The bounded scheduler already required this shape:

```js
missions.advance({ limit, signal, deadlineMs, runId })
```

`ax-advance-loop.mjs` now implements it as a coordinator. It owns no table, engine, queue or
scheduler. It sequences the existing authorities:

```text
bounded scheduler tick
  └─ runOnce: legacy scheduler maintenance WITHOUT the legacy mission callback
       └─ missions.advance({ limit, signal, deadlineMs, runId })
            └─ createAdvanceLoop.advance()
                 ├─ ax-mission-engine.recover({ limit })
                 │    ├─ durable lease recovery
                 │    ├─ restart-safe resumption from mission rows
                 │    ├─ dependency-ordered tasks
                 │    └─ independent-verifier gate before a task is completed
                 ├─ work-order supervisor scan (read-only classification)
                 │    ├─ reassign ONLY when no evidence exists
                 │    └─ escalate otherwise; event written before notification
                 └─ optional mission-graph advancer (same limit/signal/deadline/runId)
```

`missionRuntime.advance()` is the same contract exposed to the scheduler and `/ax/v1/recover`.
`missionRuntime.tick()` is a compatibility wrapper: it delegates to `advance()` and translates a
deliberate `missions_disabled` skip back to the historical `ok:false` recovery response.

When the bounded scheduler is not mounted, the legacy scheduler's `mission` callback remains the
fallback and points at the same `advance` function. When the bounded scheduler is mounted, the
legacy callback is explicitly `null`, so one tick cannot run mission advancement twice.

## Authority boundaries

| Concept | Authority | This change |
| --- | --- | --- |
| Mission state, tasks, leases, idempotency, dependency ordering, verification | `ax-mission-engine.mjs` + `d1-mission-repository.mjs` | Called once per bounded pass; no second engine |
| Tick policy, overlap lock, deadline, abort signal, tick ledger | `ax-bounded-scheduler.mjs` | The only scheduler; now receives `missions.advance` |
| Work-order state, evidence gate, recovery bound | `ax-work-order.mjs`, `ax-operations.mjs` | Supervisor writes `escalated` before returning |
| Mission graph state and verifier | `ax-mission-graph-runtime.mjs` | Optional adapter; graph-owned missions only |
| Notifications | existing notification service | Not called by the contract; durable write happens first |

## Safety properties

- **Bounded:** one caller limit (maximum 10) caps engine recovery and work-order actions; the
  graph receives the same limit. The scheduler's deadline and abort signal are checked between
  stages.
- **Replay-safe:** the engine and graph use durable state/CAS; work orders use deterministic ids.
  A second pass over completed work invokes no executor.
- **Restart-safe:** a fresh process re-reads mission rows, work orders and tick state. The
  acceptance closes the database and advances a stale assignment in a child OS process.
- **Verification gated:** the engine only marks a task verified from the independent verifier;
  a dependent task is not executed until its predecessor is completed.
- **No ambiguous replay:** an order with any evidence is escalated, never reassigned. The
  escalation event is written to `habitat_ax_work_order_events` before the contract returns; a
  failed notification cannot erase it.
- **Honest status:** a missing mission schema returns `BLOCKED`; an unavailable work-order lane
  returns `DEGRADED`; neither is reported as `HEALTHY`.
- **Gates preserved:** the bounded scheduler refuses before `advance` on emergency stop/pause;
  approval-required tasks never start without a signed owner decision.

## Evidence

- `tests/ax-advance-loop.test.mjs` — 5 focused contract/scheduler tests: one tick/one contract,
  blocked tick, emergency stop, bound, durable escalation + replay.
- `scripts/mission-045-unified-advance-acceptance.mjs` — 19/19 SQLite + OS-process checks.
- `tests/mission-045-unified-advance.test.mjs` — runs the acceptance and asserts `liveD1:false`.
- Existing suites remain the authority for engine, scheduler, supervisor, work-order, artifact and
  migration behaviour.

## Truthful status

| Area | Implemented | Tested | Merged | Deployed | Migrated | Live-proven |
| --- | --- | --- | --- | --- | --- | --- |
| `advance` contract + scheduler wiring | Yes | Yes (unit + 19/19 acceptance) | No | No | No | No |
| Durable work-order escalation before notification | Yes | Yes | No | No | No (0023 already exists, nothing applied) | No |
| Mission engine recovery/verification through the contract | Yes | Yes | No | No | No | No |
| Optional mission-graph adapter in the contract | Yes | Contract test with adapter double | No | No | No | No |
| Mission graph mounted in production | No | No | No | No | No | No |
| Recurring scheduler enabled | No | No | No | No | No | No |
| PRs #190/#191/#192 | Yes | CI reviewed separately | No | No | No | No |

## Remaining owner gates

- Review/merge #190, #191, #192, then this PR in stack order.
- Enable the bounded scheduler deliberately; it remains disabled by default and no timer is
  installed by this change.
- Apply any migration explicitly; this branch applies none and creates no D1 rows.
- Produce live staging evidence before claiming live autonomy. The acceptance uses SQLite behind
  the D1 query shape and real OS processes, not Cloudflare D1.
