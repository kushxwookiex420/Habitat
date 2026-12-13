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
| Migration | `0036_ax_task_recoveries.sql` (not executed) |

## Why a separate path

The legacy `POST /ax/v1/tasks/:id/claim` takes a blocked task with no mission check, creates a
lease, and increments attempts. Recovery must not do any of that. This path never calls `claim`,
`claim-next`, `claim-expected`, `completeTask`, or the sweeper. It performs one compare-and-set:

```sql
UPDATE habitat_ax_task_deliveries
SET state = 'completed', evidence = ?, updated_at = ?
WHERE delivery_id = ? AND state = 'blocked' AND attempts = 1
```

Attempts, lease owner, lease expiry, and queue state stay unchanged. A zero-row update refuses.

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
match. Only newest runs per allowlisted workflow count; every one must be completed and successful.
The stored evidence holds run ids, workflow paths, head SHA, conclusions and timestamps. Caller
input is never accepted as proof.

Policy: the second snapshot is authoritative for this decision. A run that appears after it does
not retroactively authorize recovery; a later failure is a separate incident. This narrows, but
does not eliminate, the verification-to-write window. The write is still guarded by the state and
attempts compare-and-set.

## Atomicity

There is no multi-statement D1 transaction. Safety comes from two database facts:

- `delivery_id` is the primary key of the recovery ledger, so one delivery has one recovery and
  one caller can win `approved -> pending`;
- the task update is a compare-and-set on `blocked` and `attempts = 1`.

A zero-row update is not treated as success. A pending row is refused for 5 minutes; after that a
crash-left pending row may be retried with the same approval. The task marker makes replay
deterministic.

## Mission advancement

Not performed. Recovery success and mission completion are separate decisions. The response says
`missionAdvanced: false` on every path.

## Rollback

```sql
DROP INDEX IF EXISTS habitat_ax_task_recoveries_status;
DROP TABLE IF EXISTS habitat_ax_task_recoveries;
```

Additive only. Tasks, missions, approvals, leases and audit rows are untouched.
