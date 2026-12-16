# AX Mission 191 — Comprehensive Mission-State Transition Security Remediation Report

Date: 2026-12-16  
Repository: `kushxwookiex420/Habitat`  
Mission: 191 — remediate all six Mission 190 mission-transition findings on PR #323

## Verdict

**READY FOR INDEPENDENT MISSION 192 AUDIT — NOT READY FOR MERGE, DEPLOYMENT, MIGRATION, OR ACTIVATION**

Mission 191 establishes one canonical mission-transition policy, one explicit repository transition operation, and migration 0042 database guards. Every Mission 190-reported mission bypass is rejected on the fixed implementation, rejected transitions leave mission, task, delivery, and event state unchanged, all local verification passes, clean-archive verification passes, and exact-head CI passed on the implementation commit. Mission 191 does **not** claim security from its own tests; independent Mission 192 verification is required.

## 1. Exact baseline and implementation state

| Item | Value |
|---|---|
| Target PR | #323, `mission/189-atomic-mission-advancement` |
| Baseline head | `bfbd03317c623c20c7568285f2978d3a228b9ad4` |
| Baseline tree | `578d3eade2f7500b91406a833a95b82bda55806b` |
| Baseline verification | Head and tree matched before edits; parent `8dbaff13c583b22bb66e60aadca3bd548a5bd1d4`; baseline worktree preserved at `wt-190-audit` |
| Mission 191 branch | `mission/191-authoritative-transition-security` |
| Mission 191 worktree | `wt-191`, based directly on the verified baseline head |
| Implementation commit SHA | `1892814c5df4f7ac11e4b22a557e51a5415301cb` |
| Implementation commit tree | `ee1a4dfd0d6f5a5b1dfbcd5db8919d9ad19d6fad` |
| Parent of implementation commit | `bfbd03317c623c20c7568285f2978d3a228b9ad4` |
| Draft PR | #324 `https://github.com/kushxwookiex420/Habitat/pull/324`, base `mission/189-atomic-mission-advancement`, draft/open/unmerged |
| PR #321 at start and end | open, draft, unmerged, unchanged: head `mission/185-task-recovery-migration@6e1c2724adba039c8cf90063dee87db14f5e48bb`, base `mission/184-read-scope@2bbb6306613cc0b58106dc7e00da3e0122204a44` |
| PR #322 at start and end | open, draft, unmerged, unchanged: head `mission/187-stale-worker-completion-fix@8dbaff13c583b22bb66e60aadca3bd548a5bd1d4`, base `mission/185-task-recovery-migration@6e1c2724adba039c8cf90063dee87db14f5e48bb` |
| PR #323 at start and end | open, draft, unmerged, unchanged: head `mission/189-atomic-mission-advancement@bfbd03317c623c20c7568285f2978d3a228b9ad4`, base `mission/187-stale-worker-completion-fix@8dbaff13c583b22bb66e60aadca3bd548a5bd1d4` |
| Branch history | Implementation commit `1892814c...` on top of baseline `bfbd0331...`; a documentation-only commit on top of it adds the seven Mission 191 deliverables to PR #324. The implementation commit and tree above are the exact implementation verified locally and by CI. |

## 2. All six Mission 190 findings: baseline reproduction and fixed outcome

