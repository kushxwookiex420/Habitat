# Mission 101 — recovery authorization race and fail-closed state remediation

Mission 100 found five medium gaps in the Mission 099 recovery implementation. This mission closes
the ones that can be closed locally, adds deterministic regression tests, and documents the owner
decisions that remain.

Base: `9d8c2248c43a8d7042deb5e6ec73426ccf61cf3d` plus the audited Mission 099 working tree
(fingerprint `7b5c883b1e05b937aed562ea2bcf161f96109dd7a8d5e856ae627777fa558362`).

## Approval binding

`claimExecution`, `completeTask` and `finalize` now take the exact `approval_id` that the service
validated and require it in the conditional statement:

- `claimExecution`: `WHERE delivery_id = ? AND approval_id = ? AND status = 'approved' AND <live>`.
- `completeTask`: the recovery-row `EXISTS` subquery also matches `approval_id`.
- `finalize`: `WHERE delivery_id = ? AND approval_id = ? AND status = 'pending' AND <live>`.

If the approval is replaced between the service read and the claim, the claim cannot match. The
service then re-reads the row and refuses with `recovery_approval_changed`. The replacement row is
never failed, released or overwritten by that call. The CAS-zero path applies the same check before
it validates evidence or finalizes.

## One timestamp contract

Owner approval expiry, the pending fence and the task lease use one contract:

`YYYY-MM-DDTHH:MM:SS.sssZ`, exactly three fractional digits, UTC, and the value must round-trip
through `Date` so impossible dates are rejected. Numeric strings, Julian day values, `now`,
whitespace padding, timezone offsets, date-only values and sub-millisecond fractions are refused.

The SQL side uses the same shape:

```
length(col) = 24
AND col GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
AND substr(col, 6, 2) BETWEEN '01' AND '12'
AND substr(col, 9, 2) BETWEEN '01' AND '31'
AND substr(col, 12, 2) BETWEEN '00' AND '23'
AND substr(col, 15, 2) BETWEEN '00' AND '59'
AND substr(col, 18, 2) BETWEEN '00' AND '59'
AND strftime('%Y-%m-%dT%H:%M:%fZ', col) = col
AND julianday(col) > julianday(?)
```

`GLOB` rejects keyword, numeric, padded and sub-millisecond values. The explicit field ranges reject
hour 24 and out-of-range minutes and seconds; SQLite otherwise echoes `24:00:00.000Z` from `strftime`
and reads it as the next day. `strftime` equality rejects impossible dates such as 30 February.
`julianday` then compares the instant. `replaceStale` uses `<=` plus the same shape, so a malformed
expiry is never replaced. Mission 103 added the field ranges and the write-boundary checks, because
the Mission 102 audit reproduced the hour-24 difference.

Direct repository callers can no longer bypass expiry: `claimExecution`, `completeTask` and
`finalize` fail closed when the stored value is not canonical or is not live.

## Pending fence

A pending row may be retried only when `updated_at` is a valid canonical instant older than five
minutes. A missing, null, empty, whitespace or malformed value returns
`recovery_pending_timestamp_invalid` and leaves the row unchanged. It is never treated as stale,
and there is no `approved_at` fallback; Mission 103 removed that fallback because an empty
`updated_at` plus a stale `approved_at` could skip the fence. A valid stale row still retries. The
exact five-minute boundary retries.

## Evidence size and prior evidence

The 256 KiB (`262_144` byte) limit is unchanged and is measured in serialized UTF-8 bytes.

The composed evidence now stores the prior task value once:

- `priorEvidenceText` — the exact prior bytes;
- `priorEvidenceSha256` — SHA-256 of those bytes;
- `priorEvidenceBytes` — UTF-8 byte count.

The parsed `priorEvidence` object is no longer duplicated. The text is the source of truth, so a
JSON prior value no longer consumes headroom twice.

An oversized prior value still refuses with `recovery_evidence_too_large` and reports
`limitBytes` and `priorEvidenceBytes`. No value is truncated or overwritten, and the ledger returns
to `approved` with that failure code.

### Owner-approved procedure for an oversized prior value

No safe automatic path exists, because the task table has one free-text column and the new evidence
must overwrite it. The supported procedure is explicit and auditable, and it happens outside this
API under owner authority:

1. Export the exact `habitat_ax_task_deliveries.last_error` value for the pinned delivery. Record
   its SHA-256, UTF-8 byte count, delivery id, operator, timestamp and change reference.
2. Verify the export hash and length against the live value before any change.
3. In an owner-authorized D1 operation, replace the task value with a bounded tombstone. Mission 103
   defines and tests the exact builder (`buildArchiveTombstone`): it adds `deliveryId`, `missionId`,
   `commit` and a recomputable `archiveStatement` to the hash, byte count, archive time, owner and
   reason. The recovery service refuses to approve or execute over a tombstone with a changed
   field, task, mission or commit. See `docs/MISSION-103-RECOVERY-CONTRACT-CLOSURE.md`.
4. Record the approval id, tombstone hash and archive location in the change record.
5. Issue a fresh owner approval only after the old approval is expired or failed, then apply.

The new evidence keeps the tombstone in `priorEvidenceText` and its hash and byte count, so the
replacement is attributable. The original bytes live in the archived export, not in the task row.
This procedure is tested in `M101-SIZE-13` with the Mission 103 builder.

## Interrupted task CAS and finalization

If the task CAS succeeds and finalization fails, the service still returns
`recovery_applied_ledger_pending`, never success. The task keeps the evidence, attempts stay at 1,
and the ledger stays `pending`. A replay before the approval expires validates the persisted
evidence and finalizes. A replay after expiry marks the ledger `failed` and refuses; the task
evidence is preserved for owner diagnosis. No path repeats the task completion.

## Adjacent findings

- `finalize` clears `failure_code` on success.
- The gateway failure detail now includes `limitBytes` and `priorEvidenceBytes` when present.
- A malformed `lease_expires_at` is refused as `recovery_lease_timestamp_invalid`; an empty or null
  lease means no lease.
- An applied replay revalidates the stored evidence before returning it.
- An expired `pending` row still needs two calls: `apply` moves it to `failed`, then `approve` can
  replace it. This is deliberate; replacing a pending row in one call would race an in-flight
  execution.
- The `approve` replay branch for an applied row remains as defense in depth. Preconditions require
  a blocked task, so it is not reachable after a normal success.

## Tests

`tests/ax-task-recovery.test.mjs` adds M101-RACE-01 to -05, M101-EXP-01 to -05, M101-FENCE-01 to -04,
M101-SIZE-10 to -13, M101-FINAL-01 to -03 and M101-F-01 to -05. They use the real migration schema
and the real repository and service unless a test says otherwise.

## Limits

- Node SQLite behaviour is verified by tests. SQL behaviour is visible in the statements.
- Cloudflare D1 support for `GLOB`, `strftime` and `julianday` is not verified. No D1 access was
  authorized. If D1 rejects a function, the statement fails and recovery refuses; that is
  unavailability, not an unsafe apply. This expectation is not proof.
- Express route tests remain unavailable because `express` is not installed.
- Multi-instance concurrency was not tested against D1.
