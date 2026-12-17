# AX / HABITAT — MISSION 197 D1 VALIDATION PLAN

**Status:** NOT EXECUTED. Owner-gated staging-only plan. No remote D1, staging, or production operation was performed.

## O-03 — privileged SQL writer limits and design recommendation

### What a privileged SQL writer can alter

A privileged SQL writer with direct database access can alter mission, task, approval, event, nonce, ledger, and outbox rows within what the triggers permit. Triggers enforce state-machine invariants, reject many direct mutations, and reject duplicate approval IDs, multi-row revocation, outbox payload tampering, and non-canonical approval transitions. They do **not** authenticate owners, verify cryptographic signatures, or prove caller identity. A privileged writer can still change trigger-permitted fields (for example task action/target/params or approval metadata in ways the trigger allows) and can alter rows outside the application path.

### Design recommendation (not implemented; no permission/secret changes)

1. Separate runtime D1 credentials from migration/owner credentials. The runtime should not hold DDL or broad admin privileges.
2. Keep owner signing keys outside the database and outside runtime-readable storage; use a dedicated verifier/key service or secret boundary.
3. Restrict direct SQL access to a break-glass owner role with audit logging and dual control.
4. Treat database triggers as integrity guards, not authentication. Keep application-level signature verification and owner-device verification mandatory.
5. Add database audit/export review for direct writes and monitor for trigger-bypassing DDL changes.

## O-04 — owner-gated staging-only D1 validation plan

### Exact migration required

- Apply additive migration `0044_ax_approval_recovery_event_integrity.sql` only, after confirming the staging database is at migration `0043_ax_approval_lifecycle_integrity.sql`.
- Verify the staging migration tool's exact authorized scope includes 0034–0044 and refuses production database IDs, missing restore points, and out-of-scope migrations.
- Do not use production D1. Do not use staging as a disposable database.

### Preconditions and schema checks

- Owner explicitly approves the staging database ID, migration scope, backup/restore point, and time window.
- Confirm staging target ID is pinned and not production; confirm credentials are staging-only and not echoed.
- Confirm current schema has 0043 objects and no 0044 objects.
- Confirm backup/restore point exists and is verified before any DDL.
- Confirm no workers, schedulers, or live tasks/approvals are active during validation.

### Backup and rollback expectations

- Take and verify a staging backup/restore point before migration.
- Record exact pre-migration schema object counts and row counts for missions, approvals, nonces, transitions, events, and outbox.
- Rollback plan: stop runtime writes, restore from the verified backup/restore point, or apply the documented 0044 rollback statements only under owner approval. Do not roll back by deleting production data.
- Verify rollback restores pre-0044 schema and preserves pre-existing rows.

### Concurrency probes

- Two concurrent intake requests with the same key and same payload: one durable mission, one replay, one planned event, one outbox row.
- Two concurrent intake requests with the same key and different payloads: one success, one `mission_intake_payload_conflict`, no mismatched task count/event payload.
- Two concurrent owner approvals for the same approval with different signatures: one success, one conflict/replay refusal, one event, one consumed nonce, one ledger row.
- Concurrent revocation and approval: exactly one terminal outcome; no duplicate revocation event.
- Concurrent duplicate mission/approval creation: one durable row; duplicate rejected by constraint/trigger.

### Trigger and constraint behavior

- Verify 0044 tables, indexes, and triggers exist and are enabled.
- Verify duplicate approval ID insert/update is rejected.
- Verify multi-row revocation is rejected with `mission_approval_revocation_ambiguous`.
- Verify outbox payload mutation is rejected and payload-count mismatch is rejected.
- Verify nonce revocation update occurs atomically with approval revocation and event insertion.
- Verify direct `INSERT OR REPLACE`/delete guards still reject bypasses.

### Transaction and ambiguous-commit behavior

- Inject or simulate transport loss after nonce reservation, after ledger insert, after mission update, and during readback.
- Verify uncertain outcomes keep the nonce spent and return `approval_outcome_uncertain` with an operation ID.
- Verify same-operation retry resolves committed or pending state from durable evidence; different-operation retry is fenced or conflicts.
- Verify no success is reported until mission, ledger, event, and nonce evidence agree.
- Verify D1-specific behavior separately from SQLite; do not claim SQLite proves D1 behavior.

### Evidence required for acceptance

- Exact staging database ID (redacted in report), migration file hash, pre/post schema object inventory, backup/restore point ID, and migration command exit code.
- Concurrency probe outputs with timestamps and request IDs.
- Trigger/constraint rejection outputs with exact error codes.
- Ambiguous-commit probe outputs and final durable state snapshots.
- Rollback test evidence on staging (or documented owner-approved reason if rollback is tested only locally).
- Confirmation that no production, worker, scheduler, live task, or live approval was touched.

### Explicit owner approval checkpoint

**STOP:** Do not execute this plan until the owner explicitly approves, in writing, the staging database ID, exact migration scope, backup/restore point, validation window, and rollback procedure. Mission 197 does not execute this plan.