| Finding | Baseline reproduction | Fixed result | Evidence |
|---|---|---|---|
| **M190-F-01** `/ax/v1/recover` bypass | Baseline `/ax/v1/recover` converted blocked v2 -> running v4 HTTP 200 and blocked v2 -> completed v5 using a durable completed CI delivery HTTP 200. Baseline `baseline-recover-running.json` / `baseline-recover-completed.json`; M191-01/02 fail on baseline. | Blocked mission remains blocked v2, task pending, version unchanged, no events. `/ax/v1/recover` reports `recovered:0` and `deliveryRecovery.scanned:0`; it does not reactivate or complete. M191-01/02 pass; audit scripts fixed output show blocked v2 preserved. | `m191-evidence/baseline-recover-*.json`, `m191-evidence/fixed-audit-recover-*.json`, `tests/mission-191-authoritative-transition.test.mjs` M191-01/02 |
| **M190-F-02** Generic repository `save` bypass | Baseline `save({status:"completed"},2)` advanced blocked v2 -> completed with no guard; `save(..., {allowedStatuses:["blocked"]})` allowed caller-controlled whitelist. Baseline audit-core `FINDING-DB-05` and `FINDING-DB-06` failed on baseline. | `save` is metadata-only. Any status change is rejected with `mission_transition_required`; `allowedStatuses` is removed/rejected with `detail:"allowedStatuses_removed"`. Only explicit `transition(record, expectedVersion, options)` can change status, applying policy plus exact CAS. M191-03/04 pass; fixed audit-core FINDING-DB-05/06 pass. | `d1-mission-repository.mjs`, M191-03/04, `m191-evidence/fixed-m190-core.tap` |
| **M190-F-03** Direct engine, graph runtime, legacy pipeline bypasses | Baseline `engine.execute` advanced/overwrote blocked, cancelled and superseded missions; graph runtime advanced blocked -> completed; legacy pipeline repair resumed blocked. Baseline audit-core `FINDING-ENG-05/06/07` failed; graph suite `FINDING-GRAPH-10` failed. | Engine `execute`/`advance` accept only canonical active statuses (`planned`, `running`); graph runtime refuses inactive advance/cancel, uses explicit transition; legacy pipeline uses explicit bounded repair only from `failed`/`verification_failed` to `running` and never from blocked. M191-05/06/07/08 pass; fixed graph suite passes; fixed audit-core ENG-05/06/07 pass. | `ax-mission-engine.mjs`, `ax-mission-graph-runtime.mjs`, `mission-pipeline.mjs`, M191-05..08, `m191-evidence/fixed-m190-graph.tap`, `m191-evidence/fixed-m190-core.tap` |
| **M190-F-04** Noncanonical status whitelist | Baseline accepted caller-controlled status lists and noncanonical statuses such as `"working"` in some paths; database had no canonical status constraint. | Canonical set is derived once from `MISSION_STATUSES`: `planned, running, blocked, verification_failed, approval_required, completed, rejected, failed`. `queued`, `working`, `approved`, `cancelled`, `canceled`, `superseded`, unknown, missing, empty, mixed-case and whitespace statuses are rejected by policy, repository, engine and migration 0042. M191-09 and canonical-policy test pass. | `ax-mission-transition-policy.mjs`, migration 0042, M191-09, M191 canonical policy test |
| **M190-F-05** Coercive expected-version validation | Baseline `Number(expectedVersion)` accepted `"1"`, `"1.0"`, `" 1 "`, `true`, `"true"` and fractions as version values (baseline version-coercion survey). | Expected version must be a JavaScript `number` that is a positive integer (`Number.isInteger(value) && value >= 1`). Missing, null, undefined, strings, booleans, fractions, negative, zero, NaN, Infinity, objects and malformed requests are rejected at repository, gateway `/complete`, and direct engine. M191-10 passes for every case. | `ax-mission-transition-policy.mjs:validateExpectedVersion`, `d1-mission-repository.mjs`, `ax-gateway.mjs`, M191-10 |
| **M190-F-06** Completion/event consistency | Baseline audit-core `audit-CONSISTENCY-12` failed: an event insertion failure after completion could be reported as success or leave an incomplete durable result. | Transition to `completed` requires a matching unconsumed ledger row containing `mission.completed`; migration 0042 consumes the ledger and inserts mission events in the same SQL statement transaction as the mission UPDATE. Event failure rolls back the transition; retry is deterministic and repeated delivery does not duplicate the completion event. Repository/engine surface `mission_completion_event_not_durable`/`mission_event_not_durable` instead of success. M191-11/12 pass. | migration 0042 `habitat_ax_missions_transition_audit` + completion requirement, `d1-mission-repository.mjs`, M191-11/12 |

## 3. Every changed state-writing path

