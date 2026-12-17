# AX / HABITAT — MISSION 198 RECOVERY RECONCILIATION & D1 INTEGRATION ASSURANCE

**Status:** IMPLEMENTATION, TESTS, INDEPENDENT AUDIT AND DRAFT PR COMPLETE; REMOTE D1/STAGING
VALIDATION NOT EXECUTED

- Independent audit final verdict: **PASS** at `9daa8bde69caa424e889f30c90997bb02c397dce`.
- Draft PR: https://github.com/kushxwookiex420/Habitat/pull/329 (open draft, not merged).
- Exact-head CI at `9daa8bde69caa424e889f30c90997bb02c397dce`: both workflows **success**.

## 1. Baseline

- Starting commit (Mission 197 audited): `94d063b116b79bc1774388b535a4e5a8649edfc9`
  (tree `040a24f862e3a952fa8903dd0b078c7f03b4cc62`).
- Implementation branch: `mission/198-recovery-reconciliation` in isolated worktree
  `AX-M198-recovery`.
- Previous PR #328: open draft, clean, head `94d063b1`, base
  `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2` (`mission/195-approval-event-integrity`). Not merged;
  not merged by this mission.
- Ancestry: `94d063b1` → `e59a03b6` → `9c3581f8` → `2b071129`. Main head at preflight:
  `17c95d806b95d7b15d88f704da41470ef6999f8d`. Mission 197 report and audit baseline checksums
  verified before edits.
- Migration 0044 status at baseline: additive migration over 0043 with canonical intake outbox and
  mission-scoped approval identities; rollback header omitted five replaced triggers and did not
  require export of 0044 recovery tables. Corrected in Mission 198.
- Migration 0043 status: applied baseline; preserved unchanged.

## 2. Mission 197 → Mission 198 evidence matrix

