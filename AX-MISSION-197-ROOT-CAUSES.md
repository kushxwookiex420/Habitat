# AX / HABITAT — MISSION 197 ROOT CAUSES

Baseline: `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2` (tree `5c154f9070447129177405d2a0602cf78a4e4b7a`).  
Implementation: `6170630b6be3c33c3d84b42d7a1ba293f3bab228` (tree `22959c72a4da2d0a8a13aa9a7739a46985bb5d90`).

## M196-NEW-01 — crash after pending ledger insert

**Root cause:** The approval path inserted a pending transition ledger row, then updated the mission in a separate statement. A crash or transport loss after the ledger insert left a consumed nonce and a pending claim that the retry path treated as a conflict. The nonce could not be safely released because the caller could not prove whether the mission update committed.

**Fix:** The repository now derives an operation-specific transition ID from the full operation fields (excluding non-transactional `reason`), requires the conditional mission UPDATE to match the exact pending claim, fences competing operations, replaces only stale claims after `OWNER_TRANSITION_CLAIM_STALE_MS`, cleans up only the exact claim, and reconciles committed outcomes from durable mission, ledger, event, and nonce evidence. Uncertain outcomes keep the nonce spent and return `approval_outcome_uncertain` with an operation ID.

## M196-NEW-02 — production owner-verifier wiring

**Root cause:** `createMissionService`/`createMissionRuntime`/`createWorkforceRuntime`/`server.mjs` did not pass the configured `ownerVerifier` through every production composition path. The engine was constructed without it, so valid owner approvals failed with `owner_attestation_not_configured`.

**Fix:** `ownerVerifier` is passed and validated through `server.mjs` → `ax-workforce-runtime.mjs` → `mission-runtime.mjs` → `ax-mission-runtime.mjs` → engine. Startup validation rejects invalid verifiers and missing verifiers when missions/workforce are enabled. Runtime status reports `ownerVerifierConfigured`; attached services with a missing verifier are refused as `owner_verifier_not_wired`; fallback runtimes fail closed.

## M196-NEW-03 — stale intake outbox payload

**Root cause:** `INSERT OR IGNORE` on the intake outbox preserved an old payload when a retry reused the same idempotency key with changed mission content. Readback checked event type rather than payload equality, so the caller could receive success with a task count that disagreed with the durable planned event.

**Fix:** Each intake operation binds a canonical payload digest. Same key + same canonical payload returns the original durable result; same key + different payload returns `mission_intake_payload_conflict`. Durable event payload equality is verified, pending outbox retries are safe, and the legacy outbox is mirrored.

## M196-NEW-04 — duplicate/missing approval IDs and revocation

**Root cause:** Approval identifiers were not validated for emptiness/type/uniqueness at all boundaries. Duplicate IDs could be created and later made approval or revocation ambiguous. Revocation did not enforce a single uniquely identified target or one correlated event.

**Fix:** `validateApprovalIdentifier` and `validateApprovalIdentitySet` reject invalid and duplicate IDs at intake, metadata, owner, and repository boundaries. Migration 0044 adds `habitat_ax_mission_approval_ids` with primary key `(mission_id, approval_id)` and maintenance triggers. Revocation requires exactly one changed approval, rejects ambiguous multi-row revocation in both application and database trigger, and emits exactly one correlated `mission.approval_revoked` event.

## M196-NEW-05 — revocation nonce write failure

**Root cause:** Revocation updated the mission/approval record and emitted the event, but the nonce status update was a separate operation that could fail after the revocation succeeded. The API could report success while the nonce remained `consumed`.

**Fix:** The metadata audit trigger updates consumed nonces to `revoked` in the same SQL statement as the mission update. The engine reads back durable nonce state and returns `approval_nonce_revoke_not_durable` if the row is missing or not revoked. Ambiguous commit outcomes are reconciled without repeating revocation.

## M196-NEW-06 — approval response redaction

**Root cause:** Approve/readback responses returned raw approval records including `signed` fields (MAC, statement, nonce, key ID). Error diagnostics could also include authorization material.

**Fix:** `safeApprovalView` returns only the documented safe projection; public events are recursively redacted; gateway responses use `safeGatewayApproval`; error logs use `redactDiagnostic`. OpenAPI and `docs/HABITAT_AUTHORIZATION_API.md` document the safe shape.

## M196-NEW-07 — execution reporting

**Root cause:** Gateway decision and recovery responses set `delivery.executed:true` when only an approval decision had been recorded, conflating approval acceptance with task execution.

**Fix:** `deliveryLifecycle` derives separate states from durable mission/task evidence: `approvalAccepted`, `deliveryPrepared`, `deliveryDispatched`, `executionStarted`, `executionCompleted`. `executed` is the legacy alias for `executionStarted`. `/ax/v1/recover` aggregates durable lifecycle instead of hardcoding true.

## O-03 — privileged SQL writer trust boundary

**Root cause:** Database triggers enforce state-machine invariants and reject many direct mutations, but a privileged SQL writer can still alter rows within trigger-permitted transitions. Triggers cannot authenticate owners, verify signatures, or prove caller identity.

**Disposition:** Documented as an inherent trust-boundary limitation. The design recommendation is to reduce privileged database access, separate runtime credentials from migration/owner credentials, and protect signing keys outside the database. No permissions or secrets were changed.