| Path | Change |
|---|---|
| `ax-mission-transition-policy.mjs` (new) | Single canonical status source, explicit transition types (`execute`, `external_outcome`, `owner_approval`, `repair`), explicit source/destination policies, actor/reason/authority/evidence validation, strict version validation, SQL status list derived from one constant. |
| `d1-mission-repository.mjs` | `save` metadata-only and rejects status changes and `allowedStatuses`; new explicit `transition(record, expectedVersion, options)` with policy validation, exact CAS, transition ledger insert/consume, atomic mission events, trigger error mapping, legacy-schema fallback; `create`/`createWithClaim` require canonical status and integer version; `verifySchema` reports `transitionReady` and `transitionTriggersReady`; migration DDL/trigger constants exported for checks. |
| `migrations/0042_ax_mission_transition_security.sql` (new) | Additive transition ledger table/index plus insert, metadata-update, transition-policy, completion-event, atomic audit/event, and ledger immutability triggers. |
| `ax-mission-engine.mjs` | All persistence goes through `persist()` which selects metadata save only for status-preserving writes and explicit `transition` for every status change; engine `execute`/`advance` active-only; direct blocked/terminal execution refused; `attachExternalOutcome`, completion/failure, repair, approval and external outcomes use exact CAS transitions with evidence/events; completion event failure returns truthful failure and persisted status rather than false completion. |
| `ax-mission-graph-runtime.mjs` | Canonical status imports, inactive advance refusal, explicit `missions.transition` for status changes and completion event, inactive cancellation refusal, safe failed-cancel replay only for already-stopped graph shape. |
| `mission-pipeline.mjs` | Explicit repair transition from `failed`/`verification_failed` to `running`; refuses blocked; `repairRefused` guards escalation event so failed repair does not append events. |
| `ax-task-deliveries.mjs` | Canonical active mission statuses from the single source; strict integer fencing-version validation in replay/lease predicates; phantom statuses removed. |
| `ax-gateway.mjs` | `/ax/v1/tasks/:id/complete` accepts omitted fencingVersion for existing worker compatibility but rejects explicitly supplied null/non-number/non-integer/negative values; `/ax/v1/recover` returns 409 when delivery recovery is not ok; verified completion requires no pending completion event; task completion passes through engine/repository transition boundary, never authorizes a mission transition independently. |
| `ax-mission-runtime.mjs` | Audited: reconcile already filters active statuses `planned`/`running`; no direct status writer added. |
| Scheduler/worker paths | Scheduler invokes mission runtime/graph runtime/engine boundary; `scripts/scheduler-mission-acceptance.mjs` conflict injection updated to the explicit transition boundary; full scheduler acceptance passes (12/12 checks via its suite). |
| Tests/scripts | Legacy tests updated where they asserted removed blocked auto-resume or direct save status changes; migration check/rollback and staging exact-scope allowlists include 0042; new M191 adversarial suite uses the actual full migration chain and real repository/engine/graph/gateway. |

## 4. Verification results (baseline vs fixed kept separate)

### Baseline evidence (from untouched PR #323 head/tree)

- `m191-evidence/baseline-m190-core.tap`: 22 tests, 16 pass, **6 finding failures** (`FINDING-DB-05`, `FINDING-DB-06`, `FINDING-ENG-05`, `FINDING-ENG-06`, `FINDING-ENG-07`, `audit-CONSISTENCY-12`).
- `m191-evidence/baseline-m190-graph.tap`: 1 test, 0 pass, **1 finding failure** (`FINDING-GRAPH-10`).
- `m191-evidence/baseline-recover-running.json` and `baseline-recover-completed.json`: both `/ax/v1/recover` attacks reproduced HTTP 200 with blocked -> running/completed overwrite.
- `m191-evidence/baseline-m188-adversarial.tap`: Mission 188 adversarial suite 22/22 pass on baseline.
- Recorded Mission 190 baseline M189 suite result: 16 tests, 7 pass / 9 fail (M189-01..04,06,07,10,12,14); preserved in `AX-MISSION-190-*` evidence.

### Fixed implementation results

All commands ran in `/workspace/chats/4a9357279eb9229421093cb8/wt-191` unless noted. The implementation commit is `1892814c5df4f7ac11e4b22a557e51a5415301cb`, tree `ee1a4dfd0d6f5a5b1dfbcd5db8919d9ad19d6fad`.

