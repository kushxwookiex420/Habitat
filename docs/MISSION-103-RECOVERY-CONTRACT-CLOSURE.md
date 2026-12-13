# Mission 103 — recovery contract closure

Mission 102 independently reproduced five remaining gaps in the Mission 101 recovery work:

- SQL accepted `24:00:00.000Z` while JavaScript rejected it.
- Direct insertion and replacement could write a malformed approval expiry.
- A caller-supplied `at` decided expiry in the repository.
- An empty `updated_at` fell back to a stale `approved_at` and skipped the pending fence.
- The oversized-prior archive procedure had no identity or statement binding.

This mission closes them locally. It adds no migration, no live D1 access and no archive execution.

## One timestamp contract

`recoveryTimestampMs` is the only JavaScript validator: exactly `YYYY-MM-DDTHH:MM:SS.sssZ`, a real
calendar instant, exactly three fractional digits, UTC `Z`. Hour 24, hour/minute/second overflow,
impossible dates, offsets, padded text, `now`, Julian numbers and sub-millisecond fractions are all
`null`.

The SQL predicate mirrors it with five parts:

1. `length(col) = 24` and the canonical `GLOB`.
2. `substr` ranges for month `01..12`, day `01..31`, hour `00..23`, minute `00..59`, second `00..59`.
3. `strftime('%Y-%m-%dT%H:%M:%fZ', col) = col`, which rejects impossible dates.
4. `julianday(col)` for the instant comparison.
5. The same predicate inside `claimExecution`, `completeTask`, `finalize`, `replaceStale` and the
   service's `expired()` decisions.

Hour 24 needed the explicit range: SQLite normalizes `24:00:00.000Z` to the next day and
`strftime` echoes the input, so `GLOB`, `strftime` equality and `julianday` alone accept it.

Write boundaries validate too: `insertApproval` and `replaceStale` refuse
`recovery_approval_timestamp_invalid` unless both `approved_at` and `approval_expires_at` are
canonical. A direct caller cannot install a row the read paths would later refuse.

### Verified locally with Node SQLite

`M103-PARITY-01..04`, `M103-INSERT-01`, `M103-REPLACE-01`: hour 24, `23:59:59.999Z`, leap days
2028/2027, 30 February, months 00/13, days 00/32, minutes 60, seconds 60, years 2026/2027,
fractions `.000/.123/.999` accepted and `.1/.12/.1234/.000500` refused, in both layers.

### Inferred, not verified on D1

That Cloudflare D1 supports `GLOB`, `substr`, `strftime`, `julianday` and `RETURNING` in these
statements. No D1 access was authorized. If D1 rejects a function the statement fails and recovery
refuses; that is unavailability, not an unsafe apply.

## Trusted clock

`createD1TaskRecoveryStorage({ query, now = () => Date.now() })` has one clock. Every repository
method computes its own `at` from `now()` and ignores the caller's `at`. The service still passes
`at` for signature compatibility; it has no effect on an expiry decision.

Tests inject a fixed `now`. `M103-CLOCK-01` passes a past `at`, a malformed `at`, `now` and
`undefined` against an expired row: every claim refuses and the row stays `approved`. It then makes
the row live and passes a future `at`: the claim succeeds, so the outcome follows stored state and
the injected clock, never the caller's value.

## Pending fence

`reconcilePending` uses only `row.updated_at`:

- Missing, null, empty, whitespace or malformed → `recovery_pending_timestamp_invalid`, row unchanged.
- Recent → `recovery_in_progress`.
- Older than `RECOVERY_PENDING_STALE_MS` → retry through the same approval.

There is no `approved_at` fallback. `M103-FENCE-05` sets `updated_at` to empty and `approved_at` to
an old valid instant: the fence still refuses. `M101-FENCE-02..04` keep the stale, recent and exact
five-minute cases.

## Archive authorization

`buildArchiveTombstone` produces a deterministic, bounded tombstone:

