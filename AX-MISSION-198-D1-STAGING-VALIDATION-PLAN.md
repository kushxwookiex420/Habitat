# AX / HABITAT — MISSION 198 D1 STAGING VALIDATION PLAN

**Status:** NOT EXECUTED. Owner-gated staging-only plan. No remote D1, staging, production, worker,
secret, or environment mutation was performed. Key names only; no secret values appear in this plan.

This plan validates migration `0044_ax_approval_recovery_event_integrity.sql` against the real staging
D1 database only after explicit written owner approval. Local isolated SQLite evidence in
`scripts/mission-198-d1-assurance.mjs` is a precondition, not proof of remote D1 behavior.

## 1. Required staging database and credentials (key names only)

- Database: the existing non-production Cloudflare D1 database bound to the staging database id
  variable. Production database id must be set and must differ.
- Required GitHub repository variables: `HABITAT_STAGING_D1_DATABASE_ID` (staging target),
  `HABITAT_D1_DATABASE_ID` (production id used only for exclusion), `CLOUDFLARE_ACCOUNT_ID`.
- Required GitHub repository secret: `HABITAT_D1_API_TOKEN` (injected by workflow; never printed).
- Local staging shell alternative: set `STAGING_D1_DATABASE_ID`, `PRODUCTION_D1_DATABASE_ID`,
  `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_D1_API_TOKEN`, and set `HABITAT_D1_DATABASE_ID` to the staging id
  for that shell only. Never write values to files, logs, commits, or chat.
- Existing workflow dispatch inputs for read-only verification: `database_id`, `mode=verify`,
  `confirm=nonprod`.
- Do not retrieve, print, echo, or attach credential values. Do not store tokens in the workspace.

## 2. Migration scope and tooling gap

- Required migration: apply only `0044_ax_approval_recovery_event_integrity.sql` after proving the
  target is at `0043_ax_approval_lifecycle_integrity.sql` and has no 0044 objects.
- The current `staging-migrate.yml` workflow is deliberately fixed to migrations 0034–0041 and
  `STAGING_MIGRATE_EXPECT` does not include 0042, 0043, or 0044. Do not use it to apply 0044 and do
  not assume it will apply 0044.
- Before any remote execution, the owner must explicitly approve either an exact single-file apply
  procedure or a separately reviewed workflow scope change for 0044. Changing CI workflow scope,
  branch protections, or secrets is outside Mission 198 authorization.
- Record the SHA-256 of migration 0044, the exact target database id (redacted in reports), the
  database name, and the approval message/window.

## 3. Preconditions and backup/export

1. Owner approves in writing: staging database id, exact 0044 migration file/hash, validation window,
   backup/restore point, and rollback/export procedure.
2. Confirm staging target equals the approved non-production id and differs from production before
   any network request.
3. Confirm no workers, task sweeper, Nexus runtime, schedulers, live tasks, live approvals, or
   revocations are active on staging during validation.
4. Take and verify a Cloudflare D1 backup/export or Time Travel restore point. Record the restore
   point timestamp/id and export byte size/checksum without printing secrets.
5. Export/read-only preflight counts for: missions, mission events, approval nonces, mission
   transitions, legacy mission outbox, and approval-bearing missions.
6. Do not proceed if any guard below fails; stop and report without mutation.

## 4. Read-only preflight queries

Run through an owner-approved read-only D1 path (for example `wrangler d1 execute ... --remote`
with SELECT-only commands) and save only redacted evidence.

```sql
SELECT type, name FROM sqlite_master
WHERE name IN (
  'habitat_ax_mission_intake_outbox',
  'habitat_ax_mission_approval_ids',
  'habitat_ax_mission_intake_outbox_mission',
  'habitat_ax_missions_insert_guard',
  'habitat_ax_missions_metadata_guard',
  'habitat_ax_missions_metadata_audit',
  'habitat_ax_missions_transition_guard',
  'habitat_ax_missions_transition_audit',
  'habitat_ax_missions_delete_guard',
  'habitat_ax_mission_transitions_insert_guard',
  'habitat_ax_mission_transitions_update_guard',
  'habitat_ax_mission_transitions_delete_guard',
  'habitat_ax_missions_approval_ids_insert',
  'habitat_ax_missions_approval_ids_update',
  'habitat_ax_mission_approval_ids_insert_guard',
  'habitat_ax_mission_intake_outbox_insert_guard',
  'habitat_ax_mission_intake_outbox_update_guard',
  'habitat_ax_mission_intake_outbox_delete_guard',
  'habitat_ax_mission_outbox_mirror_insert',
  'habitat_ax_mission_outbox_mirror_update',
  'habitat_ax_mission_outbox_mirror_delete'
)
ORDER BY type, name;

SELECT COUNT(*) AS missions FROM habitat_ax_missions;
SELECT COUNT(*) AS mission_events FROM habitat_ax_mission_events;
SELECT COUNT(*) AS approval_nonces FROM habitat_ax_approval_nonces;
SELECT COUNT(*) AS mission_transitions FROM habitat_ax_mission_transitions;
SELECT COUNT(*) AS legacy_outbox FROM habitat_ax_mission_outbox;

SELECT m.id, json_array_length(json_extract(m.record_json, '$.approvals')) AS approval_count
FROM habitat_ax_missions m
WHERE json_valid(m.record_json) = 1
  AND json_type(m.record_json, '$.approvals') = 'array'
ORDER BY m.id;

PRAGMA foreign_key_check;
```

Expected before 0044: the 0044-only tables, index, and 0044 triggers do not exist; 0043 trigger
definitions exist; production id is not the target; no live work is running.

## 5. Apply 0044 (only after separate explicit owner approval)

- Stop immediately before any write and request explicit owner confirmation again if any precondition
  or hash differs.