| Check | Exact command / scope | Result | Exit | Log |
|---|---|---|---|---|
| Mission 191 suite | `node --test --test-reporter=tap tests/mission-191-authoritative-transition.test.mjs` | 14 tests (18 required cases) pass / 0 fail | 0 | `m191-evidence/m191-m189-m191.tap` |
| Mission 189 suite | `node --test --test-reporter=tap tests/mission-189-atomic-mission-advancement.test.mjs tests/mission-191-authoritative-transition.test.mjs` | 30 pass / 0 fail (16 M189 + 14 M191) | 0 | `m191-evidence/m191-m189-m191.tap` |
| Mission 188 adversarial suite | `cd m188-audit && AUDIT_ROOT=.../wt-191 node --test --test-reporter=tap adversarial.test.mjs` | 22 pass / 0 fail | 0 | `m191-evidence/fixed-m188-adversarial.tap` |
| Mission 190 original audit core | `cd m190-audit && AUDIT_ROOT=.../wt-191 node --test --test-reporter=tap audit-core.test.mjs` | 22 tests, 14 pass / 8 fail; 5 bypass findings pass (DB-05, DB-06, ENG-05/06/07); 8 failures are old assertions against removed `save(..., allowedStatuses)` API or stub stores lacking `transition` (audit-DB-01/02/03/04/09, audit-RACE-11, audit-CONSISTENCY-12/13). See report note below. | 1 | `m191-evidence/fixed-m190-core.tap` |
| Mission 190 original audit graph | `cd m190-audit && AUDIT_ROOT=.../wt-191 node --test --test-reporter=tap audit-graph.test.mjs` | 1 pass / 0 fail; result `mission_not_active`, row blocked v2 | 0 | `m191-evidence/fixed-m190-graph.tap` |
| Mission 190 `/recover` scripts | `AUDIT_ROOT=.../wt-191 node m190-audit/audit-recover-bypass.mjs` and `audit-recover-to-completed.mjs` | HTTP 409 rejected completion; `/recover` `recovered:0`; final mission blocked v2, task pending, events `[]` | 0 | `m191-evidence/fixed-audit-recover-*.json` |
| Receipt failure script | `AUDIT_ROOT=.../wt-191 node m190-audit/audit-receipt-failure.mjs` | HTTP 409 `delivery_transition_failed`; mission planned v1; task state changed no mission state | 0 | `m191-evidence/fixed-audit-receipt-failure.json` |
| Full test suite | `npm test` | **3545 pass / 0 fail** | 0 | `m191-evidence/m191-npmtest3.txt` |
| Syntax check | `npm run check` | pass | 0 | `m191-evidence/m191-check2.txt` |
| Migration preflight | `node scripts/migration-check.mjs` | **142/142 checks pass** | 0 | `m191-evidence/m191-migcheck2.txt` |
| Migration rollback | `node scripts/migration-rollback-check.mjs` | **107/107 checks pass** | 0 | `m191-evidence/m191-migrollback2.txt` |
| OpenAPI/contract | `npm run openapi:check` | `openapi_current`, 83 paths | 0 | `m191-evidence/m191-openapi.txt` |
| Clean archive full suite | `git archive HEAD | tar -x -C /tmp/m191-clean`; `npm test` | **3545 pass / 0 fail** | 0 | `m191-evidence/clean-npmtest.txt` |
| Clean archive check | `npm run check` | pass | 0 | `m191-evidence/clean-check.txt` |
| Clean archive migration preflight | `node scripts/migration-check.mjs` | **142/142 checks pass** | 0 | `m191-evidence/clean-migcheck.json` |
| Clean archive rollback | `node scripts/migration-rollback-check.mjs` | **107/107 checks pass** | 0 | `m191-evidence/clean-migrollback.json` |
| Clean archive OpenAPI | `npm run openapi:check` | `openapi_current`, 83 paths | 0 | `m191-evidence/clean-openapi.txt` |

Note on the original Mission 190 audit-core failures: Mission 191 intentionally changed the old Mission 189 `save(..., {allowedStatuses})` contract because Mission 191 requirement 4 explicitly requires generic save to reject every status change including caller-supplied `allowedStatuses`. The old audit tests assert the removed guarded-save acceptance and old stub engines that expose only `save`; they are not bypass findings. Mission 191 M191-03/04/11/12/13 cover the replacement contract against the real repository, engine, and full migration chain. No finding test for DB-05, DB-06, ENG-05, ENG-06, ENG-07, or GRAPH-10 fails on the fixed implementation.

### Exact-head GitHub CI (implementation commit `1892814c5df4f7ac11e4b22a557e51a5415301cb`)

Both workflow runs are associated with `head_sha = 1892814c5df4f7ac11e4b22a557e51a5415301cb`, event `pull_request`, PR #324:

