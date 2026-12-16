# Mission 095 — task evidence contract repair

Local-only repair of the Mission 093 recovery implementation. No migration, deployment, credential
action, live D1 access or live task operation occurred.

## Schema finding

Migration `0025_ax_task_deliveries.sql` creates `last_error` and no `evidence` column. Mission 093's
recovery storage selected and wrote `evidence`, so every recovery read failed with
`no such column: evidence` against the real schema.

Reproduction against a database built from `0011`, `0025` and the recovery ledger migration (`0036` historically, now `0041_ax_task_recoveries.sql`):

```
getTask ERROR: no such column: evidence
columns: delivery_id,source,github_delivery_id,actor_id,issue_number,kind,directive,state,attempts,lease_owner,lease_expires_at,mission_id,last_error,created_at,updated_at
```

Test `SCHEMA-01` keeps that exact statement as a regression and proves it still fails, while the
fixed `getTask` succeeds. No column was added and no migration was changed.

## Evidence contract

| Layer | Column | Reader |
|---|---|---|
| Task proof | `habitat_ax_task_deliveries.last_error` | `readTask` exposes JSON as `task.evidence` |
| Recovery ledger | `habitat_ax_task_recoveries.ci_evidence_json` | `getRecovery` |

Recovery writes this JSON object to `last_error` in the same compare-and-set that moves the task to
`completed`:

```json
{
  "source": "task-recovery",
  "priorEvidence": { "...": "parsed prior JSON, or null" },
  "priorEvidenceText": "exact prior last_error string, or null",
  "runs": [],
  "recovery": {}
}
```

`priorEvidenceText` is the byte-for-byte prior value, so no diagnostic or proof is lost. The shape is
documented in `docs/MISSION-091-TASK-RECOVERY.md`; it is not changed silently. Tests `SCHEMA-02`
and `RCV-35` prove prior preservation through the production `readTask`.

## Final CAS

The task update requires, in one statement:

- exact `delivery_id`, `state = 'blocked'`, `attempts = 1`;
- exact `mission_id`, `kind` and `directive`;
- eligible mission status (`planned`, `approved`, `running`);
- a `pending` recovery row whose approval is unexpired;
- no other active delivery.

Test `SCHEMA-03` changes each identity field during CI verification and proves every mismatch leaves
the task `blocked` with no completion.

## Crash behavior

A crash after the task compare-and-set but before ledger finalization leaves the task `completed`
with its proof and the ledger `pending`. The call reports `recovery_applied_ledger_pending`, never
success. Replay reads the task marker and finalizes the ledger. Test `SCHEMA-04`.

If the task update cannot persist evidence, nothing is completed: test `SCHEMA-05`. If the ledger
cannot be claimed, nothing is completed: test `SCHEMA-06`.

## OpenAPI

- The two recovery routes declare one `id` path parameter each.
- `missionId` and `commit` are optional and default to the pinned values; `attestation` and
  `approvalId` remain required where the code requires them.
- Approval replay is documented as `200`, with `201` for a new approval.
- `scripts/export-openapi.mjs` now rejects duplicate, unknown, missing or non-required path
  parameters. `openapi/ax-gateway.json` is regenerated and current.

## Rollback

`scripts/migration-rollback-check.mjs` now drops and recreates the recovery table and index
(`0041_ax_task_recoveries.sql`, historically `0036`) before the pre-0008 comparison. Direct run:
85 checks, 85 passed, 0 failed, exit 0.

## Limits

- Tests use `node:sqlite`, not live D1.
- Route tests need `express`, which is not installed in this environment; they were updated to the
  real migration schema but could not run here.
- D1 `RETURNING` shape, `CHECK` enforcement, constraint-error text and multi-writer HTTP behavior
  remain unverified.