```
source             "task-recovery-prior-archive:v1"
deliveryId         the exact task
missionId          the exact mission
commit             the exact commit
archivedSha256     SHA-256 of the exact original string, UTF-8
archivedBytes      UTF-8 byte count of that string
archivedAt         canonical instant
approvedBy         owner key id
reason             bounded text
archiveStatement   "task-recovery:v1:archive:<all fields above>"
```

The digest is computed with `createHash("sha256").update(text, "utf8")` on the original string,
never on parsed or normalized JSON. A 300 KB original produces a tombstone under 4 KB, so the
task's 256 KiB boundary is restored without truncation.

`approve` validates a tombstone before issuing an approval; `execute` revalidates it before the task
CAS. A changed hash, byte count, time, reason, delivery, mission, commit or statement is refused with
`recovery_prior_archive_invalid`, `recovery_prior_archive_identity_mismatch` or
`recovery_prior_archive_statement_mismatch`. A malformed JSON value is treated as ordinary prior
text, not as a tombstone.

The tombstone goes into the new evidence as `priorEvidenceText` with its own SHA-256 and byte count,
so the replacement is attributable. The original bytes remain in the owner's archive.

Tests: `M103-ARCHIVE-01..07` cover exact-byte hashing, determinism, identity, tampering, impossible
time, service refusal, a valid recovery whose attribution survives, duplicate/replay idempotence,
and two concurrent applies that complete the task once.

### Fail-closed deferral

The archive itself is not executed and cannot be verified by this repository. There is no durable
column for an archive record and no migration in this mission. The statement is self-consistent but
not owner-signed: an operator with direct D1 write access could forge a matching tombstone.
Cryptographic binding of the archive record (owner signature over the archive artifact, stored
outside the task row) needs a schema decision and a live D1 write, both prohibited here. Until that
exists, the owner procedure in `docs/MISSION-101-RECOVERY-AUTHORIZATION-REMEDIATION.md` remains
manual, and the service's guarantee is limited to rejecting any tombstone that is internally
inconsistent or bound to another delivery, mission or commit.

## Approval-ID binding

Every persistence transition that can change an approval row now carries the exact id:

| Transition | Binding |
| --- | --- |
| `claimExecution` | `delivery_id AND approval_id AND status='approved'` |
| `completeTask` | recovery `EXISTS` matches `approval_id` |
| `finalize` | `delivery_id AND approval_id AND status='pending'` |
| `release` | optional `approval_id`; the service passes it on every call |
| `fail` | optional `approval_id`; the service passes it on every call |
| `replaceStale` | replaces only `failed` or readable expired rows |

`M103-BIND-01/02` show that `release` and `fail` with the wrong id change nothing and with the
correct id succeed. `M101-RACE-*` keep replacement, claim and CAS races covered.

## Regression tests

`tests/ax-task-recovery.test.mjs` is the single deterministic suite: 126 tests, `node --test`, no
network and no installs. It contains:

- Mission 096 counterexamples: RPL-01, RPL-02, RPL-16.
- Mission 097 reconciliation: RCV-01..38.
- Mission 099 size and expiry: EXP-01..09, SIZE-01..09.
- Mission 100 races and stale-pending boundaries: M101-RACE-01..05, M101-FENCE-02..03.
- Mission 101 evidence, replacement and crash replay: M101-EXP, M101-SIZE-10..13, M101-FINAL-01..03,
  M101-F-01..05.
- Mission 102 findings: M103-PARITY, M103-INSERT, M103-REPLACE, M103-CLOCK, M103-FENCE-05,
  M103-ARCHIVE, M103-BIND.
- Mission 103 archive procedure: M101-SIZE-13 now uses the identity-bound builder.

## Limits and owner decisions

- No live D1 read or write. Node SQLite behaviour is verified; D1 parity is inferred, not proven.
- Express route tests are unavailable because `express` is not installed. No install was attempted.
- Multi-instance concurrency was not tested. Single-statement conditional updates and the injected
  clock are the local guarantee.
- The owner must choose a durable archive-proof format and storage location before signed archive
  binding can replace the manual procedure.
- The owner must confirm D1 accepts the added `substr` ranges before relying on them in production.
- Mission 104 must independently audit this work. Nothing here certifies production readiness.
