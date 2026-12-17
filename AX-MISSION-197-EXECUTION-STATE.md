# AX / HABITAT — MISSION 197 EXECUTION STATE

## Scope

M196-NEW-07: separate approval accepted, delivery prepared, delivery dispatched, execution started, and execution completed using durable evidence only.

## Projection

`ax-gateway.mjs` `deliveryLifecycle` reports:

| Field | Durable evidence |
|---|---|
| `approvalAccepted` | Mission has a durable `approved` or `rejected` approval decision |
| `deliveryPrepared` | Mission has one or more tasks |
| `deliveryDispatched` | A task has an assignment ID, attempts, or a running/completed/failed status |
| `executionStarted` | A task is running/completed/failed, or has non-pause/non-signature execution evidence or verification evidence |
| `executionCompleted` | Mission status is `completed` |
| `executed` | Legacy alias for `executionStarted` |
| `verified` | Mission status is `completed` |

Approval alone never sets `executed`. Existing task and mission status semantics are preserved. `/ax/v1/recover` aggregates durable lifecycle over listed missions instead of hardcoding `executed: true`. `/ax/v1/status` reports durable delivery state.

## Test evidence

`M197-NEW-07` in `tests/mission-197-approval-recovery.test.mjs` exercises every lifecycle state through the gateway mission route, plus decision, status, and recover routes. Focused suite exit 0, 107/107 pass; gateway OpenAPI test exit 0, 4/4 pass.