| Mission 197 finding/residual | Mission 198 change | Evidence |
| --- | --- | --- |
| Committed approval retry in the same process returned `approval_not_required` after an uncertain response | Exact decided-approval retry is reconciled before the status gate using durable nonce/event/ledger/approval evidence and non-replay-spending signature verification; returns original durable outcome (`replay`, `recovered`, `alreadyDecided`) | `tests/mission-198-approval-reconciliation.test.mjs` M198 approval 1/2/6; `AX-M198-audit/baseline.json` reproduces the old `approval_not_required` defect |
| Pending claim retry in the same process returned `owner_attestation_replayed` | Pending retry inspects the durable nonce record and only the exact bound operation may bypass the local replay cache; registry remains cross-process replay boundary; complete mismatch fails closed | M198 approval 3 and 5; M197-NEW-01/durability 1/2/7 remain green |
| M197 exact-duplicate tests encoded refusal (`approval_not_required`/`owner_attestation_replayed`) | Updated old tests to assert authorized read-only replay with unchanged durable snapshot, no second event/nonce/ledger | `tests/mission-197-approval-recovery.test.mjs`, `tests/mission-197-durability-recovery.test.mjs`, `tests/mission-193-mission-192-remediation.test.mjs` |
| Approval response omitted `approvalId` on initial success although gateway contract exposes it | Engine success result now includes `approvalId` alongside safe fields | M198 approval 6 |
| Inconsistent approval ledger could be reported as `mission_event_not_durable` when mission/event committed but ledger pending | Reconciliation returns `approval_outcome_uncertain` (`uncertain:true`, `pending:true`, `committed:true`, `detail:"durable_outcome_not_resolved"`); no mutation | M198 approval 4 |
| Task delivery timeout after commit returned `delivery_transition_failed`; same-owner retry returned `task_already_delivered` | Delivery, acknowledgement and start reconcile committed durable state after transport timeout; exact same-owner live retry returns same receipt, lease token, fencing generation and lease expiry; unreadable state stays `*_outcome_uncertain`; expired lease refuses success | `tests/mission-198-claim-reconciliation.test.mjs` M198 claim 1–7 |
| M197 local migration checks did not exercise 0044-only rollback with export/restore or disclose 0044 data loss | Added `scripts/mission-198-d1-assurance.mjs` (`npm run migrations:assurance`) with 36 checks; fixed rollback header; rollback report discloses 0044 export requirement; restore rejects tampered checksum/counts and validates all 0044 row/constraint rules before a transactional destructive import | `tests/mission-198-d1-assurance.test.mjs`; `scripts/migration-rollback-check.mjs` |
| M197 D1 validation plan existed but no repeatable 0044 export/restore procedure | Added `AX-MISSION-198-D1-STAGING-VALIDATION-PLAN.md` (owner-gated, key names only) and export/restore helpers | Plan document; M198 D1 assurance checks |
| Audit medium finding: gateway dropped recovery metadata and returned 409 for uncertain/outage outcomes | Approval and task failure responses now include `uncertain`, `retryable`, `pending`, `committed`, `operationId`, safe `detail`/`approvalId` when present, and return HTTP 503 for uncertain/unavailable recovery codes | M198 approval 7, claim 9 |
| Audit medium finding: restore accepted tampered export | Restore validates schema, counts and SHA-256 checksum before any destructive statement; regressions prove tampered rows/counts leave rows untouched | M198 D1 assurance checks |
| Audit medium finding: delivery could return success with null fencing if lease grant readback failed | Delivery, acknowledgement and start fail closed with explicit `*_outcome_uncertain` and never return success with null fencing/token; valid retry returns complete receipt/fencing | M198 claim 8; full claim suite |
| Audit low finding: fresh-process tests were object-level only | Added real child-process tests using file-backed SQLite for committed approval retry and cross-restart claim replay/fencing | `tests/mission-198-fresh-process.test.mjs` (2 tests) |
| Re-audit medium finding: start could throw raw if attempt readback failed after committed running update | Post-commit attempt readback is guarded; missing or unreadable attempt returns `start_outcome_uncertain` (`uncertain:true`, `retryable:true`, `committed:true`) and never raw-throws or reports success without attempt identity | M198 claim 10 |
| Re-audit low finding: restore deleted rows before validating crafted row constraints | Restore validates every 0044 row/constraint rule (approval trim/FK, mission.planned event type, object JSON payload, digest shape, `(mission_id,event_type)` and operation uniqueness, mission FK) before dropping guards, and wraps replacement plus 0044 reapply in a rollback-safe transaction; duplicate-row and schema-invalid exports with valid checksums are rejected with durable rows unchanged | M198 D1 assurance checks |

## 3. Approval reconciliation

### Original defect

After a committed approval whose response was uncertain (commit or readback transport loss), the
same-process retry hit the mission-status gate and returned `approval_not_required`. A pending
transition retry in the same process hit the in-process owner-attestation replay cache and returned
`owner_attestation_replayed` before durable reconciliation.

### Fix

- `ax-mission-engine.mjs` resolves exact decided-approval retries before the status guard using
  `store.reconcileApproval` and `ownerVerifier.verify(..., { consumeReplay: false })`.
- For pending decisions, the engine reads the durable nonce record via `store.nonceRecord()`.
  Only an exact bound operation (`mission`, `approval`, `task`, `decision`, `keyId`, `issuedAt`,
  `expiresAt`, status `consumed`) may re-verify without spending the local replay cache and resume
  via the existing `consumeNonce(..., { allowSameOperation: true })` path. Any other nonce reuse is
  refused as a replay.
- Committed outcomes return the original durable status with `replay/recovered/alreadyDecided` and
  `approvalId`; pending inconsistent evidence returns explicit `approval_outcome_uncertain`, never
  success. Duplicate event/nonce/ledger rows are prevented by existing transition and trigger logic.
- Gateway decision retries preserve owner scope protection and return only safe fields (`missionId`,
  `status`, `missionStatus`, `approvalId`, optional `replay`, `delivery`), never MACs, statements,
  nonces or signed approval internals. Uncertain/outage failures return HTTP 503 with the recovery
  envelope (`uncertain`, `retryable`, `pending`, `committed`, `operationId`, `detail` when present,
  `approvalId` when safe) and no authorization internals.

