# Mission 097 — replay evidence integrity

Mission 096 found three ways that replay reconciliation could finalize the recovery ledger from
weak evidence:

1. a marker that named only the matching approval id,
2. a marker with a foreign task id, mission id and commit and empty runs,
3. a pending ledger row whose approval expired before the replay.

All three are now refused.

## What changed

`ax-task-recovery.mjs`

- New `validatePersistedRecoveryEvidence`. Before a replay may finalize a ledger, it checks the
  durable task value for:
  - `source === "task-recovery"`;
  - a `recovery` object;
  - `recovery.approvalId` equal to the ledger approval;
  - `recovery.taskId` equal to the pinned task and the ledger delivery id;
  - `recovery.missionId` equal to the pinned mission and the ledger mission;
  - `recovery.commit` equal to the pinned commit and the ledger commit;
  - a nonempty `runs` array that passes `strictSnapshot`, the same strict CI validator used by
    initial execution (workflow allowlist, unique run ids and paths, exact commit, completed and
    successful runs, valid times, both required workflows);
  - `recovery.runIds` consistent with the validated runs.

  There is no second CI validator.

- `reconcilePending` reads the task before it decides anything. When the task is `completed` and its
  durable marker names this exact approval, it validates the full evidence snapshot and finalizes
  the ledger through `finalizeReconciled`. That statement keeps every identity and evidence binding
  and drops only the expiry predicate: the task compare-and-set already committed while the approval
  was live, so this records a fact and cannot authorize a completion.

- Without such a completion, an expired approval is marked `failed` and never becomes `applied`.
  A marker that names another approval, or that is incomplete, is not a completion for this row.

- The CAS-zero path uses the same order: a completion that committed for this approval reconciles
  first, and only when no completion exists does the expiry check fail closed.

- Invalid evidence marks the ledger row `failed` with the exact refusal code. The ledger is never
  marked `applied`, the task row is never rewritten, and the task's existing evidence stays
  byte-for-byte intact for diagnosis.

The two-stage completion contract is unchanged: the task CAS writes verified evidence first, then
the ledger finalizes. A finalization failure still returns `recovery_applied_ledger_pending`, never
success, and a later replay is idempotent.

## Tests

`tests/ax-task-recovery.test.mjs` adds RPL-01 to RPL-21. They use the real migration-created SQLite
schema (0011, 0025, and 0036..0041; the recovery migration was historically `0036` and is now
`0041_ax_task_recoveries.sql`) and cover the three Mission 096 counterexamples, every malformed or
inconsistent evidence case, both reconciliation paths, expiry during CI, repeated finalization
failure, and replay with another owner key. RCV-34's fixture now writes a complete valid marker so
it still tests a finalization failure rather than an invalid marker.

Route tests that need Express cannot run in this environment.
