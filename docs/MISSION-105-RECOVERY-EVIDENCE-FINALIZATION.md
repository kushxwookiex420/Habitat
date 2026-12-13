# Mission 105 — recovery evidence and finalization integrity repair

Mission 104 found three reproducible gaps:

- M-1: the repository finalizer accepted any JSON string up to the evidence limit.
- M-2: applied replay did not recompute the prior-evidence digest or bind the approving owner.
- L-1: repository `release` and `fail` allowed an omitted approval ID.

This mission closes them locally. It adds no migration and no archive mechanism.

## M-1 — strict repository finalization

`finalize` now validates the complete document itself by calling the shared
`validatePersistedRecoveryEvidence`, the same validator the service uses. It does not trust service
validation.

Before the update, the repository:

1. reads the exact ledger row for `delivery_id` and `approval_id`;
2. requires status `pending`;
3. validates source, marker, approval, task, mission, commit, owner, prior digest and bytes, runs,
   run IDs and the 256 KiB limit;
4. performs one conditional update that also requires the row mission, commit, approved owner and a
   live expiry;
5. requires the task row to be `completed` with `last_error` exactly equal to the evidence string.

The last condition means a direct caller cannot create an applied ledger row while the task is
still blocked, and cannot store different evidence in the ledger and the task. A failed validation
returns its stable code; a zero-row update returns `recovery_ledger_update_failed`. Neither reports
success.

The service keeps its own validation. The repository now reuses the same function, so the two
validators cannot diverge.

## M-2 — applied replay attribution

`validatePersistedRecoveryEvidence` now also:

- requires `recovery.approvedBy` to equal the ledger row `approved_key_id`;
- when `priorEvidenceText` is null, requires the digest and byte count to be absent or null;
- when it is a string, recomputes SHA-256 over the exact UTF-8 bytes and recomputes the UTF-8 byte
  count, then requires an exact match with `priorEvidenceSha256` and `priorEvidenceBytes`;
- rejects a non-string, non-null prior value.

The text is never parsed, normalized or reserialized before hashing. A one-byte change, Unicode
composition change, CRLF/LF change, trailing whitespace, missing digest, wrong digest or wrong byte
count is refused with `recovery_evidence_prior_mismatch` (or `recovery_evidence_prior_malformed`).
A different owner is refused with `recovery_evidence_owner_mismatch`.

Every applied-state reader uses this validator: `appliedOutcome`, `reconcilePending`, the CAS-zero
reconciliation path and repository `finalize`.

## L-1 — mandatory approval IDs

`release` and `fail` now require `approvalId`:

- missing or empty → `recovery_approval_id_required`, no SQL;
- wrong ID → zero rows, `recovery_approval_mismatch`, no state change;
- correct ID → the intended transition.

Both statements include `approval_id` in the `WHERE` clause and use `RETURNING` to detect a
zero-row update. The service already passed the exact ID on every call; tests now cover the direct
repository calls.

## Caller inventory

`finalize` callers:

- `ax-task-recovery.mjs` `reconcilePending` (validated task evidence);
- `ax-task-recovery.mjs` CAS-zero reconciliation (validated task evidence);
- `ax-task-recovery.mjs` normal execution after the task CAS;
- tests.

`release` and `fail` callers:

- `ax-task-recovery.mjs` on every refusal, expiry and reconciliation path, always with
  `approvalId: row.approval_id`;
- tests.

No production caller omits the approval ID.

## Tests

`tests/ax-task-recovery.test.mjs` now has 135 tests. New tests:

- `M105-FIN-01`: arbitrary JSON, malformed JSON, wrong source, approval, task, mission, commit,
  owner, missing runs, duplicate runs, foreign run commit, wrong run IDs, wrong prior digest and
  oversized evidence all refuse; the ledger stays pending and the task stays blocked.
- `M105-FIN-02`: valid evidence still finalizes once after the task CAS; a second finalize refuses.
- `M105-FIN-03`: the finalizer refuses while the task is blocked, then succeeds after the CAS.
- `M105-FIN-04`: ledger evidence must equal the task proof.
- `M105-REPLAY-01`: prior text changes (one byte, combining characters, CRLF/LF, trailing space),
  wrong or missing digest and wrong byte count all refuse; the exact bytes replay.
- `M105-REPLAY-02`: source, approval, task, mission, commit, owner, run IDs, empty runs and
  duplicate runs all refuse.
- `M105-REPLAY-03`: applied replay uses the ledger proof, ignores later task edits, remains readable
  after approval expiry and refuses tampered ledger evidence.
- `M105-BIND-01/02`: `release` and `fail` require the exact approval ID and do not mutate on
  missing, empty or wrong IDs.
- `RCV-38`, `M101-RACE-03` and `M101-EXP-04` now use a valid, identity-bound evidence document and
  the real task-completed precondition. Their assertions were strengthened, not relaxed.

## Preserved guarantees

The Mission 103 timestamp contract, hour-24 rejection, injected storage clock, expiry checks,
`updated_at` fence, approval replacement, byte cap, identity checks, crash replay and concurrent
apply tests all pass unchanged. No SQL, clock or fence statement was edited in this mission.

## Limits

- Local Node SQLite only. Cloudflare D1 support for the added `last_error = ?` condition and the
  existing functions is not verified.
- HTTP route tests cannot load because `express` is not installed. The route still calls only
  `service.approve` and `service.apply`.
- Multi-instance concurrency is not tested.
- Archive proof remains unverified and unchanged. This mission does not create, sign or verify an
  archive, and archive-dependent recovery stays disabled.

## Status

Local implementation is ready for a fresh independent review. It is not staging-ready or
production-ready.
