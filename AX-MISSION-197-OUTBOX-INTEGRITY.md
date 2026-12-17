# AX / HABITAT — MISSION 197 OUTBOX INTEGRITY

## Scope

M196-NEW-03: bind intake idempotency to a canonical payload digest and verify durable event payload equality.

## Schema

Migration `0044_ax_approval_recovery_event_integrity.sql` adds `habitat_ax_mission_intake_outbox` with:

- `operation_id` primary key;
- `mission_id`, `event_type`, `payload_json`, `payload_digest`, `state`, timestamps;
- immutable payload triggers;
- mirroring to the legacy `habitat_ax_mission_outbox` table;
- payload-count consistency guard against the mission record.

Legacy rows upgraded from 0043 receive `payload_digest = 'legacy-unbound'`; new rows require a valid canonical digest.

## Behavior

- Each intake operation identity is bound to a canonical payload digest.
- Same key + same canonical payload returns the original durable result (`replay: true`) and verifies durable mission, event, and outbox payload equality.
- Same key + different payload returns `mission_intake_payload_conflict`; the caller's requested payload is never returned as stored.
- A failed first insert leaves a pending outbox row; a changed retry conflicts, while the original payload retry completes safely.
- Mission task count, planned event payload, and outbox payload describe the same durable operation.
- Durable event payload tampering is detected on replay.

## Test evidence

`M197-NEW-03` sequential/conflict/pending/tamper test and concurrent same/different payload test in `tests/mission-197-approval-recovery.test.mjs`. Focused suite exit 0, 107/107 pass. Migration 0044 fresh/upgrade/idempotency test also passes.
