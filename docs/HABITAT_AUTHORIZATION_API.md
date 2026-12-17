# Habitat owner authorization interface v1

Everything a client needs to display and decide mission authorizations through the standard Ax API. All routes
require `Authorization: Bearer <HABITAT_AX_COMMAND_TOKEN>`; there is no anonymous or unsigned path.

## Signing view

`GET /ax/missions/:missionId/authorizations`

```json
{
  "ok": true,
  "missionId": "msn_…",
  "missionStatus": "approval_required",
  "generatedAt": "2026-11-24T12:00:00.000Z",
  "pending": [{
    "missionId": "msn_…",
    "approvalId": "apr:msn_…:t2",
    "taskId": "t2",
    "taskTitle": "Deploy to production",
    "description": "Deploy to production",
    "actionClass": "consequential",
    "action": "deploy release 7.0.0",
    "target": "staging",
    "parameters": "pf:0e90…",
    "expiresAt": "2026-11-24T12:30:00.000Z",
    "status": "pending",
    "decidedBy": null,
    "decidedAt": null,
    "reason": "consequential_action",
    "signature": null,
    "statement": "{\"v\":1,\"missionId\":…,\"decision\":\"approve\",…}",
    "rejectStatement": "{\"v\":1,…\"decision\":\"reject\"…}"
  }],
  "history": [ … same entries, including decided and revoked … ]
}
```

- `statement` and `rejectStatement` are **exactly** what the engine verifies for approve and reject. Sign the
  string itself with the owner key (HMAC-SHA256 payload over operation/project/key/kind/statement/tags/confidence).
- A mission-level authorization has `taskId: null` and `approvalId: "apr:<mission>:mission"`. Answering it does
  not approve any task.
- `signature` appears once decided: `{ keyId, issuedAt, nonce }` — never the MAC and never key material.
- The view never includes secrets, parameters themselves (only their fingerprint), or raw database rows.

## Decide

`POST /ax/missions/:missionId/approve` with exactly one target:

```json
{ "decision": "approve" | "reject",
  "taskId": "t2" | "approvalId": "apr:…",
  "attestation": { "v": 1, "keyId": "owner-1", "issuedAt": "…", "nonce": "…", "mac": "…" },
  "reason": "optional, ≤300 chars" }
```

No target means the single mission-scope authorization. Two matches return `approval_ambiguous`. Approval
expiry is the signed `expiresAt`; the engine never extends it.

Approval and revocation responses return only the safe mission projection: approval identity, task binding,
status, decision, actor, timestamps, reason and the public parameter fingerprint. They never return `signed`,
`mac`, `statement`, `rejectStatement`, raw nonce values, key material or internal ledger/outbox rows. Mission
readback and event responses apply the same redaction, and diagnostic logs redact authorization internals.

A retry of the exact same signed operation is resolved from durable nonce, ledger, mission and event evidence.
If the outcome cannot be proven, the response is `{ ok: false, code: "approval_outcome_uncertain", uncertain: true,
operationId }`; the nonce stays spent and the caller must reconcile rather than assume failure. A different
operation cannot reuse a consumed nonce or a pending claim owned by another operation.

## Revoke

`POST /ax/missions/:missionId/revoke` with `taskId` or `approvalId` (one is required) and optional `reason`.
Returns `{ ok, revoked: [approvalId], mission }` with the same safe mission projection. The record stays in
history as `revoked`. Revocation targets exactly one uniquely identified approval, emits exactly one correlated
`mission.approval_revoked` event, and updates the consumed nonce to `revoked` in the same database statement.
Ambiguous multi-row revocation is refused; a missing or non-revoked nonce row is never reported as success.

## Refusal codes Habitat should render

| Code | Meaning |
|---|---|
| `approval_not_required` | Mission is not awaiting this decision (already decided/terminal) |
| `approval_not_found` | No authorization for that task/approval id |
| `approval_ambiguous` | More than one authorization matched |
| `approval_outcome_uncertain` | Commit outcome is unknown; nonce stays spent and durable evidence must be reconciled |
| `approval_nonce_revoke_not_durable` | Revocation did not durably mark the consumed nonce revoked; no success is reported |
| `mission_approval_id_invalid` / `mission_approval_id_duplicate` | Approval identifier is empty/malformed or duplicated within the mission |
| `mission_approval_revocation_ambiguous` | A single statement attempted to revoke more than one approval |
| `mission_intake_payload_conflict` | Same intake key reused with a different canonical payload |
| `approval_pending` / `approval_rejected` / `approval_revoked` | Gate-level status at execution |
| `approval_expired` | Approval expiry passed |
| `approval_action_changed` | Task target/parameters changed after the grant |
| `approval_missing` | No bound approval for the task |
| `approval_signature_missing` / `approval_signature_invalid` | No valid stored signature at execution |
| `owner_attestation_required` | Decision sent without an attestation |
| `owner_attestation_invalid` | Signature/statement mismatch |
| `owner_attestation_expired` | Attestation older than 5 minutes |
| `owner_attestation_replayed` | Nonce already used; the registry primary key is the boundary (survives restarts and spans instances) |
| `owner_attestation_key_revoked` / `owner_attestation_unknown_key` | Key rotation/revocation state |
| `owner_attestation_not_configured` | No signer configured: consequential work fails closed |
| `owner_attestation_replay_unavailable` | Nonce registry unreachable: decision refused, nothing written |
| `policy_denied` | Prohibited action, regardless of approval |

## Countdown and history

`expiresAt` is the single source for the countdown; use `generatedAt` to correct for clock skew. `history`
returns pending and decided authorizations in record order with `status`, `decidedBy`, `decidedAt`, `reason`,
`signature`. Mission-level evidence remains available from `GET /ax/missions/:missionId` (`tasks[].evidence`,
`tasks[].error`) and the mission event stream.

## Gateway delivery lifecycle

Gateway mission, decision, status and recovery responses report delivery with separate durable-evidence fields:
`approvalAccepted` (a durable approved/rejected decision exists), `deliveryPrepared` (the mission has tasks),
`deliveryDispatched` (a task has an assignment, attempts, or execution status), `executionStarted` (a task is
running/completed/failed, or durable execution evidence exists), and `executionCompleted` (mission status is
`completed`). `executed` is the legacy alias for `executionStarted`. Approval alone never sets `executed`.

## What Habitat does not get

- No signing key, no MAC values, no raw signatures, statements, nonce secrets or database records.
- No plaintext or hashed nonce history either: replay state lives in the server-side registry, and the only
  nonce a client sees is the one in its own signed attestation.
- No implicit "approve all" operation.
- No access without the Ax credential; the v1 deployment has a single owner identity (`owner`), so per-user
  tenancy is not implemented.
