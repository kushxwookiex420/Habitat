# Provider execution durability

This note states exactly what survives a process restart for an `agent.provider` task, and what the
durable execution record does and does not guarantee. It is the operator-facing half of
`ax-agent-provider.mjs`, `d1-provider-execution-repository.mjs` and migration
`0031_ax_provider_executions.sql`.

## Durable today

- **Command task identity and state.** The task id is derived from `mission-task:<missionId>:<taskKey>`
  and the row lives in `habitat_command_tasks`. A restart re-reads it.
- **Claim, lease and fence.** The worker claims atomically, renews the lease, and closes the task with a
  fenced compare-and-set. A restart that loses the lease cannot complete another worker's task.
- **Provider dispatch decision.** When the gateway is constructed with an `executionStore`, one row per
  deterministic execution id is written in state `dispatching` **before** `provider.submit()` is called.
  A restart therefore sees that the attempt was dispatched even if the process died in the middle of the
  call.
- **What the provider accepted.** On a successful submit the row is bound to the provider's execution id
  and its state. Later `queued`/`running`/`succeeded`/`failed`/`cancelled`/`timeout` transitions, the
  result (summary and artifacts), and the verification verdict and verifier id are persisted on the same
  row.
- **Adoption, not re-dispatch.** A restarted process has an empty in-memory map, but `submit()` looks up
  the deterministic id first and returns the recorded execution (`replay: true`, `adopted: true`) instead
  of calling the provider again. `status()`, `result()`, `cancel()` and `verify()` load a record by id
  from the store when it is not in memory, so recovery code does not have to submit first.
- **Output and evidence.** The provider's result is written through the contained artifact capability
  (or the artifact store) with a content digest and a manifest bound to the task id and objective.
- **Independent verification.** The worker re-hashes the output before completion, and the mission
  graph runtime recomputes the evidence digest and re-verifies before a graph task becomes `verified`.
  The verdict is also stored, so a replayed execution reports the same verdict; an explicit `verify()`
  still re-runs Habitat's verifier (local, no provider call) so tampering is not hidden by a cached pass.

## Ambiguous dispatch: at-most-once, not exactly-once

A row left in `dispatching` means the previous process wrote the intent and never recorded the
provider's answer. The outcome is genuinely unknown: the external call may have happened.

The gateway asks the provider about the deterministic execution id that was sent
(`provider.status(executionId)`):

- if the provider reports a definite state, the row is bound to it and reconciled normally;
- if the provider throws, returns `ok: false`, or reports an unknown state, the gateway returns
  `dispatch_indeterminate` and **never resubmits**. The row stays `dispatching` as evidence, and a later
  redelivery of the same attempt is adopted and remains ambiguous.

This is the deliberate trade-off: an external inference is performed **at most once per attempt**.
Work can be lost in the ambiguous window, and that is reported instead of hidden; it cannot be repeated
silently. Do not describe this path as exactly-once.

Two further limits are part of the design, not bugs:

- An explicit engine retry increments `task.attempts`. The adapter's idempotency key includes the
  attempt, so a retry is a new intent with a new execution id and **may** perform the work again. That
  is an operator-visible retry, not a restart replay.
- The store is opt-in. A gateway with no `executionStore` keeps the original in-memory behavior:
  adoption works within one process, and a restart after dispatch can repeat the external inference.
  A deployment that passes a store but has not applied migration `0031` fails closed
  (`execution_store_unavailable`) rather than dispatching unprotected. The gateway never creates the
  schema itself; the migration runner owns it.

Capacity is also read from the store when one is configured, so `maxTasks`/`maxConcurrent` count
non-terminal executions across processes instead of only this process's map.

## What changed

- `migrations/0031_ax_provider_executions.sql` — additive table plus two indexes. The unique key is
  `(provider_id, idempotency_key, attempt)`; the execution id is the primary key. Rollback drops only
  this table and its indexes.
- `d1-provider-execution-repository.mjs` — `claim()` (atomic insert-or-return), `bind()`, `saveState()`,
  `markFailed()`, `saveResult()`, `saveVerification()`, `countActive()`, `get()`, `list()`,
  `verifySchema()`. A `createD1ProviderExecutionStore()` factory mirrors the other D1 repositories.
- `ax-agent-provider.mjs` — accepts `executionStore`; claims before dispatch, adopts on replay,
  reconciles ambiguous rows, and persists every transition. With no store the previous behavior is
  unchanged.

## Tests

`tests/provider-execution-durability.test.mjs` runs against `node:sqlite` with the real migration and
covers: the schema shape, the row existing before the provider call, restart adoption with one submit,
reconciliation of a bind-failure (crash-after-dispatch) row, the `dispatch_indeterminate` refusal when
the provider cannot confirm, intent conflicts after restart, loading by id in a fresh process, replay of
the stored result and verdict, fail-closed behavior when the store is unavailable, and persisted
cancellation/timeout.

The last case is a real cross-process restart: `tests/fixtures/provider-durability-child.mjs` runs as
two separate Node processes against one SQLite file and an external provider whose state lives in a JSON
file. Phase `dispatch` performs exactly one inference and exits; phase `resume` adopts the row, finishes
the execution and verifies it with the submission count still at one.

## Operating it

1. Apply migration `0031` through the normal migration runner (staging first, never production by
   hand).
2. Construct the store with the deployment's D1 query function and pass it as `executionStore` to
   `createAgentProviderGateway`. Call `verifySchema()` at startup and refuse to mount the gateway if it
   reports the table missing.
3. Keep `.github/workflows/ax-pr-checks.yml` running the durability test; it is the regression guard for
   the restart guarantee.

Retention/cleanup of old execution records is not implemented. Rows are small, but a long-lived
deployment should prune terminal rows older than its audit window; pruning an execution that is still
`dispatching` would discard the only evidence that an attempt may have happened.