| Workflow | Run ID | Job | Status / conclusion | Times (UTC) |
|---|---|---|---|---|
| `AX PR checks` (`.github/workflows/ax-pr-checks.yml`) | `49751321635` | `AX status, authorization and command tests` (job `153263200425`) | completed / **success** | 2026-12-16T08:14:56Z – 2026-12-16T08:15:30Z |
| `Habitat Build Test` | `49751321578` | `test` (job `153263204446`) | completed / **success** | 2026-12-16T08:14:56Z – 2026-12-16T08:16:46Z |

The documentation commit that adds these seven deliverables on the same branch is a docs-only child of `1892814c...`; PR #324 remains open, draft, unmerged. No other PR was modified.

## 5. Database enforcement evidence

- Migration `0042_ax_mission_transition_security.sql` is additive and installs `habitat_ax_mission_transitions` with CHECK constraints for canonical statuses and integer version progression, plus triggers:
  - `habitat_ax_missions_insert_guard` — canonical status, integer version, record_json agreement.
  - `habitat_ax_missions_metadata_guard` — status-preserving updates advance version by exactly one and keep record_json consistent.
  - `habitat_ax_missions_transition_guard` — only canonical status transitions with a matching unconsumed ledger row, nonempty reason, correct transition type/source/destination, owner attestation fields for `owner_approval`, version OLD+1 and record_json sync; completion requires a `mission.completed` event in the ledger.
  - `habitat_ax_missions_transition_audit` — consumes the ledger and inserts ledger events atomically in the same SQLite statement transaction; event insert failure rolls back mission update.
  - `habitat_ax_mission_transitions_update_guard` / `_delete_guard` — consumed ledger rows are immutable and cannot be deleted.
- M191-18 directly tests raw SQL bypass attempts and trigger rejection on the real migration-derived schema; migration preflight/rollback tests assert table/index/trigger presence, rejection behavior, and safe rollback.
- **Documented limitation:** SQLite/D1 triggers cannot authenticate a caller or verify an owner signature. A principal that can write arbitrary SQL to both mission tables can forge a consistent transition-ledger row. Application-level signed owner attestation remains the authenticating control. Legacy isolated schemas without 0042 apply policy/CAS but do not have atomic event triggers. See `AX-MISSION-191-DATABASE-ENFORCEMENT.md`.

## 6. Remaining limitations and blockers

- No live Cloudflare D1, remote migration, Render/staging/production deployment, remote worker, scheduler/queue activation, provider execution, live task, credential/permission/secret change, or spending was performed. Remote D1 trigger behavior is **UNVERIFIED** by design; local proof uses `node:sqlite` with D1-compatible SQL.
- SQLite/D1 trigger authorization limitation above; direct-SQL principal with write access to both ledger and mission tables can forge authorization. Do not claim database-level caller authentication.
- No owner-recovery transition from blocked/failed/verification_failed to running is implemented; blocked remains blocked, failed/verification_failed only has bounded `repair -> running`. Mission 191 requirement 18 is therefore satisfied by documenting "not supported" and refusing ordinary recovery.
- Legacy isolated schema fallback cannot make event insertion atomic; production/runtime must have migration 0042 applied before claiming database-enforced transition security.
- Mission 192 independent audit is required before any merge/deploy decision.

## 7. Operational boundary confirmation

No PR was merged. No Render/production deployment occurred. No remote migration was applied. No staging or production D1 database was modified or provisioned. No credential, permission, secret, or environment variable was changed. No worker, scheduler, queue, sweeper, provider execution, live task, external side effect, or spending was initiated. PRs #321, #322, and #323 were left unchanged. All work was local code/test work plus publication of draft PR #324 and read-only GitHub verification.

## 8. Deliverables (chat root and PR #324 docs commit)

- `AX-MISSION-191-REPORT.md`
- `AX-MISSION-191-ROOT-CAUSE.md`
- `AX-MISSION-191-TRANSITION-POLICY.md`
- `AX-MISSION-191-DATABASE-ENFORCEMENT.md`
- `AX-MISSION-191-ADVERSARIAL-MATRIX.md`
- `AX-MISSION-191-MIGRATION-REVIEW.md`
- `AX-MISSION-191-REPORT.sha256`

Mission 192 should verify the exact PR head and tree, reproduce all six Mission 190 bypasses on the original baseline, attempt every bypass against Mission 191 including direct SQL, repository-level, concurrent transition, and event-write failure paths, and verify no new path bypasses the transition policy without modifying Mission 191.
