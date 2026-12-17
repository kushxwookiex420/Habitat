# AX / HABITAT — MISSION 200 CLAIM RETRY CONTINUITY & FAIL-CLOSED RECOVERY ENVELOPES

**Status:** LOCAL IMPLEMENTATION AND TESTS COMPLETE; NOT PUSHED; INDEPENDENT AUDIT AND OWNER
AUTHORIZATION PENDING

- Verified intended base (published Mission 198 head):
  `3be63e86c4540f2930597e0f45308424e3612a25` (tree `e97a611a2bfbff60c6582b4a83d0824c21ba7b5e`;
  parent `9daa8bde69caa424e889f30c90997bb02c397dce`).
- Isolated worktree: `AX-M200-recovery`.
- Isolated local branch: `mission/200-claim-retry-continuity`.
- Implementation commit: `af4c8fe9eac4133fc0357d336376405167c97784` (tree
  `07b4f0446efd53c4750ef3b9eb723c725f7fb346`; parent `3be63e86c4540f2930597e0f45308424e3612a25`).
- This report is a report-only follow-up commit on the same branch. No push, PR update, merge,
  deploy, remote migration, D1 mutation, environment flag change, or live task was performed.

## 1. Why this is the next highest-value blocker

Discovery checked the open pull request chain (#323–#329, all draft and unmerged), open issues
(#125 reliable 24/7 operation, #243 owner controls inside the mission engine, #185 staging provider
gateway), and the Mission 198 independent audit residual notes. No newer issue or report showed a
regression of Mission 198. The highest-value remaining risk in the safe task execution and recovery
priority is that an autonomous worker can lose the response from a committed start or encounter a
database read failure before reconciliation.

1. A committed start retry returns `task_not_startable` instead of the durable attempt and lease
   fencing. Workers cannot distinguish a lost response from an invalid start, and cannot safely
   continue or complete the exact attempt without guessing.
2. A mission or task read failure before reconciliation throws out of the engine/bridge and the
   gateway returns a generic HTTP 500 (`gateway_handler_failed`) with no retry metadata. The owner
   or worker cannot tell whether work is unreadable, pending, or committed.
3. Recovery export restore checks the export checksum and digest shape, but does not verify that a
   non-legacy `payload_digest` equals the canonical SHA-256 of `payload_json`. A crafted export
   with a valid export checksum can import a mismatched digest.

## 2. Reproducible baseline evidence

Captured on untouched base `3be63e86c4540f2930597e0f45308424e3612a25` with the exact baseline probe
in `AX-M200-audit/baseline-probe.mjs` (SHA-256
`fe53cb4efd8a9e2506fdcbc8610daae81b35f172c8b55776f3d4b19b9c4aaafe`). The output
`AX-M200-audit/baseline.json` has SHA-256
`8b29ba6cab00593cea703bd82e96a7650105026dce3515559a988a14608fe9d1`. The probe uses only isolated
local SQLite/compatible repository, migration 0044 schema, real gateway, and in-memory DB; no
network, credentials, D1, staging, production, or live tasks.

| Probe | Baseline result | Defect |
| --- | --- | --- |
| `committedStartRetry` | First start `ok:true`, state `running`, attempt 1. Exact retry `ok:false`, code `task_not_startable`; durable attempts remain 1 | Committed start retry is not reconciled to the original attempt |
| `approvalPreReadFailure` | `engine.approve` throws `m200_probe_mission_read_down`; gateway returns `500` `gateway_handler_failed`, no uncertain envelope | Pre-reconciliation mission read failure is raw/generic failure |
| `startPreReadFailure` | `acknowledgeExecutionStart` throws `m200_probe_task_read_down`; gateway returns `500` `gateway_handler_failed`, no uncertain envelope | Pre-reconciliation task read failure is raw/generic failure |
| `restoreDigestConsistency` | Export with `payload_digest = ffff...` and canonical payload digest `c177bb69...` is accepted by restore and persisted | Restore does not bind non-legacy `payload_digest` to canonical payload content |

## 3. Implementation summary

### Files and components

- `ax-task-deliveries.mjs`
  - `startRunningReplay` now returns structured uncertainty when the execution-attempt read fails
    and preserves exact owner, live lease, lease token, and latest in-flight attempt matching.
  - `startTask` no-row path attempts exact running replay for a committed start using the same
    owner, live lease, grant token, and in-flight attempt. Replays return `state:"running"`,
    `replay:true`, `recovered:true`, `reconciled:true`, the original attempt and idempotency key,
    and the current lease token/fencing version without creating a second attempt.
  - Pre-reconciliation task/mission/receipt/attempt read failures in the start path return
    structured `start_outcome_uncertain` (`uncertain:true`, `retryable:true`, safe `detail`)
    instead of throwing.
- `ax-execution-bridge.mjs`
  - `acknowledgeExecutionStart` wraps the initial task read, mission-gate read, and receipt read.
    Read failures return `start_outcome_uncertain` with `uncertain:true`, `retryable:true`, and a
    safe detail (`task_read_unavailable`, `mission_read_unavailable`, `receipt_read_unavailable`).
- `ax-mission-engine.mjs`
  - `approve` wraps the initial mission read. Failure returns
    `approval_outcome_uncertain` with `uncertain:true`, `retryable:true`, `pending:true`,
    `committed:null`, deterministic `operationId` when a nonce is present, and
    `detail:"mission_read_unavailable"` without mutating state.
- `ax-gateway.mjs`
  - `/ax/v1/tasks/:id/start` failure responses now include `recoveryFields(started)` so uncertain
    envelopes are preserved and mapped to HTTP 503.
- `scripts/mission-198-d1-assurance.mjs`
  - Restore row validation computes `sha256(canonicalJson(payload))` and rejects non-legacy rows
    whose stored `payload_digest` differs with `recovery_export_payload_digest_mismatch` before
    any destructive import. Legacy `legacy-unbound` backfill rows remain accepted.
  - Assurance now runs 37 checks, including the digest-content consistency rejection.
- `tests/mission-200-claim-retry-continuity.test.mjs` (new, 5 tests)
  - Gateway `/start` and `/acknowledge-start` committed retry replay the exact attempt without a
    second event/attempt.
  - Different owner and stale lease token cannot replay a committed start.
  - Approval pre-read failure returns structured uncertainty in the engine and gateway 503, leaves
    state unchanged, and later exact owner-signed retry commits once.
  - Task and receipt pre-read failures return structured uncertainty in direct bridge and gateway
    routes (`/acknowledge-start`, `/start`) with HTTP 503 and no mutation.
  - D1 assurance rejects payload digest mismatch with a valid export checksum.
- Existing exact-duplicate assertions updated to the new idempotent contract:
  - `tests/mission-198-claim-reconciliation.test.mjs` (claims 5 and 10) now assert successful
    replay with the same attempt/idempotency/fencing and one durable attempt.
  - `tests/mission-181-worker-reliability.test.mjs` (F-03 concurrent start) now asserts both exact
    concurrent start responses resolve to the same single attempt/fencing with at least one replay
    marker, and still asserts one durable attempt and one `execution.started` event.
  - `tests/mission-198-d1-assurance.test.mjs` asserts the new digest consistency check.

### Safety properties preserved

- Different owner, stale token, or expired lease cannot obtain start replay success.
- Completion remains terminal; duplicate/stale completion remains refused.
- Lease fencing and execution attempt identity are never nullable on success.
- Pre-read failures return no success and perform no state mutation.
- Restore validates schema, counts, export checksum, row constraints, and now payload digest
  consistency before dropping guards or deleting rows.
- No migration or schema change was added by Mission 200.

## 4. Local verification results

- Focused suites (`node --test tests/mission-200-claim-retry-continuity.test.mjs
  tests/mission-198-claim-reconciliation.test.mjs tests/mission-198-approval-reconciliation.test.mjs
  tests/mission-198-d1-assurance.test.mjs tests/mission-198-fresh-process.test.mjs
  tests/ax-task-deliveries.test.mjs`): **50/50 pass**, 0 fail, 0 skipped.
- Full suite `node --test tests/*.test.mjs`: **3604/3604 pass**, 0 fail, 0 cancelled, 0 skipped,
  exit 0 (log in `AX-M200-audit/full-suite.log`).
- `npm run check`: exit 0.
- `npm run migrations:check`: exit 0, 0 failed.
- `npm run migrations:rollback`: exit 0.
- `npm run migrations:assurance`: exit 0, **37/37 checks passed**, 0 failed; remote validation
  remains `NOT EXECUTED; requires separate explicit owner approval`.
- `npm run openapi:check`: exit 0.
- `git diff --check`: exit 0.
- Same probe script re-run after fixes (`AX-M200-audit/verification.json`): committed start retry
  `ok:true`, `replay:true`, reconciled true, one attempt; approval pre-read returns structured
  uncertain and gateway 503; start pre-read returns structured uncertain and gateway 503; restore
  rejects `recovery_export_payload_digest_mismatch` and does not accept the mismatched export.

## 5. Acceptance criteria and independent audit criteria

Acceptance criteria (met locally):

1. Exact committed start retry returns the original running attempt, idempotency key, lease token,
   fencing version, and replay metadata; no duplicate attempt or `execution.started` event.
2. Wrong owner, stale lease token, and expired lease cannot replay success.
3. Mission and task pre-reconciliation read failures return structured `*_outcome_uncertain`
   envelopes with `uncertain:true`, `retryable:true`, safe detail, no raw throw, and gateway 503
   metadata preserved on approval and both start routes.
4. Approval state remains unchanged on read failure and later exact retry commits once.
5. Restore rejects a valid-checksum export whose non-legacy payload digest differs from the
   canonical payload digest before destructive import; legacy rows remain valid.
6. Existing full suite, migration checks, rollback, assurance, OpenAPI, syntax, and diff checks pass.

Independent audit criteria for the next gate (read-only auditor, fresh worktree/archive at final
M200 head):

- Re-run the baseline probe on the base and the verification probe on the audited head.
- Exercise same-process, concurrent, fresh-process, wrong-owner, stale-token, and expired-lease
  start retries against the real 0039/0044 schema and triggers.
- Verify no duplicate execution attempt or execution event is possible and gateway `/start`,
  `/acknowledge-start`, and `/decision` preserve uncertain metadata and HTTP 503 mapping.
- Verify approval/task/receipt read faults before writes never mutate durable state or leak
  sensitive material.
- Inspect restore validation against crafted exports with recomputed export checksums and prove
  destructive replacement is not reached on digest mismatch.
- Confirm no production/staging credentials, remote D1 calls, deployment, merge, or live task
  execution occurred; confirm no unrelated file changes or commit rewrites.

## 6. Risk assessment

- **Medium:** changing exact duplicate start from refusal to idempotent replay changes existing
  refusal assertions. Mitigated by requiring exact owner, live lease, exact lease token, and latest
  in-flight attempt, and by preserving refusal for wrong owner/token/expired lease. Completion and
  receipt existence guards remain in place.
- **Low/Medium:** pre-read failures now return 503 uncertainty instead of opaque 500. Clients must
  retry with the same exact operation; no false success is returned.
- **Low:** stricter restore validation can reject previously accepted crafted exports. Legitimate
  exports produced by `exportRecoveryRecords` satisfy canonical digest matching; legacy backfilled
  rows remain allowed.
- **Residual owner-gated risk:** remote D1/staging validation remains unexecuted. Mission 200 adds
  no migration, so the Mission 198 staging validation plan remains the relevant remote gate.

## 7. Production and owner-approval boundaries

- No production or staging deployment, no remote migration, no D1 mutation, no environment flag
  change, no live task/approval/revocation execution, no purchase/spend, and no merge occurred.
- No credentials, tokens, private environment values, or secrets were exposed.
- No push to GitHub is authorized by Mission 199 for Mission 200; this branch exists locally only.
- Next recommended action: obtain an independent read-only audit of the local Mission 200 head;
  after a PASS or accepted blockers, obtain explicit owner authorization before pushing a draft PR
  targeting `mission/198-recovery-reconciliation`. Keep owner-gated staging validation for Mission
  198 as the separate remote validation gate.
