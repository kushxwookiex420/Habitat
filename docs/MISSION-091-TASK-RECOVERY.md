# Mission 091 — dedicated task recovery

This document describes the reviewable implementation only. Nothing here has been executed
against a database, deployed, or used on a live task.

## Scope

Two routes, one new scope, one additive migration.

| Item | Value |
|---|---|
| Task | `tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810` |
| Mission | `msn_18f69f41d544628896237746` |
| Commit | `2b032217b2ee876413ba904813112746567339a8` |
| Scope | `tasks:recover` |
| Migration | `0041_ax_task_recoveries.sql` (reworked in Mission 185 from PR #313's proposed `0036_ax_task_recoveries.sql`; not executed) |

## Why a separate path

The legacy `POST /ax/v1/tasks/:id/claim` takes a blocked task with no mission check, creates a
lease, and increments attempts. Recovery must not do any of that. This path never calls `claim`,
`claim-next`, `claim-expected`, `completeTask`, or the sweeper. It performs one compare-and-set:

```sql
UPDATE habitat_ax_task_deliveries
SET state = 'completed', evidence = ?, updated_at = ?
WHERE delivery_id = ? AND state = 'blocked' AND attempts = 1
  AND EXISTS (SELECT 1 FROM habitat_ax_missions
              WHERE id = ? AND status IN ('planned','approved','running'))
  AND EXISTS (SELECT 1 FROM habitat_ax_task_recoveries
              WHERE delivery_id = ? AND status = 'pending' AND approval_expires_at > ?)
  AND NOT EXISTS (SELECT 1 FROM habitat_ax_task_deliveries
                  WHERE delivery_id <> ? AND state IN ('prepared','queued','acknowledged','dispatched','running','blocked'))
```

Mission eligibility, approval validity and single-active-work are checked in the same statement as
the task move. A mission cancelled during CI, an approval that expires during CI, or a new active
delivery causes a zero-row refusal. Attempts, lease owner, lease expiry, and queue state stay
unchanged.

## Owner authorization

Authorization has two durable parts:

1. A recovery approval row in `habitat_ax_task_recoveries` for the exact task, mission, commit,
   owner key, nonce and expiry. An empty mission approvals list is not used and is not
   authorization.
2. A fresh HMAC owner attestation on every call. The attestation covers the exact statement:
   - approve: `task-recovery:v1:approve:<task>:<mission>:<commit>`
   - apply: `task-recovery:v1:apply:<task>:<mission>:<commit>:<approvalId>`

The attestation nonce is consumed in the shared `habitat_ax_gateway_nonces` table, so a replay
fails on any instance, not only in process memory.

The established owner scheme signs with an owner key id and nonce. It has no separate device field,
so the ledger records `approved_key_id` and `applied_key_id`. That is the cryptographic owner
identity; a human or device label is not stored by this scheme and is not invented here.

### Provision the recovery client

The client holds only `tasks:recover`. The token is printed once to stdout; pipe it into the owner
secret store. It is never written to a file or a log.

```bash
node scripts/ax-gateway-client.mjs provision-recovery \
  --confirm owner-approved-staging-recovery-client \
  | gh secret set HABITAT_STAGING_RECOVERY_TOKEN
```

Existing task-worker, mission and read clients cannot gain `tasks:recover`: the provisioning
commands accept exact scope sets only.

### Sign one attestation

On the owner-controlled machine, with `HABITAT_OWNER_ATTESTATION_KEY` set:

```bash
node scripts/ax-recovery-sign.mjs --operation approve
# then, after the approval id is known
node scripts/ax-recovery-sign.mjs --operation apply --approval rcv_...
```

The output holds the statement and the single-use attestation, not the key. Each output works for
one call.

## Route contract

Both routes need a gateway client token with `tasks:recover`, plus `x-ax-timestamp` and
`x-ax-nonce` as for every gateway POST.

### `POST /ax/v1/tasks/:id/recovery/approval`

Body:

```json
{
  "missionId": "msn_18f69f41d544628896237746",
  "commit": "2b032217b2ee876413ba904813112746567339a8",
  "attestation": { "v": 1, "keyId": "owner-1", "issuedAt": "...", "nonce": "...", "mac": "..." }
}
```

Returns `201` with `approvalId`, `expiresAt`, `missionAdvanced: false`. Refuses `409` if any
precondition fails, `403` for a bad or replayed attestation, `503` if the ledger table is absent.

### `POST /ax/v1/tasks/:id/recovery`

Body adds `approvalId` and an apply attestation. Returns `200` with `status: "applied"`, the CI
evidence, `attemptsChanged: 0`, `leaseChanged: false`, `requeued: false`, `missionAdvanced: false`.
A replay returns `replay: true` and the stored outcome. A crash between the task update and the
ledger update is reconciled by reading the task's recovery marker.

## Preconditions

All must hold before any write:

- exact pinned task, mission and commit;
- kind `ci.status`, directive with the pinned commit;
- state `blocked`, attempts exactly `1`, no live lease;
- mission `planned`, `approved` or `running`;
- mission plan has exactly one external `delivery` task, not completed;
- no other active delivery;
- a durable, unexpired approval for this exact identity;
- no applied recovery for this delivery.

## CI evidence

The existing server-side `ciVerifier` is called twice with `captureRuns: true`. Both snapshots must
pass the same strict check and match exactly. The check refuses an empty array, a missing run id, a
workflow outside the allowlist, a head SHA other than the pinned commit, a non-terminal run, a
non-success conclusion, a missing timestamp, a duplicate id or path, and a snapshot missing either
required workflow (`ax-pr-checks.yml`, `test_runner.yml`). `build.yml` is optional, but if present
it must also pass. The stored evidence holds run ids, workflow paths, head SHA, conclusions and
timestamps. Caller input is never accepted as proof.

Policy: the second snapshot is authoritative for this decision. A run that appears after it does
not retroactively authorize recovery; a later failure is a separate incident. This narrows, but
does not eliminate, the verification-to-write window. The write is still guarded by the task state,
attempts, mission status, ledger state and approval expiry in one final compare-and-set.

## Atomicity

There is no multi-statement D1 transaction. Safety comes from two database facts:

- `delivery_id` is the primary key of the recovery ledger, so one delivery has one recovery and
  one caller can win `approved -> pending`;
- the task update is a compare-and-set on `blocked` and `attempts = 1`.

A zero-row update is not treated as success. A pending row is refused for 5 minutes; after that a
crash-left pending row may be retried with the same approval, and only while that approval is
unexpired. Expiry is also enforced in the final task predicate, so an approval that expires during
CI cannot authorize completion. The task marker makes replay deterministic.

The ledger is finalized only from `pending`. A failed finalization is reported as a pending ledger,
never as `applied`.

## Evidence contract

The task table from migration 0025 has no `evidence` column. Its one free-text field is `last_error`,
and `readTask` exposes a completed task's JSON value there as `task.evidence`. Recovery writes its
proof to `last_error` in the same compare-and-set that moves the task to `completed`.

The proof keeps any prior value, exactly:

- `priorEvidenceText` is the byte-for-byte prior `last_error` string, or `null`;
- `priorEvidence` is that value parsed when it was a JSON object, or `null`;
- `runs` and `recovery` hold the verified CI snapshot and the approval identity.

Recovery never writes to a nonexistent column and never drops another writer's proof or diagnostic.
Tests `SCHEMA-01` and `SCHEMA-02` build the database from the real migration files and read the
result through the production `readTask`.

## OpenAPI

Both routes are documented in `OPENAPI` and in the committed `openapi/ax-gateway.json`, including
the `tasks:recover` scope, request fields, attestation requirements, success and refusal responses.

## Owner decisions still open

- **Device identity:** the HMAC scheme has an owner key id, not a device id. The ledger records the
  key id and does not claim device-level separation. Dual control and a device binding need an
  owner decision.
- **Recovery client expiry:** `provision-recovery` does not set an expiry. Revocation is the only
  stop. A mandatory expiry needs an owner policy decision.

## Mission advancement

Not performed. Recovery success and mission completion are separate decisions. The response says
`missionAdvanced: false` on every path.

## Rollback

```sql
DROP INDEX IF EXISTS habitat_ax_task_recoveries_status;
DROP TABLE IF EXISTS habitat_ax_task_recoveries;
```

Additive only. Tasks, missions, approvals, leases and audit rows are untouched.
