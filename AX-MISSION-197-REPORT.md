# AX / HABITAT — MISSION 197 REPORT

**Mission:** Approval Crash Recovery, Production Wiring, and Event Integrity Remediation  
**Branch:** `mission/197-approval-crash-recovery`  
**Baseline commit:** `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2`  
**Baseline tree:** `5c154f9070447129177405d2a0602cf78a4e4b7a`  
**Parent commit:** `57cdd1d8` (PR #325 head, `mission/193-mission-192-remediation`)  
**Implementation commit:** `6170630b6be3c33c3d84b42d7a1ba293f3bab228`  
**Implementation tree:** `22959c72a4da2d0a8a13aa9a7739a46985bb5d90`  
**Report pack commit:** `d07c38a122dc2190a13e7fb74f97c0117bdf15e4` (tree `398a2e359586e42b3953e7576aa1c8e8780f674b`)  
**CI remediation commit:** `692c22a0458caffae060ab3af5bca0094477be1d` (tree `9685da631381c25b3899ecf112762c6a7940e47d`)  
**Report/CI update commit:** `e7a23a606a7570c760992b6d2ae579e4f9061843` (tree `ba5d8c334592724f1e658cd03ac580c5ba19cf75`)  
**CI evidence commit:** child of `e7a23a60` on the mission branch  
**PR #326 head verified:** `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2` (`mission/195-approval-event-integrity`)  
**PR #325 head verified:** `57cdd1d8` (`mission/193-mission-192-remediation`)  
**Issue:** #149  
**Target branch:** `mission/195-approval-event-integrity` (not `main`)  
**Date:** 2026-12-17

## Final verdict

**PASS WITH BLOCKERS**

All seven Mission 196 findings are reproduced against the untouched baseline and remediated in the isolated implementation commit. All high-severity issues are fixed. The remaining blockers are explicitly identified and do not invalidate the implemented security boundary:

1. Remote D1/staging validation is intentionally unexecuted. The owner-gated staging-only plan is in `AX-MISSION-197-D1-VALIDATION-PLAN.md`.
2. O-03 privileged SQL writer limits remain an inherent trust-boundary limitation; triggers enforce state-machine invariants but cannot authenticate owners, verify signatures, or prove caller identity. The design recommendation is documented in `AX-MISSION-197-D1-VALIDATION-PLAN.md`.
3. The repository has no `package-lock.json`. A pre-dependency run produced 3,130 pass and 45 environmental `ERR_MODULE_NOT_FOUND` failures (`express`, `ffmpeg-static`). Dependencies were then installed with `npm install --ignore-scripts --no-audit --no-fund --no-package-lock`, creating no lockfile and changing no tracked file; with CI-equivalent dependencies the full suite passes 3,571/3,571 with 0 failures and 0 skipped.

CI run `49952100755` on report-pack commit `d07c38a1` exposed one compatibility failure in the existing interruption fixture: `tests/ax-gateway.test.mjs` constructed the pre-interruption mission with `validated.spec` while the real gateway route includes its external delivery task, so the new payload-bound intake correctly returned a conflict. Commit `692c22a0` aligns only that fixture with the real route payload; all assertions remain unchanged and the full suite passes. No security test was weakened, skipped, or deleted.

No deploy, merge, remote D1 migration, worker/scheduler activation, live task/approval execution, secret/env change, or Mission 198 work was performed.

## Baseline preflight

- Repository instructions and security policies read before editing.
- PR #325 and PR #326 local refs verified at `57cdd1d8` and `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2`.
- Mission 196 target commit/tree verified at baseline `2b0711298dbff28b5a0ee79bd26093bed5fdd2b2` / `5c154f9070447129177405d2a0602cf78a4e4b7a`.
- Fresh isolated worktree created from the exact baseline; baseline reproduction scripts and outputs preserved outside the implementation in `AX-M197-audit/` (`probe-new.mjs`, `probe-extra.mjs`, `probe-m194.mjs`, `probe-migration.mjs`, `new-baseline.json`, `extra-baseline.json`, `m194-baseline.json`, `migration-baseline.json`).
- Baseline migration count: 43, last `0043_ax_approval_lifecycle_integrity.sql`.

## Reproduced findings and remediation

| Finding | Baseline reproduction | Remediation | Dedicated tests |
|---|---|---|---|
| M196-NEW-01 HIGH — crash after pending ledger insert | `new-baseline.json` `NEW-02-crash-pending-ledger`: pending ledger row, consumed nonce, mission unchanged; retry could not safely resolve | Fenced durable recovery protocol in `d1-mission-repository.mjs` + `ax-mission-engine.mjs`: operation-specific transition ID, conditional mission UPDATE requiring matching pending claim, stale-claim TTL replacement, exact cleanup, nonce resume only for exact same operation, uncertain outcomes keep nonce spent, `reconcileApproval` evidence readback | `M197-NEW-01` (all boundaries, hard crash, stale fencing, commit/readback loss, event failure) |
| M196-NEW-02 MEDIUM — production owner-verifier wiring | `new-baseline.json` `NEW-01-production-ownerVerifier`: composed service returned `owner_attestation_not_configured` | `ownerVerifier` passed and validated through `server.mjs` → `ax-workforce-runtime.mjs` → `mission-runtime.mjs` → `ax-mission-runtime.mjs` → engine; startup validation `AX_STARTUP_OWNER_VERIFIER_INVALID`; runtime status `ownerVerifierConfigured`; attached-service mismatch `owner_verifier_not_wired`; fallback runtime fails closed | `M197-NEW-02` (real `createWorkforceRuntime` composition, valid/invalid/missing/expired/replayed, fallback, mismatch, invalid startup) |
| M196-NEW-03 MEDIUM — stale intake outbox payload | `new-baseline.json` `NEW-05-stale-outbox-event-payload`: changed retry returned success with 2 tasks while durable event/outbox still described 1 task | Canonical payload digest bound to operation identity; same key + same payload returns durable result; same key + different payload returns `mission_intake_payload_conflict`; durable event payload equality verified; pending outbox retry safe; legacy outbox mirrored | `M197-NEW-03` sequential, conflict, pending retry, tampered event, concurrent same/different payload |
| M196-NEW-04 MEDIUM — duplicate/missing approval IDs and revocation | `new-baseline.json` `NEW-04-duplicate-approval-ids`: duplicate IDs accepted; approval/revocation ambiguous | `validateApprovalIdentifier`/`validateApprovalIdentitySet` at intake, metadata, owner, repository boundaries; migration 0044 `habitat_ax_mission_approval_ids` PK `(mission_id, approval_id)` + maintenance triggers; single-row revocation; exactly one correlated revocation event; ambiguous multi-row revocation rejected in app and DB trigger | `M197-NEW-04` duplicate creation, invalid IDs, direct SQL, concurrent creation/approval, ambiguous revoke, legacy duplicate, single revoke/replay |
| M196-NEW-05 LOW — revocation nonce write failure | `new-baseline.json` `NEW-03-revoke-nonce-status`: revocation succeeded while nonce status update failed | Nonce status update moved into the same metadata audit trigger statement as approval revocation; engine reads back durable nonce state and returns `approval_nonce_revoke_not_durable` if missing/not revoked; ambiguous commit reconciled without repeating revocation | `M197-NEW-05` injected nonce failure, missing nonce, ambiguous commit/replay |
| M196-NEW-06 LOW — approval response redaction | Baseline approve/readback exposed raw `signed`/MAC/statement/nonce fields | `safeApprovalView` whitelist and recursive public event redaction in `command-routes.mjs`; `safeGatewayApproval` in `ax-gateway.mjs`; error logs use `redactDiagnostic`; OpenAPI/docs updated | `M197-NEW-06` command approve/revoke/readback/events/error log and gateway readback/decision |
| M196-NEW-07 LOW — execution reporting | Baseline gateway decision/recover could report `delivery.executed:true` after approval only | `deliveryLifecycle` derives separate `approvalAccepted`, `deliveryPrepared`, `deliveryDispatched`, `executionStarted`, `executionCompleted` from durable mission/task evidence; `executed` is legacy alias for `executionStarted`; `/ax/v1/recover` aggregates durable lifecycle instead of hardcoding true | `M197-NEW-07` every lifecycle state plus status and recover routes |

## Migration and schema

- Added `migrations/0044_ax_approval_recovery_event_integrity.sql` (additive, idempotent, re-runnable).
- New tables: `habitat_ax_mission_intake_outbox` (payload digest, immutable payload triggers, legacy outbox mirror), `habitat_ax_mission_approval_ids` (mission-scoped approval identity uniqueness).
- New/updated triggers: approval ID maintenance and validation, outbox payload-count consistency, single-row revocation event join, atomic nonce revocation update, multi-row revocation rejection.
- Repository schema readiness requires 0044 objects; older schemas fail closed.
- Migration infrastructure updated: `scripts/staging-migrate.mjs`, `scripts/migration-check.mjs`, `scripts/migration-rollback-check.mjs`, staging migration tests, acceptance scripts, and test harness migration lists.

## Local checks and evidence

| Check | Command | Exit | Result |
|---|---|---|---|
| Syntax | `node --check` on edited core files and new test | 0 | pass |
| Mission 197 dedicated | `node --test tests/mission-197-approval-recovery.test.mjs` | 0 | 10/10 pass |
| Focused remediation/regression | `node --test tests/mission-197-approval-recovery.test.mjs tests/mission-195-approval-lifecycle-integrity.test.mjs tests/mission-193-mission-192-remediation.test.mjs tests/mission-approval-nonces.test.mjs tests/staging-migrate.test.mjs tests/migrations.test.mjs tests/migrations-integrity.test.mjs tests/migration-rollback.test.mjs tests/staging-migrate-admission.test.mjs tests/command-routes.test.mjs tests/mission-authorization-routes.test.mjs` | 0 | 107/107 pass |
| Gateway/OpenAPI/owner/workforce focused | `node --test tests/mission-openapi.test.mjs tests/mission-http.test.mjs tests/ax-workforce-runtime.test.mjs tests/ax-workforce-durable.test.mjs tests/mission-022-acceptance.test.mjs tests/mission-approval-crypto.test.mjs tests/mission-approval-gate.test.mjs tests/ax-owner-security.test.mjs tests/ax-owner-approval-acceptance.test.mjs tests/ax-gateway-mission-client.test.mjs tests/ax-gateway-task-client.test.mjs tests/ax-gateway-provisioning.test.mjs` | 0 | 109/109 pass |
| Gateway OpenAPI committed document | `node --test tests/ax-gateway-openapi.test.mjs` | 0 | 4/4 pass |
| Mission pipeline | `node --test tests/mission-pipeline.test.mjs` | 0 | 8/8 pass |
| Worker transport/gateway batch | `node --test tests/habitat-worker-transport.test.mjs tests/habitat-worker-preflight-staging.test.mjs tests/ax-task-deliveries.test.mjs tests/ax-gateway.test.mjs tests/ax-gateway-task-client.test.mjs` | 0 | 105/105 pass |
| Full suite — no dependencies installed | `node --test tests/*.test.mjs` | 1 | 3,175 tests; 3,130 pass; 45 fail; 0 skipped; all 45 failures missing `express`/`ffmpeg-static` |
| Full suite — implementation worktree with CI-equivalent dependencies | `npm install --ignore-scripts --no-audit --no-fund --no-package-lock && node --test tests/*.test.mjs` | 0 | 3,571 tests; 3,571 pass; 0 fail; 0 skipped |
| Full suite — clean archive with CI-equivalent dependencies | `git archive HEAD \| tar -x -C /tmp/m197-clean-final && cd /tmp/m197-clean-final && npm install --ignore-scripts --no-audit --no-fund --no-package-lock && node --test tests/*.test.mjs` | 0 | 3,571 tests; 3,571 pass; 0 fail; 0 skipped |

No test was deleted, skipped, or weakened. `tests/mission-pipeline.test.mjs` updated its startup inspection count from 4 to 6 to account for the two additional 0044 capability SELECTs; the assertion still requires all statements to be read-only `SELECT`s and no DDL. `tests/ax-gateway.test.mjs` updated only the pre-interruption fixture payload to match the real gateway route (external delivery task); all assertions are unchanged.

## CI evidence

- Report-pack head `d07c38a122dc2190a13e7fb74f97c0117bdf15e4`: AX PR checks run `49952100755` failed at step `Durable task acknowledgment and worker transport tests` (1 fixture compatibility failure, fixed by `692c22a0`). Root cause: existing `tests/ax-gateway.test.mjs` interruption fixture used a different intake payload (`validated.spec` without the gateway's external task) than the real route; M196-NEW-03 payload-bound idempotency correctly rejected it.
- Exact code/report-update head `e7a23a606a7570c760992b6d2ae579e4f9061843`: all CI checks pass. AX PR checks run `49954377302` (job `153973827337`, `AX status, authorization and command tests`) conclusion **success**; Habitat Build Test run `49954377215` (job `153973827450`, `test`) conclusion **success**. Both check suites report head SHA `e7a23a60` and PR #327; the workflow push did not trigger push events, so runs were triggered by reopening the draft PR.
- The report/CI evidence commit (child of `e7a23a60`) is report-only and carries the same code as `e7a23a60`; its exact-head CI result is recorded on draft PR #327.

## Remaining limitations

- The repository has no `package-lock.json`; a bare-suite run without dependencies has 45 environmental `ERR_MODULE_NOT_FOUND` failures (`express`, `ffmpeg-static`). With CI-equivalent dependencies installed without creating a lockfile, the full suite passes 3,571/3,571 (worktree and clean archive).
- SQLite (`node:sqlite`) proves local SQL behavior only; it does not prove Cloudflare D1 behavior. D1 concurrency, ambiguous commit, trigger, and constraint behavior require the owner-gated staging validation plan.
- O-03: a privileged SQL writer can still alter mission/task/approval records within trigger-permitted transitions. Triggers enforce invariants and reject many direct mutations, but they do not authenticate owners, verify signatures, or prove caller identity. Reduce privileged database access and protect credentials as recommended in `AX-MISSION-197-D1-VALIDATION-PLAN.md`.
- No remote D1 migration, staging/production validation, deployment, merge, worker/scheduler activation, or live task/approval execution was performed.

## Deliverables

- `AX-MISSION-197-REPORT.md`
- `AX-MISSION-197-ROOT-CAUSES.md`
- `AX-MISSION-197-CRASH-RECOVERY.md`
- `AX-MISSION-197-OWNER-VERIFIER-WIRING.md`
- `AX-MISSION-197-OUTBOX-INTEGRITY.md`
- `AX-MISSION-197-APPROVAL-IDENTITY.md`
- `AX-MISSION-197-NONCE-REVOCATION.md`
- `AX-MISSION-197-RESPONSE-REDACTION.md`
- `AX-MISSION-197-EXECUTION-STATE.md`
- `AX-MISSION-197-D1-VALIDATION-PLAN.md`
- `AX-MISSION-197-REGRESSION-MATRIX.md`
- `AX-MISSION-197-REPORT.sha256`
