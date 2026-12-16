# Mission 099 — recovery authorization and evidence-boundary hardening

Mission 098 found two remaining gaps:

1. A malformed approval expiry could pass the normal execution path, because `Date.parse` returned
   `NaN` and the SQL predicate compared text lexically.
2. Recovery evidence had no size boundary, so a very large proof could be written to the task and
   the ledger without any storage check.

Both are now closed, with no migration.

## Approval expiry

`ax-task-recovery.mjs` now exports two helpers:

- `approvalExpiryMs(value)` returns the parsed instant, or `null` for a missing, empty,
  whitespace-only or unparseable value.
- `approvalExpired(value, nowMs)` treats `null` as expired and compares `<=` the current time.

Every expiry decision uses this one helper:

- `approve` refuses to replace an approved row whose expiry is unreadable. It never repairs or
  extends it. A readable past ISO value is still replaceable, as before.
- The approved execution path and the CAS-zero path ask whether this approval's completion already
  committed before they apply `expired(row)`. A committed completion is finalized by
  `finalizeReconciled`, which has no expiry predicate; every other path still fails closed on
  `expired(row)`. Expiry never authorizes a task write.
- The CAS-zero path re-reads the ledger row before deciding, so the decision uses the value the
  conditional updates actually saw.
- If `claimExecution` refuses, the service re-reads the row and reports
  `recovery_approval_expired` when the expiry is no longer usable.

The SQL predicates in `d1-task-recovery-repository.mjs` now compare parsed instants with
`julianday(...)` instead of text. Live approvals use `julianday(column) > julianday(?)`.
`replaceStale` uses `julianday(column) <= julianday(?)`, because it must match a readable expired
approval, not a live one.

- `claimExecution` (`>`)
- `completeTask` (`>` in the pending, unexpired approval guard)
- `finalize` (`>`; a pending row whose approval has expired cannot be applied)
- `replaceStale` (`<=`)

`julianday` returns `NULL` for an unparseable timestamp, so the comparison is `NULL` and the row is
not matched. That fails closed instead of relying on lexical order. `finalize` also re-checks
expiry, which closes the gap between the task CAS and ledger finalization.

## Evidence size

`RECOVERY_EVIDENCE_MAX_BYTES = 262_144` (256 KiB). The same limit already exists for artifacts and
MCP bodies in this repository, and it leaves headroom below SQLite/D1 row limits. Evidence is
persisted twice (`last_error` on the task and `ci_evidence_json` in the ledger), so the smaller of
the two boundaries governs.

`recoveryEvidenceBytes(value)` measures serialized UTF-8 bytes with `TextEncoder`. Character count
is never used.

The limit is enforced in three places:

- `execute`, after building the evidence and before the task CAS. It serializes once and refuses
  `recovery_evidence_too_large` (or `recovery_evidence_unserializable`) before any durable write.
  The ledger returns to `approved` with the failure code, and the task is untouched.
- `validatePersistedRecoveryEvidence`, before parsing and before replay finalization. Replay cannot
  bypass the limit.
- The repository's `completeTask` and `finalize`, as defense in depth for any direct caller. A
  null or non-string evidence value is refused, never stored.

Evidence is never truncated. A refused value leaves the task's existing bytes exactly as they were.
The refusal code is stable and carries no storage detail; the service response also reports
`limitBytes`.

## Tests

`tests/ax-task-recovery.test.mjs` adds EXP-01 to EXP-09 and SIZE-01 to SIZE-09:

- expiry: live, exactly at expiry, past, missing, null, empty, whitespace, invalid text, invalid
  year/date, and malformed values during the claim, task CAS, pending reconciliation and ledger
  finalization; plus re-approval of a malformed row.
- size: small, exactly 256 KiB, one byte over, multibyte UTF-8 where the character count is under
  the limit but the byte count is over, large run metadata, valid large snapshots, malformed JSON,
  serialization failure, oversized evidence during execution and replay, and direct repository
  writes.
- regression: all Mission 096 counterexamples, crash after the task CAS, repeated finalization
  failure and replay, wrong owner key, concurrent replay, one task completion and unchanged
  attempts.

RCV-38's fixture now uses a real ISO expiry instead of the placeholder `t2`; the new SQL correctly
rejects placeholder text. No assertion was removed or relaxed.

Route tests that need Express cannot run in this environment.
