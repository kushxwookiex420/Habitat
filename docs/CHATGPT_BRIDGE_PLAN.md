# ChatGPT ↔ AX ↔ Nexus: smallest safe integration path

Status: **not configured**. Nothing in this repository contacts ChatGPT, and no connector token
exists. This document is the interface, authentication and configuration plan for the smallest safe
two-way path, plus the limits that are real rather than aspirational.

## What already works (implemented, not live-tested against ChatGPT)

| Direction | Path | State |
|---|---|---|
| AX/Nexus → Habitat | `POST /ax/command/tasks` with a validated envelope, deterministic idempotency key | implemented, tested locally |
| Habitat → AX/Nexus | `GET /ax/command/tasks/:id`, task result + evidence, durable message channel | implemented, tested locally |
| ChatGPT → Habitat | requires an external connector configured with a Habitat URL and a scoped token | **requires external configuration** |
| Habitat → ChatGPT | ChatGPT cannot be pushed into; the owner's ChatGPT must poll or act through its connector | **requires external configuration** |

`ax-coordination-contract.mjs` refuses to describe a direction as supported unless the transport
exists, so no report can claim a configured ChatGPT link.

## Smallest safe topology

```
ChatGPT (owner's account)
  │  HTTPS, OpenAPI action / connector
  ▼
Habitat gateway  /ax/v1/*            ← scoped Ax client token (read + submit only)
  │
  ├─ POST /ax/command/tasks          admit bounded, read-only work
  ├─ GET  /ax/command/tasks/:id      poll status + evidence
  └─ GET  /ax/v1/cockpit             read-only situational view
        │
        ▼
  Nexus worker (disabled by default) → D1 tasks/checkpoints/tick ledger
        │
        ▼
  Control plane: pause / stop / approval gate / audit
```

No inbound port beyond the existing Render HTTPS endpoint, no tunnel, no new paid service, and no
credential in the connector prompt or URL.

## Authentication model

1. **Ax client token** (`HABITAT_AX_COMMAND_TOKEN` or the bridge token) is sent as
   `Authorization: Bearer …`. It may read and submit; it **cannot** approve, stop, reset or cancel.
2. **Owner device** (`x-owner-device-id` + `x-owner-device-token`) is the only credential that can
   approve consequential work, pause/stop/reset execution, change limits or cancel a task. This is
   the existing pairing architecture; no second authorization system is introduced.
3. ChatGPT never receives either secret. The connector stores the Ax token in its own secret store;
   the owner device stays on the phone.
4. Every submission carries a deterministic `idempotencyKey`; a replay is refused with the original
   task identity instead of creating a second task.
5. Production isolation is enforced independently: a declared production database id stops the tick
   before any claim.

## Message contract

Request (validated by `ax-coordination-contract.mjs`):

```json
{
  "version": 1,
  "correlationId": "mission-2026-12-07:repo-health",
  "missionId": "mission-2026-12-07",
  "objective": "Produce a repository health report",
  "role": "ax",
  "adapter": "workload.repo_health",
  "riskClass": "read_only",
  "idempotencyKey": "sha256:mission-2026-12-07:repo-health",
  "input": { "checks": ["package_scripts", "required_docs"], "maxEntries": 20 },
  "deadline": "2026-12-07T12:00:00.000Z"
}
```

Result (read from the task, never invented):

```json
{
  "ok": true,
  "taskId": "cmd_…",
  "status": "done",
  "summary": "…",
  "evidence": ["check:ok:package_scripts", "…"],
  "decisions": [],
  "blockers": [],
  "verifiedBy": "nexus-…",
  "updatedAt": "2026-12-07T10:00:00.000Z"
}
```

A failed task returns `status: "failed"`, the error and the attempts; a parked task returns
`needs_approval` with `approvalRequirement`. Consequential or destructive adapters are refused by the
risk gate before running and can only proceed through an unconsumed owner approval.

## Configuration checklist (nothing below is done)

1. Deploy the release candidate to staging (owner approval).
2. Confirm `HABITAT_AX_COMMAND_TOKEN` is set on the staging service; store the same value in the
   ChatGPT connector's secret field.
3. Point the connector at `https://<staging-host>` with the OpenAPI subset for
   `POST /ax/command/tasks`, `GET /ax/command/tasks/{id}`, `GET /ax/v1/cockpit`.
4. Keep `NEXUS_RUNTIME_ENABLED` off until the owner enables the supervised runtime; the connector can
   submit work, but nothing executes while disabled (submissions queue and are visible in the cockpit).
5. Test one read-only submission end to end and confirm exactly one task row plus its evidence.
6. Only then consider an outbound notification path; ChatGPT cannot be pushed into, so "Habitat
   messages ChatGPT" means the owner's ChatGPT polls Habitat or runs a scheduled action.

## Hard limits to state honestly

- ChatGPT's native voice interface cannot be intercepted, replaced or driven by Habitat.
- No connector is configured in this repository; any claim of a working ChatGPT link is false until
  the checklist above is completed and a real round trip is observed.
- The gateway exposes no approval or stop capability to the Ax token, by design.
- Live D1 mutation and persistent execution remain owner decisions; this plan needs both.
