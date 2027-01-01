# Scheduler finding evidence — durability, status and cancellation limits

Mission 042 added durable per-finding evidence for the Ax scheduler. Mission 043 added a durable
evidence-persistence status row, client-side timeout cancellation, and one pinned staging identity
and schema contract shared by every staging harness.

## Tables (migration 0039, prepared locally — not applied to staging or production)

- `habitat_ax_scheduler_findings`: one bounded row per finding (`id`, `tick_id`, `seq`, `kind`,
  `severity`, sanitized `title`, `recorded_at`). Only allowlisted titles/kinds, a strict `tick_` id
  pattern and canonical UTC millisecond timestamps are stored. `UNIQUE (tick_id, seq)` and a
  deterministic `sf_<sha256(tickId:seq)[:32]>` id make repeated writes idempotent.
- `habitat_ax_scheduler_evidence_status`: one row (`id = 'primary'`) with `state` (`ok`/`failed`),
  an allowlisted `code`, strict `tick_id`, timestamps and `consecutive_failures`. It stores no raw
  error text. The scheduler updates it after each evidence attempt without changing tick outcome,
  lease, detail or failure handling. The staging read-only audit reads it through a fixed SELECT
  and reports the sanitized state.

## Persistence honesty

A finding is reported as persisted only after the write is followed by a read-back of every field.
An interrupted write reports zero verified rows. When the status table cannot be written or read
back, the tick result reports `findingEvidence.status.ok: false` with a bounded code; the status is
never claimed durable when it is not. Findings from ticks before migration 0039 cannot be
reconstructed and are reported as `not_possible`.

## Timeout and cancellation limits

Evidence persistence is bounded to `min(2000 ms, remaining tick deadline)`. On timeout or abort the
scheduler aborts an internal `AbortController`; the store call passes that signal to the D1 HTTP
request (`fetch` with an abort signal), so the client stops waiting, rejects the request and stops
sending later write chunks. A late resolution is ignored and never reported as persisted.

Limitation: Cloudflare's D1 HTTP API has no server-side cancellation endpoint. Aborting the HTTP
request does not prove the statement was not already accepted or completed by D1. This is safe for
this store because writes are deterministic and idempotent (`ON CONFLICT DO NOTHING` for findings,
single-row upsert for status) and persistence is only claimed after exact read-back. A timed-out
call cannot also record a failure status within the same bounded budget; the tick result reports
`findingEvidence.status.attempted: false` and the audit continues to show the last durable status,
which is reported honestly rather than overwritten.

## Pinned staging identity and shared schema contract

- `staging-identity.mjs` independently pins the staging Cloudflare account, staging D1 database id
  and production guard database id. The read-only audit, staging migration runner, D1 staging
  verification, staging preflight (0036/0037/0038 and the general preflight), their tests and the
  owner-dispatch workflows for the audit and migration refuse a configured identity that does not
  match the pins or that cannot exclude production. No check compares an environment variable with
  itself as proof of isolation. Older owner-dispatch workflows still carry their own shell
  staging-vs-production precheck, but the scripts they invoke refuse an unpinned identity before any
  network request.
- Limitation: the owner-dispatch `staging-migrate.yml` workflow remains fixed to the 0034/0035
  scope; applying 0039 still needs a separately reviewed owner-dispatch path or the reviewed local
  runner with its exact identity pins and restore point.
- `scripts/schema-contract.mjs` is the single source of table and index expectations for the
  migration check, rollback check, staging migration runner, D1 staging verification and staging
  read-only audit. `tests/schema-contract.test.mjs` parses every `migrations/*.sql` file and proves
  the contract, rollback groups and audit/migration expectations match the SQL exactly.
