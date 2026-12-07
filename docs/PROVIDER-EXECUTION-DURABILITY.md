# Provider execution durability

This note states exactly what survives a process restart for an `agent.provider` task. It exists so
the recovery guarantee is not overstated.

## Durable today

- **Command task identity and state.** The task id is derived from `mission-task:<missionId>:<taskKey>`
  and the row lives in `habitat_command_tasks`. A restart re-reads it.
- **Claim, lease and fence.** The worker claims atomically, renews the lease, and closes the task with a
  fenced compare-and-set. A restart that loses the lease cannot complete another worker's task.
- **Output and evidence.** The provider's result is written through the contained artifact capability
  (or the artifact store) with a content digest and a manifest bound to the task id and objective.
- **Independent verification.** The worker re-hashes the output before completion, and the mission
  graph runtime recomputes the evidence digest and re-verifies before a graph task becomes `verified`.

## Not durable today

`ax-agent-provider.mjs` keeps its execution registry and idempotency map **in process memory**. The
gateway's durable `executionId` is derived deterministically from provider, task, idempotency key and
attempt, but the record of what was dispatched is not persisted.

Consequences:

- A redelivery **within the same process** adopts the existing execution (unit test: one provider
  `submit` for two adapter runs with the same task and attempt).
- A restart **after dispatch and before completion** loses the gateway's record. The task's lease
  expires, recovery requeues it, and the same attempt key can be dispatched to the provider a second
  time. Habitat still produces one command task, one completion and one verified artifact, but the
  external provider may perform the work twice.
- A restart **between tasks** is fully safe: the next pass reads durable graph and command state and
  submits only what is still `planned`. This is what `scripts/provider-mission-acceptance.mjs`
  proves across child processes.

## What would make it durable exactly-once

A provider execution record in D1 (`habitat_ax_provider_executions`: execution id, provider, task id,
attempt, provider execution id, state, submitted/updated timestamps) written before dispatch, plus a
gateway that loads it before submitting. A restarted process would then adopt a recorded in-flight or
finished execution instead of starting a new one. Cancellation and kill-switch state would need the
same treatment. That is a schema-bearing change and is not implemented.

Until then: do not describe this path as durable exactly-once external execution, and do not use it for
work whose external side effect must happen at most once. Local acceptance covers restart safety at
the task and mission level; it does not cover at-most-once provider inference across a restart.
