# AX ↔ NEXUS coordination contract

`ax-coordination-contract.mjs` — contract version **1** (`CONTRACT_VERSION`).

The contract gives AX, the command engine and the NEXUS worker one envelope for work and one for
results, carried by the rows that already exist. It adds no task store, no status model and no
transport of its own.

## What works today, direction by direction

| Direction | Status | Transport | Evidence |
|---|---|---|---|
| `ax_to_nexus` | **implemented** | `POST /ax/command/tasks` (durable submission) + `habitat_ax_task_deliveries` handoff, claimed by `scripts/nexus-tick.mjs` | `tests/ax-coordination-contract.test.mjs`, `tests/nexus-tick.test.mjs`; live in Missions 050 and 051 on staging |
| `nexus_to_ax` | **implemented** | durable task result (`GET /ax/command/tasks/:id`) and the durable Ax↔NEXUS message channel (`GET /ax/command/messages`) | `tests/ax-coordination-contract.test.mjs`, `tests/ax-message-channel.test.mjs`; live in Missions 050 and 051 |
| `chatgpt_to_ax` | **requires external configuration** | none mounted | — |
| `ax_to_chatgpt` | **requires external configuration** | none mounted | — |

An unknown direction is `unverified` with `supported: false`. `directionStatus("chatgpt_to_nexus")`
answers `{ ok: false, code: "direction_unverified" }`; it never answers "supported".

**Blocker for the ChatGPT directions:** no connector route is mounted on the service, and there is no
credential, tunnel or owner-approved scope decision for one. Until those exist, a ChatGPT request
cannot reach AX and this contract will refuse a `chatgpt_to_ax` envelope with
`direction_unsupported`.

## Request envelope

```js
import { createRequest, validateRequest } from "../ax-coordination-contract.mjs";

const created = createRequest({
  missionId: "m-2026-12-06-a",
  taskKey: "inspect-runtime",
  objective: "Report runtime health for the staging worker registry.",
  role: "ax",
  adapter: "runtime.health",
  riskClass: "read_only",
  // idempotencyKey and correlationId are derived when omitted:
  //   idempotencyKey = "mission:m-2026-12-06-a:inspect-runtime"
  //   correlationId  = "cor_<24 hex>"
  deadline: "2026-12-07T00:00:00.000Z"
});
// { ok: true, code: null, problems: [], envelope: {...} }
```

Accepted fields (anything else is refused — an ignored field is a silent authorization mistake):

```
version · kind · direction · missionId · taskKey · objective · role · adapter · input
riskClass · idempotencyKey · correlationId · priority · deadline · requestedBy · createdAt
```

Rules, all enforced by `validateRequest`:

| Rule | Refusal code |
|---|---|
| `version` must equal 1 | `version_unsupported` |
| `kind` ∈ request, handoff, result, failure, progress | `invalid_kind` |
| direction must be mounted | `direction_unsupported` / `direction_unverified` |
| a `handoff` must travel `ax_to_nexus` | `direction_unsupported` |
| objective 3–2000 characters | `objective_required` / `objective_too_long` |
| role ∈ `ROLE_IDS` (ax, nexus, orion, sentinel, atlas) | `role_unknown` |
| risk class ∈ the four-class vocabulary | `risk_class_unknown` |
| adapter ∈ `repo.inspect`, `task.inspect`, `runtime.health` | `adapter_not_allowed` |
| read-only work must name an adapter | `adapter_required_for_read_only` |
| adapter input fields are per-adapter and strict | `input_field_not_allowed` / `input_field_invalid` |
| a mission task must use its deterministic handoff key | `idempotency_key_not_deterministic` |
| a free key must be stable, not a UUID or timestamp | `idempotency_key_not_deterministic` |
| priority 0–100 integer | `priority_invalid` |
| deadline future ISO-8601 UTC | `deadline_past` / `deadline_malformed` |

## Submission

```js
import { toTaskSubmission } from "../ax-coordination-contract.mjs";

const submission = toTaskSubmission(created.envelope);
// { ok: true, body: { objective, role, idempotencyKey, adapter, input },
//   taskId: "cmd_…", handoffKey: "mission:m-2026-12-06-a:inspect-runtime", riskClass: "read_only" }

await fetch(base + "/ax/command/tasks", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify(submission.body)
});
```

`body` contains only fields `POST /ax/command/tasks` accepts. `taskId` is `taskIdForKey(body.idempotencyKey)`,
so the id can be persisted **before** submission and the same request replays instead of duplicating.

## Result report

```js
import { fromTask } from "../ax-coordination-contract.mjs";

const { report } = fromTask(await readTask(taskId));
// { version: 1, kind: "result" | "failure" | "progress", direction: "nexus_to_ax",
//   taskId, status, finished, objective, adapter, idempotencyKey, correlationId,
//   summary, evidence[], verifiedBy, completedAt, attempts, retryable, error }
```

`kind` follows the task's real state: `done` → `result`, `failed` → `failure`, anything else →
`progress`. A failure keeps its `error` and is `retryable` while `attempts < 3`; it is never dressed up
as a result. A task row without an `id` is refused (`task_unreadable`).

## Idempotent communication

`requestsMatch(a, b)` compares key, objective, role, adapter and input. Two envelopes with the same
key but a different intent are **not** the same request; the command engine refuses that case with
`idempotency_conflict`.

## Failure and recovery semantics

1. A refused envelope (`ok: false`) creates nothing.
2. A request that fails at the engine returns the engine's own code (`adapter_not_allowed`,
   `idempotency_conflict`, `invalid_objective`, …) and the task is not stored.
3. A task that fails execution is `failed` with an `error`, a lease that is already released and a
   `retryable` flag. Recovery is the existing lease path: expire → requeue → claim → resume from the
   durable checkpoint (proven in Mission 051).
4. A task interrupted mid-execution stays `working` until its lease expires; the result report for it
   is `progress`, never `result`.
5. A handoff reservation that outlives its lease is re-driven by `reconcileCommandHandoffs` through the
   same idempotent submit, so recovery cannot create a second task.

## Limits

- Objectives are capped at 2000 characters, input at 24 fields and 500 characters per value.
- `CONTRACT_MAX_ATTEMPTS = 3` mirrors the engine default and is used only for `retryable`.
- Only read-only adapters are reachable from this contract. Anything consequential must be planned
  through `ax-workloads.mjs` and approved by the owner first.