### Evidence

- Baseline probe (`AX-M198-audit/baseline.json`): committed retry `approval_not_required`; pending
  retry `owner_attestation_replayed`; delivery retry `task_already_delivered`; durable approval state
  was already committed.
- Same-process committed retry (M198 approval 1/2/6): returns committed running/rejected outcome,
  same operation id, exact durable snapshot unchanged; rejection retry works; gateway retry returns
  200/replay with redacted response; gateway uncertainty returns 503 with recovery metadata and no
  authorization internals (approval 7).
- Fresh-process committed retry (M198 fresh process 1): a real child process opens the durable
  file-backed database with no shared in-memory verifier/engine/replay state and returns `replay`,
  `recovered`, `alreadyDecided`, `approvalId`; durable snapshot remains one approval/event/ledger and
  the nonce stays consumed. Approval 1 also covers object-level fresh repository/engine/verifier.
- Pending same-process resume (M198 approval 3): competing nonce gets
  `mission_transition_conflict`; wrong owner gets `owner_attestation_invalid`; wrong decision gets
  `owner_attestation_replayed`; exact operation resumes to one committed event/ledger/nonce.
- Fail closed (M198 approval 4/5): expired attestation, tampered signature, inconsistent pending
  ledger, and temporarily unavailable reconciliation queries never return success and never mutate
  durable state; recovery after DB availability restores authorized retry.

## 4. Claim reconciliation

### Original defect

Uncertain task delivery returned `delivery_transition_failed` after a committed UPDATE and same-owner
retry returned `task_already_delivered` instead of the committed delivery outcome. Acknowledgement
and start timeouts likewise returned transition failure without readback reconciliation.

### Fix

- `ax-execution-bridge.mjs` `deliveryOutcome()` reads durable receipt, attempts and lease grant.
- `deliverOne` reconciles after UPDATE transport error: exact same-owner committed delivery returns
  recovered outcome; same-owner live duplicate/replay returns replay outcome; different owner gets
  `task_already_delivered`; expired lease returns `lease_expired`; readback failure returns
  `delivery_outcome_uncertain` (`uncertain:true`, `retryable:true`).
- `acknowledgeTask` reconciles committed acknowledged state only with matching owner and receipt.
- `startTask` (`ax-task-deliveries.mjs`) reconciles committed running state only when owner, live
  lease, lease token and latest in-flight attempt match; replay is idempotent and does not create a
  second attempt.
- Delivery, acknowledgement and start require a readable lease grant before reporting success; if
  lease fencing/token readback is unavailable after a committed write, the call returns explicit
  `delivery_outcome_uncertain` / `acknowledgement_outcome_uncertain` / `start_outcome_uncertain` with
  `uncertain:true`, `retryable:true` and never success with null fencing. Start attempt readback is
  guarded too: a read failure or missing attempt after the running update returns structured
  `start_outcome_uncertain` with `committed:true` and leaves one attempt. Gateway failure responses
  return HTTP 503 and the retry recovery envelope.
- Completion remains terminal; duplicate/stale completion is refused and cannot add a second
  completion event. Existing sweep/manual recovery/fencing generation behavior is preserved.

### Evidence

- Same-process timeout after commit (M198 claim 2): returns `recovered/reconciled`, same receipt,
  lease token, fencing version and lease expiry; retry replay; other worker blocked; one lifecycle row.
- Same-process timeout after commit with readback lost (M198 claim 3): first returns explicit
  `delivery_outcome_uncertain`; durable readback proves delivered; concurrent same-owner retries
  replay same outcome; other worker blocked.
- Fresh-process retry (M198 fresh process 2): a separate child process claims from the durable
  file database; a second child process replays the exact receipt/lease token/fencing/expiry with
  one lifecycle/lease row, and a third competing process is refused `task_already_delivered`.
  Claim 4 also covers a fresh query instance, and DB unavailability during reconciliation fails
  closed then recovers.
