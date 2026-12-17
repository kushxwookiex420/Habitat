# AX / HABITAT — MISSION 197 APPROVAL IDENTITY

## Scope

M196-NEW-04: enforce unique, non-empty approval identifiers and single-row revocation with one correlated event.

## Validation

`ax-approval-lifecycle.mjs` provides:

- `validateApprovalIdentifier`: requires a non-empty trimmed string identifier;
- `validateApprovalIdentitySet`: rejects invalid identifiers and duplicates within a mission.

Validation runs at intake, metadata mutation, owner approval/revocation, and repository boundaries. Invalid IDs return `mission_approval_id_invalid`; duplicates return `mission_approval_id_duplicate`.

## Database enforcement

Migration 0044 adds `habitat_ax_mission_approval_ids` with primary key `(mission_id, approval_id)` and maintenance triggers on mission insert/update. Backfill is idempotent and runs after trigger drops. Direct SQL duplicate inserts/updates are rejected; `INSERT OR REPLACE` bypasses are blocked by existing mission guards.

## Revocation

- Revocation selects exactly one approval by `approvalId` or `taskId`.
- More than one match returns `approval_ambiguous`; nothing changes.
- A single SQL statement attempting to revoke more than one approval is rejected by the metadata guard with `mission_approval_revocation_ambiguous`.
- Successful revocation emits exactly one `mission.approval_revoked` event correlated to the target approval ID and task ID.
- Replay is an idempotent no-op with no duplicate event.

## Test evidence

`M197-NEW-04` in `tests/mission-197-approval-recovery.test.mjs` covers invalid IDs, duplicate creation, direct SQL duplicate/replace attempts, concurrent creation, concurrent approval, ambiguous revocation, direct SQL multi-row revocation, legacy duplicate IDs, and single revocation/replay. Focused suite exit 0, 107/107 pass.
