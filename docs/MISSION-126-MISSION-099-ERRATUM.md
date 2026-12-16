# Mission 126 — erratum for Mission 099: which path checks expiry first

**Additive clarification. This document does not replace, edit, shorten or reformat
`docs/MISSION-099-RECOVERY-BOUNDARY-HARDENING.md`. That file is preserved unchanged.**

## Why this erratum exists

The Mission 125 audit recorded finding F2. One bullet in Mission 099 says:

> The approved execution path and the CAS-zero path ask whether this approval's completion already
> committed before they apply `expired(row)`.

That sentence is not correct for the approved execution path. The code checks expiry first on an
approved row. This erratum states the behavior of the code that is on branch
`mission/124-post-audit-maintenance` at commit `8541e34b`.

## Order of decisions in `apply`

`apply` reads the recovery ledger row, then chooses by row status:

1. `failed` — refusal with the stored failure code.
2. `pending` — the reconciliation path. It reads and validates the task before any expiry
   decision.
3. `approved` — the expiry check comes first:
   `if (expired(row)) return refuse("recovery_approval_expired");`
   No task read, precondition check, claim, evidence build, task write or ledger reconciliation
   happens before this refusal.
4. live `approved` — preconditions, claim, evidence build and the task compare-and-set.

## The pending reconciliation path

`reconcilePending` reads the task and the recovery marker from the task's `last_error` before it
compares anything with the approval expiry. When all of these are true, it finalizes the ledger:

- the task state is `completed`;
- the marker names this exact approval;
- `validatePersistedRecoveryEvidence` accepts the exact stored evidence for this ledger row,
  task, mission, pinned commit, owner and run set.

It then calls `finalizeReconciled`. That statement has no expiry predicate. It binds the pending
row, the delivery, the approval, the mission, the commit, the approved owner and the identical
completed-task evidence. It records a completion that already committed before the approval
expired. It cannot create a completion, claim the task, change attempts, create a lease, requeue or
advance the mission.

When no committed completion exists for this approval, the approval is the authorization again,
and an expired approval is refused on that path.

## The CAS-zero path

After a refused task compare-and-set, `execute` re-reads the task and the ledger row. A committed
completion with valid evidence goes to `finalizeReconciled` even after expiry. Otherwise an
expired row is refused with `recovery_approval_expired`. This is the same restricted reconciliation
write, not a task write.

## Summary table

| Ledger row | First decision | Can write the task? | Can finalize a committed completion? |
| --- | --- | --- | --- |
| `approved`, expired | expiry | no | no |
| `approved`, live | expiry, then preconditions and claim | yes, through `completeTask` | not needed; it executes |
| `pending` | task read and evidence validation | no | yes, when the evidence is exact |
| `approved`, CAS refused and task completed | task read and evidence validation | no | yes, when the evidence is exact |
| `approved`, CAS refused and task not completed | expiry | no | no |

## Statements to keep in view

- The pending reconciliation path reads and validates the completed task before expiry handling.
- That path can finalize a previously committed completion through the restricted reconciliation
  path.
- The approved execution path checks expiry first.
- An expired approved row returns an expiry refusal, even when a completed task exists.
- An expired approved row does not authorize a task write and does not authorize reconciliation.
- Expiry never authorizes a task write.

## What this erratum does not change

Every other statement in Mission 099 stays correct. That includes the single expiry helper
contract, the `julianday` SQL predicates, the 256 KiB evidence boundary, the fail-closed rules and
the test inventory. Mission 099 remains the primary document. Read this erratum together with it,
not instead of it.

Mission 125 probe X3 recorded the behavior directly: an expired `approved` row with a completed
task returned `recovery_approval_expired`.