- Acknowledgement/start timeout after commit (M198 claim 5): both reconcile to original durable
  outcome; one execution attempt only.
- Concurrency (M198 claim 6): same-owner concurrent claims return same receipt/lane; cross-owner
  concurrent claims have exactly one winner and one `task_already_delivered` loser.
- Start readback failure (M198 claim 10): timeout after committed running update returns structured
  `start_outcome_uncertain` with `committed:true`, durable `running` state and one attempt; retry is
  refused `task_not_startable` and adds no second attempt.
- Expired lease/stale generation (M198 claim 7): expired retry/ack/complete refused; sweep parks
  uncertain; owner recovery advances fencing generation; stale progress/completion refused; current
  worker completes once; duplicate completion adds no second `completion.recorded` event.

## 5. D1 assurance and migration 0044

### SQL compatibility and migration results (local isolated D1-compatible SQLite)

`npm run migrations:assurance` executes `scripts/mission-198-d1-assurance.mjs` against in-memory
`node:sqlite`, applying the real migration chain. It is explicitly local SQL-compatibility evidence,
not remote D1 parity evidence.

Verified checks:

- Fresh install creates both 0044 tables, intake outbox index, and every 0044/replaced trigger;
  re-applying 0044 is idempotent.
- Upgrade from 0043 preserves existing missions, events, nonces, pending recovery transition and
  legacy outbox rows exactly; backfills mission-scoped approval ids and legacy-unbound intake rows.
- Constraints/triggers/FK: duplicate approval id rejected, missing-mission FK rejected,
  `PRAGMA foreign_key_check` clean, invalid digest write rejected, payload mutation and emitted-row
  delete rejected.
- Application-path `createIntake` produces canonical 64-hex payload digest and emitted state in the
  intake outbox with legacy outbox mirror state updated.
- Re-applying 0044 preserves exact 0044 rows and export checksum.
- 0044 contains no explicit transaction-control, PRAGMA, ATTACH/DETACH or VACUUM statements that
  would conflict with the D1 migration runner; it uses additive `CREATE ... IF NOT EXISTS`,
  `INSERT OR IGNORE`, JSON functions, triggers and `RAISE(ABORT)`.
- 0044-only rollback removes only 0044 tables/index/0044 triggers, re-applying 0043 restores exact
  pre-0044 transition trigger definitions, and preserves core mission/event/nonce/transition/legacy
  outbox rows.
- Re-applying 0044 without export rebuilds approval ids but downgrades canonical outbox provenance to
  `legacy-unbound`; export/restore procedure recovers exact rows and checksum with all guards active.
- Restore validates schema, row counts, SHA-256 checksum and every row (shape, mission FK, digest
  shape, mission.planned event type, plain-object JSON payload, unique operation/approval keys and
  unique `(mission_id,event_type)`) before any destructive statement, then wraps guard suspension,
  row replacement and 0044 reapplication in a transaction that rolls back on failure; tampered
  checksum, mismatched counts, duplicate keys and schema-invalid rows with valid checksums are all
  rejected with durable rows unchanged.

### Existing record preservation and rollback safety

- Preexisting 0043-era records are preserved across 0044 upgrade, reapply, 0044-only rollback and
  final restore.
- **Rollback defect fixed:** original 0044 header omitted five replaced triggers
  (`habitat_ax_missions_transition_audit`, `habitat_ax_missions_delete_guard`,
  `habitat_ax_mission_transitions_insert_guard`, `..._update_guard`, `..._delete_guard`) from its
  rollback drop list. Re-applying 0043 with `CREATE TRIGGER IF NOT EXISTS` would have left 0044
  trigger definitions in place. Header and `missionIntegrityRollbackStatements()` now drop them.