- Apply only the approved `0044_ax_approval_recovery_event_integrity.sql` through the owner-approved
  staging path; record command exit status and redacted output.
- Record the applied timestamp, file SHA-256, restore point timestamp/id, and schema object inventory.

## 6. Expected post-migration checks

```sql
SELECT type, name FROM sqlite_master WHERE name LIKE 'habitat_ax_%0044%' OR name IN (
  'habitat_ax_mission_intake_outbox', 'habitat_ax_mission_approval_ids'
) ORDER BY type, name;

SELECT COUNT(*) AS approval_ids FROM habitat_ax_mission_approval_ids;
SELECT COUNT(*) AS intake_outbox FROM habitat_ax_mission_intake_outbox;
SELECT COUNT(*) AS intake_legacy_unbound FROM habitat_ax_mission_intake_outbox
WHERE payload_digest = 'legacy-unbound';
SELECT COUNT(*) AS outbox_without_canonical_row
FROM habitat_ax_mission_outbox o
LEFT JOIN habitat_ax_mission_intake_outbox i ON i.operation_id = o.operation_id
WHERE i.operation_id IS NULL;
PRAGMA foreign_key_check;
```

Expected:

- Both 0044 tables and `habitat_ax_mission_intake_outbox_mission` index exist; all 0044 guard and
  mirror triggers exist.
- Pre-existing mission, event, nonce, transition, and legacy outbox row counts are unchanged from
  preflight.
- Approval id count equals the distinct approval ids in mission records (including legacy backfill).
- Intake outbox contains every legacy outbox operation; legacy rows have `payload_digest =
  'legacy-unbound'` and application-created rows have a 64-hex digest.
- `PRAGMA foreign_key_check` returns no rows.
- Reapplying 0044 is allowed only as an owner-approved idempotency probe; confirm row counts and
  canonical digests are unchanged. Do not create test missions in staging; use read-only probes or a
  separately owner-approved disposable staging fixture.

## 7. Fault-injection / concurrency validation (staging only, explicit approval required)

Do not run live task, approval, revocation, worker, or sweeper operations. If owner approves bounded
staging probes, use synthetic records only and record output:

1. Ambiguous approval commit: simulate transport/readback loss after mission update; verify retry of
   the exact same signature returns the committed outcome, no second event/nonce/ledger row, and no
   secret evidence in the response.
2. Pending same-process retry: simulate crash after nonce + pending transition; retry exact signature
   in the same runtime; verify resume, and verify a different signature/nonce is fenced.
3. Claim delivery timeout after commit: simulate transport loss after delivery update; retry same
   worker verifies same receipt/lease token/fencing generation and one lifecycle row; another worker
   cannot claim.
4. Expired lease and stale generation: expire a synthetic lease, recover, and verify stale worker
   completion/progress is refused with no duplicate completion event.
5. Concurrent duplicate decisions/claims: verify one durable winner and idempotent replay for the
   exact same operation.
6. D1-specific SQL/transaction behavior: confirm each migration statement's error behavior and
   trigger rejection codes match local evidence; do not infer D1 parity from local SQLite alone.

## 8. Rollback and recovery procedure (owner approval required)

**Do not silently drop 0044 recovery tables.** Export both tables before any rollback:

```sql
SELECT mission_id, approval_id, created_at
FROM habitat_ax_mission_approval_ids ORDER BY mission_id, approval_id;

SELECT operation_id, mission_id, event_type, payload_json, payload_digest, state, created_at, emitted_at
FROM habitat_ax_mission_intake_outbox ORDER BY operation_id;
```

Store the export (including checksum) in owner-controlled backup storage outside the database.

Preferred recovery: restore from the verified staging backup/restore point taken before migration.
If an explicit 0044-only rollback is separately approved instead:

1. Stop runtime writes.
2. Re-verify the 0044 export is complete and stored.
3. Drop every 0044-created and 0044-replaced trigger listed in the migration 0044 header (the corrected
   header includes the five replaced triggers omitted by the original M197 list).
4. Drop index `habitat_ax_mission_intake_outbox_mission` and tables
   `habitat_ax_mission_intake_outbox`, `habitat_ax_mission_approval_ids`.
5. Re-apply 0043 to restore exact 0043 trigger definitions.
6. Verify mission/event/nonce/transition/legacy outbox counts and rows are unchanged.
7. Re-apply 0044 under owner approval.
8. Approval ids are backfilled from mission records, but canonical intake outbox `payload_digest` and
   emitted-state provenance are downgraded to `legacy-unbound` by re-application alone. Restore the
   exported canonical rows through a controlled maintenance import that temporarily suspends only the
   0044 outbox/approval-id guards, then re-applies 0044 so all guards and mirror triggers are active.
   Verify the restored export checksum matches the pre-rollback export.
9. Re-run post-migration checks and `PRAGMA foreign_key_check`.

Local rehearsal of this export/rollback/restore procedure is automated by
`npm run migrations:assurance` (`scripts/mission-198-d1-assurance.mjs`). Remote staging rollback has
not been executed and requires separate explicit owner approval.

## 9. Evidence required for acceptance

- Owner approval record for staging database id, exact 0044 scope/hash, restore point, window, and
  rollback plan.
- Migration 0044 file SHA-256 and applied timestamp.
- Pre/post schema object lists, row count comparison, foreign key check, and outbox canonical row
  counts (redacted).
- Fault-injection/concurrency probe outputs with request ids/timestamps if approved.
- Backup/restore point id/timestamp and rollback rehearsal/result.
- Confirmation that production, workers, scheduler, Nexus runtime, live approvals/tasks, secrets,
  environment variables, and spending were untouched.

**STOP:** No remote mutation may start without separate explicit written owner approval. Mission 198
does not execute this plan.
