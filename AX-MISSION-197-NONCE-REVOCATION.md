# AX / HABITAT — MISSION 197 NONCE REVOCATION

## Scope

M196-NEW-05: make revocation state, required event, and nonce state atomic or safely recoverable; never report false success.

## Implementation

- The metadata audit trigger in migration 0044 updates consumed nonces for the revoked approval to `status = 'revoked'`, `revoked_at`, and `revoke_reason` in the same SQL statement as the mission/approval update and event insertion.
- `verifyRevokedNonces` reads back each signed nonce row. If a row is missing or not `revoked`, the engine returns `approval_nonce_revoke_not_durable` instead of success.
- If the commit outcome is uncertain, the engine returns `approval_outcome_uncertain`; the nonce stays spent and the caller reconciles.
- A retry of an already revoked approval verifies durable nonce state and returns an idempotent replay without repeating revocation or emitting another event.
- Previously consumed or revoked authorizations cannot be reused.

## Test evidence

`M197-NEW-05` in `tests/mission-197-approval-recovery.test.mjs` injects a nonce status update failure, verifies mission/approval/event/nonce remain unchanged, retries successfully, verifies missing nonce row fails closed, and verifies ambiguous commit reconciliation without duplicate revocation. Focused suite exit 0, 107/107 pass.