- **Explicit export required:** 0044 rollback drops `habitat_ax_mission_approval_ids` and
  `habitat_ax_mission_intake_outbox`. The migration header and rollback report now require export
  before rollback; `scripts/mission-198-d1-assurance.mjs` provides deterministic export/checksum and
  controlled restore. Rollback alone does not silently reconstruct canonical outbox digests.
- P1-row rollback warning remains accurate for P1 tables; rollback report now also discloses 0044
  recovery table data loss/export requirement.

### Remote validation status

NOT EXECUTED. No remote D1, staging, or production access, credentials, secrets, migrations, live
tasks, approvals, revocations, worker/sweeper/Nexus enablement, environment changes, or spending
occurred. See `AX-MISSION-198-D1-STAGING-VALIDATION-PLAN.md` for the owner-gated staging procedure.
Known tooling prerequisite: existing `staging-migrate.yml` is scoped to 0034–0041 and must not be
used for 0044 without separate owner-approved scope.

## 6. Fault-injection scenario documentation

All scenarios use the real repository/engine or bridge/DB boundaries; faults are injected at the
SQL query boundary. Actual state is verified by assertions in M198 approval/claim tests.

| # | Scenario | Expected state / durable evidence | Actual verified behavior | Recovery behavior | Safe retry? | Owner intervention? |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | DB timeout before commit | Mission remains approval_required v1, no event/ledger/nonce; delivery remains queued | M198 approval 1 setup/M197 boundary + M198 claim 1 `queued`, no lease owner, lifecycle one | Proven rollback; nonce released or delivery remains queued | Yes, same operation or fresh delivery | No |
| 2 | DB timeout after commit | Mission running/rejected v2 with one event/consumed ledger/nonce; delivery delivered with receipt/grant | M198 approval 1/2 reconcile to durable; claim 2 `recovered/reconciled`; claim 5 ack/start recover | Durable readback proves committed outcome | Yes; exact operation returns replay | No |
| 3 | Lost response after successful commit | Same durable commit as #2; response absent | M198 approval 1 readback-lost returns uncertain then retry replay; claim 3/4 uncertain or lost response then replay | Explicit retry reconciles durable outcome | Yes, exact same signature/worker | No |
| 4 | Duplicate request after uncertain commit | One mission/event/ledger/nonce; one delivery/lifecycle/attempt | Approval 1 concurrent duplicates all replay exact outcome; claim 3/6 concurrent same-owner duplicates replay same receipt | Read-only reconciliation | Yes for same operation/owner; different owner/decision fenced | No |
| 5 | Concurrent requests | Exactly one durable winner; loser conflict/refusal | Approval 1/3 competing nonce conflict; claim 6 cross-owner one winner one `task_already_delivered`; same-owner both replay one lane | CAS/unique constraints and triggers | Same operation yes; competing no | No |
| 6 | Process restart | Durable state survives; fresh process reconciles without in-memory cache | M198 fresh process 1 real child retry of committed approval; fresh process 2 two child claims replay same lane and competing child refused; M197 durability 1/2 | Fresh process reads durable ledger/nonce/receipt | Yes, exact operation/owner | No |
| 7 | Partial recovery record | Pending transition/nonce or partial claim remains durable, no silent success | Approval 3 pending ledger+nonce resumes exact; inconsistent partial ledger Approval 4 returns uncertain; claim 1/3 uncertain until readback | Resume exact op or keep uncertain; stale replacement fenced | Exact op yes; competing no | Only for inconsistent evidence if not repairable |
| 8 | Inconsistent approval ledger | Mission/event committed but transition pending -> not reported as success | Approval 4 returns `approval_outcome_uncertain`, `pending:true`, `committed:true`, `detail:"durable_outcome_not_resolved"`, snapshot unchanged | Fail closed; requires audit/manual evidence reconciliation | No automatic success | Yes |
| 9 | Expired recovery lease | Lease expired; no stale success; owner recovery advances generation | Claim 7 deliver/ack/complete refused `lease_expired`; sweep parks blocked uncertain; manual recovery requeues; new generation completes once | Owner-authorized manual recovery; stale worker permanently fenced | No for expired lease; yes after owner recovery by new worker | Yes for manual requeue |
| 10 | DB temporarily unavailable during reconciliation | No success returned; durable state unchanged | Approval 5 returns `approval_outcome_uncertain` / `owner_attestation_replay_unavailable`; claim 4 returns `delivery_outcome_uncertain` uncertain/retryable | Retry after DB returns resumes/reconciles | Yes after DB recovers | No |

