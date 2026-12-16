# AX Mission 191 — Authoritative Transition Policy

Module: `ax-mission-transition-policy.mjs` (single source of truth). Database mirror: `migrations/0042_ax_mission_transition_security.sql` triggers (same canonical set and transition graph).

## Canonical statuses

Derived from the existing canonical mission status definition; no second status list is maintained:

`planned`, `running`, `blocked`, `verification_failed`, `approval_required`, `completed`, `rejected`, `failed`

- **Active executable states:** `planned`, `running` only (derived by filtering `MISSION_STATUSES`).
- **Terminal statuses for ordinary execution:** `completed`, `rejected`.
- **Non-executable without separate owner workflow:** `blocked`, `verification_failed`, `failed`, `approval_required`.
- Unknown, missing, malformed, mixed-case, whitespace-padded or noncanonical values (including `queued`, `working`, `approved`, `cancelled`, `canceled`, `superseded`) are rejected. There is no silent normalization.

## Transition types and explicit source/destination graph

| Type | Allowed source | Allowed destination | Authority / required fields |
|---|---|---|---|
| `execute` | `planned`, `running` | `running`, `blocked`, `verification_failed`, `approval_required`, `completed`, `failed` | Nonempty actor and reason; completion requires evidence object |
| `external_outcome` | `planned`, `running` | `running`, `blocked`, `verification_failed`, `approval_required`, `completed`, `failed` | Nonempty actor and reason; completion requires evidence object |
| `owner_approval` | `approval_required`, `running` | `running`, `rejected` | Nonempty actor/reason plus verified `owner_attestation` object: `kind === "owner_attestation"`, `verified === true`, nonempty authority actor matching caller actor |
| `repair` | `failed`, `verification_failed` | `running` | Nonempty actor and reason; bounded pipeline repair only |

There is no ordinary outgoing transition from `blocked`, `completed`, `rejected`, `verification_failed` (except bounded repair to running) or `failed` (except bounded repair to running). Blocked missions remain blocked.

## Owner-authorized recovery

Mission 191 deliberately does **not** expose an owner-recovery transition from `blocked` to `running` or `completed`. Mission 190 finding M190-F-01 required that ordinary recovery cannot reactivate blocked work; any exceptional owner recovery must be distinct, explicit, authorized and audited. Because no such owner-recovery workflow was approved in this mission, none is implemented. An owner can approve/reject an `approval_required` mission only with verified signed attestation and audit evidence (`owner_approval`), but that is not recovery from blocked. Requirement 18's "if supported" branch is therefore documented as unsupported and refused; this is an explicit limitation for Mission 192 and future design.

## Required validation on every transition

1. Current status must be canonical and the explicit source status must match the persisted row.
2. Destination status must be canonical and allowed by the chosen transition type policy.
3. Actor must be a nonempty string; reason must be a nonempty string (ledger trigger also enforces nonempty reason).
4. `owner_approval` requires verified owner-attestation authority matching the actor.
5. Completion requires non-array object evidence.
6. Expected version must be an exact positive integer `number`; strings, booleans, fractions, negatives, null, missing, NaN, Infinity and objects are refused without coercion.
7. Exact compare-and-swap on `id`, `status` and `version`; only one concurrent writer using the same expected version can succeed.
8. A transition writes a unique `(mission_id, expected_version)` authorization ledger row (expectedVersion -> nextVersion) with transition type, actor, authority, reason, evidence and optional event(s). The database trigger consumes it and writes mission events in the same transaction as the mission UPDATE.
9. Transition to `completed` requires a `mission.completed` event in the same ledger/transaction.
10. Rejected/failed transitions leave mission status/version/record, task rows, delivery rows and event history unchanged.

## Preserved legitimate lifecycle behavior

- Active missions can still execute tasks, block on failures/approvals, enter `approval_required`, fail verification, and complete with evidence.
- Owner approval decisions still move `approval_required -> running` or `approval_required -> rejected` with signed owner attestation and nonce replay protection.
- Failed/verification_failed missions can still use the explicitly bounded `repair -> running` path where pipeline repair is configured.
- Status-preserving metadata saves remain available and advance version by exactly one to preserve optimistic concurrency, without changing status.

## Consistency between policy and database

The repository calls the policy before any SQL. Migration 0042 independently enforces canonical status, version progression, transition graph, owner-attestation JSON fields, nonempty reason, one-time ledger consumption and completion-event requirement. Both layers must agree; a database bypass attempt rejected by a trigger is tested in M191-18. The policy module exports `MISSION_STATUSES` and `missionStatusSqlList()` so SQL lists are derived from the same canonical array.