## 7. Local verification commands

- `npm run migrations:assurance` → 36/36 checks pass.
- `node --test tests/mission-197-approval-recovery.test.mjs tests/mission-197-durability-recovery.test.mjs tests/mission-195-approval-lifecycle-integrity.test.mjs tests/mission-193-mission-192-remediation.test.mjs` → 33/33 pass.
- `node --test tests/mission-198-approval-reconciliation.test.mjs` → 7/7 pass.
- `node --test tests/mission-198-claim-reconciliation.test.mjs` → 10/10 pass.
- `node --test tests/mission-198-d1-assurance.test.mjs` → 2/2 pass.
- `node --test tests/mission-198-fresh-process.test.mjs` → 2/2 pass (real child processes, file-backed SQLite).
- Full suite `node --test tests/*.test.mjs` → 3599/3599 pass, exit 0.
- Full suite, `npm run check`, `npm run migrations:check`, `npm run migrations:rollback`,
  `npm run migrations:assurance`, `npm run openapi:check`: all pass at `9daa8bde`.
- Exact-head CI at `9daa8bde69caa424e889f30c90997bb02c397dce`:
  - `AX PR checks` run `49977933293` (job `AX status, authorization and command tests`
    `154051811496`): **success**.
  - `Habitat Build Test` run `49977933267` (job `test` `154051811307`): **success**.

## 8. Independent adversarial audit

First audit at commit `6b4773882a4fc30c849693f07c193eb4f9579f33` in separate detached worktree
`AX-M198-audit-wt`: **PASS**, with three non-blocking medium findings (gateway dropped recovery
metadata / mapped uncertainty to 409; restore trusted export checksum/counts; delivery could report
success with null fencing when lease-grant readback failed) plus low notes. All three medium findings
and the simulated-fresh-process note were fixed in commit `986fe5d4`.

Second audit at commit `986fe5d41b2920ec02bdcdf3295f070da5d5fe6b` in detached worktree
`AX-M198-audit-final-wt`: **PASS**; all prior findings verified fixed. One medium residual remained
(raw exception when start attempt readback failed after a committed running update) plus two low
residuals (restore row validation before destructive delete; pre-reconciliation DB read failures
escaping as generic errors). The start readback medium finding and restore row-validation low finding
are fixed in the final implementation commit; pre-read DB failures remain a documented non-blocking
residual, with all reconciliation readback paths returning structured uncertainty.

Final audit at commit `9daa8bde69caa424e889f30c90997bb02c397dce` in separate detached worktree
`AX-M198-audit-final3-wt`: **PASS**. No unresolved critical, high, or medium findings. The auditor
independently verified 21/21 Mission 198 tests, 36/36 assurance checks, and transactional restore
rollback under injected trigger failure. Non-blocking residual notes: pre-reconciliation DB read
failures can still surface generic 500; retry of a committed start returns `task_not_startable`
without a duplicate attempt.

## 9. Safety and remaining boundaries

- Production touched: No.
- Staging touched: No.
- Remote D1 migrations: No.
- Live task/approval/revocation operations: No.
- Worker/sweeper/Nexus enablement: No.
- Environment-variable changes or secret rotation: No.
- Secrets exposed: No; tests use synthetic local secrets and key names only.
- Paid infrastructure/spending: No.
- PR #328 merged or branch protection/CI secret changed: No.
- Draft PR for M198: https://github.com/kushxwookiex420/Habitat/pull/329 (open draft, not merged).
- PR #328: still open draft, untouched, not merged.
- Branch protection or CI secrets changed: No.
