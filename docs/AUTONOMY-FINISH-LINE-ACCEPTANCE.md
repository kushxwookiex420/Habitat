# Habitat autonomy finish line — Mission 079

**Repository:** `kushxwookiex420/Habitat`  
**Target:** `staging/integration`  
**Last evidence review:** 2026-12-09 UTC

This document separates implementation and test evidence from live deployment evidence. A passing test suite is not proof that the live service is autonomous.

## Evidence labels

| Label | Meaning |
|---|---|
| TESTED | Repository code exercised by automated tests on the named commit/PR head. |
| SIMULATED | A test used SQLite, fake D1 transport, mocked providers, or simulated process failure rather than the live service. |
| LIVE | Read-only observation from the named deployed staging service and time. |
| OWNER | Requires an explicit owner action or approval. |
| NOT PROVEN | No evidence currently supports the claim. |

## Current verified milestones

### Mission 079 — execution control enforcement

**PR #244 merged** as `664c5db15bf678d334f0510715927788c90f574e` (head `dc7ffdd78e5752b83e56c60da27f1566d9f66f8f`; base `9621bcd3f3fcb75a1909157c63726148ac6dcffe`).

One execution-control plane is created in `server.mjs` and passed through workforce runtime, mission service, mission engine, fallback mission runtime, and device command bridge. Only an affirmative `{ ok: true, state: "running" }` permits new work. Missing, malformed, unreadable, uninitialized, paused, stopped, and unknown states fail closed.

The mission engine rechecks control at admission and execution boundaries, including after assignment, ledger and lease reads, lease acquisition, and immediately before the executor. A pause does not pretend to cancel an already-started external side effect; it prevents later admissions and lets the active attempt settle.

Conditional control writes use one atomic `UPDATE ... WHERE version = ? RETURNING version` receipt. A zero-row or unreadable receipt is a conflict, not a success inferred from a later read.

If a task attempt is admitted but never reaches the executor, its intended settlement is persisted under the exact idempotency key. A failed or unconfirmed settlement retains a durable marker and blocks new assignment. Recovery retries only that exact settlement, never overwrites terminal ledger rows, reads the row back, and clears the marker only after durable confirmation.

**TESTED on PR #244 head:**
- Mission 079 atomic control-write race suite: 4/4.
- Mission 079 settlement-recovery suite: 6/6.
- Mission 079 task-admission pause suite: 9/9.
- Mission 079 engine-control suite: 18/18.
- Related control, engine, lease, release, and restart group: 204/204.
- Full `npm test`: 2519/2519 on `dc7ffdd78e5752b83e56c60da27f1566d9f66f8f`.
- PR-head GitHub Actions: AX PR checks and Habitat Build Test both succeeded.

**SIMULATED / NOT PROVEN:** control-plane and settlement persistence were exercised against SQLite DDL; D1 response-shape handling used a fake D1 endpoint. A live D1 deployment/write, simultaneous live cross-process writers, and cancellation of an already-issued external side effect were not proven.

### PR #246 — executor status truthfulness

**PR #246 merged** as `4160784d81218eb2528f1d09951ff4d53edbefd7` (head `357248ba92adea5b13d9bb2ab7a01c0cb9ae0ab5`).

`/system/status` now applies the same normalized exact-`true` rule as the activation gate for `NEXUS_RUNTIME_ENABLED`. Values such as `1`, `yes`, and `on` no longer make status report the executor enabled when activation would refuse it.

**TESTED on PR #246 head:** regression tests cover truthy aliases, case/whitespace normalization, and disabled values. Both AX PR checks and Habitat Build Test succeeded on the exact PR head.

This is a reporting correction, not an activation change.

## Autonomy loop status

| Stage | Implementation / evidence | Current status |
|---|---|---|
| GOAL | Owner can submit an objective/mission; durable mission record. | TESTED. Autonomous goal selection is NOT PROVEN; goals still originate from the owner. |
| ADMISSION | Route/runtime gates plus Mission 079 engine-level gates. | TESTED. Refusal paths fail closed. |
| PLAN | Mission planning and task graph; provider behavior tested with mocks. | TESTED/SIMULATED. No independent budget validation of every plan is claimed. |
| ASSIGN | Durable workforce assignments and leases with failure cleanup. | TESTED/SIMULATED against repository persistence tests. |
| EXECUTE | Durable execution ledger and idempotency; uncertain attempts are not blindly retried. | TESTED/SIMULATED. Real provider side effects at staging are NOT PROVEN. |
| VERIFY | Independent verifier selection and durable evidence. | TESTED. External-system re-reading is NOT PROVEN for all adapters. |
| CHECKPOINT | Durable checkpoint storage and process-restart tests. | TESTED/SIMULATED across separate processes. |
| RECOVER | Lease, assignment, settlement, and hard-restart recovery paths. | TESTED/SIMULATED. A live Render hard-restart acceptance is OWNER / NOT PROVEN. |
| SELECT NEXT WORK | Bounded scheduler and operational reader; manual tick cannot silently enable recurring scheduling. | TESTED. Recurring scheduling remains intentionally disabled. |
| LEARN / IMPROVE | Improvement components and approval-gated actions exist. | NOT PROVEN as a continuously operating self-improvement loop. |
| REVENUE | Lead research and offer drafts exist. A local static-site generator builds two self-contained sample business sites and verifies links, metadata, accessibility basics, and file digests; it does not publish, submit forms, or contact anyone. | Site-generation component TESTED; customer acquisition, paid delivery, and recurring revenue NOT PROVEN. |

## Live staging evidence — 2026-12-09 UTC

Render read-only inspection identified service `habitat-staging-e3ie` (`srv-dc2gddek1f9s73fu1gi0`):
- Branch: `staging/integration`.
- Auto-deploy: off.
- Plan: free, Oregon.
- Render reported the last live deployment as `c56c8b46fe355176baa4fe250dcf31985c6db61a`, predating Mission 079 and PR #246.
- Render startup logs from the live `c56c8b46` deployment at 2026-12-09 02:18 UTC show the service listening and the workforce/mission stores initialized. A scheduler tick completed with `claimed: 0`, `completed: 0`, `failed: 0`, and `recovered: 0`.
- The same startup snapshot reported `providerGateway.readyForDispatch: false`: zero provider adapters, provider execution disabled, verifier mode `refuse_all` / unavailable, and migration `0032_ax_artifacts` tables missing. Mission artifacts therefore fell back to local filesystem storage and were explicitly non-durable.
- An independent TinyFish fetch at approximately 2026-12-09 07:05 UTC returned HTTP 503 for `/health`, `/system/status`, and `/system/autonomy`. Render's deploy API simultaneously reported the latest deployment as `live`; the last seven days of Render events showed no `server_failed` event after 2026-12-04; the deployed `/health` handler returns 200 directly; and there were no matching app request logs or `SYSTEM_STATUS_FAILED` / `SYSTEM_AUTONOMY_FAILED` records for the external fetch. The 503 is therefore **EXTERNALLY OBSERVED, SOURCE UNRESOLVED** — likely before the request reaches the app or in an intermediary, but not proven. External health acceptance remains NOT PROVEN.

**Conclusion:** the new Mission 079 and PR #246 safeguards are merged in GitHub but are NOT live-verified on staging. The last deployed build is older and its own startup evidence proves that no mission was dispatched: provider adapters, durable artifact schema, and verifier readiness are blockers; provider execution is gated off. The later HTTP 503 also needs explanation before acceptance. No deployment, restart, environment change, D1 write, live tick, or schedule activation was performed during this review.

Production was not changed; its deployed baseline remains older than the staging security work.


## Cross-system acceptance audit — 2026-12-09 07:00 UTC

This section records the latest read-only runtime and security review. It does not authorize a deployment, migration, provider call, or schedule activation.

### Live runtime snapshot

The staging service remains deployed at `c56c8b46fe355176baa4fe250dcf31985c6db61a`; no newer deployment was found. Read-only startup/status logs report:

- **Device command bridge:** ready and durable; per-device tokens enabled; one owner device registered; worker/runtime started. The most recent logged tick claimed 0 tasks.
- **Workforce:** initialized and verified, but `running: false`; zero steps recorded and no last step timestamp. The log explicitly says no scheduler step has used the workforce.
- **Missions:** 9 stored missions — 4 completed, 3 failed, 1 approval-required, 1 blocked. Eight approvals/attention items remain. These are stored historical/runtime counts, not evidence of a currently executing mission.
- **Provider gateway:** `readyForDispatch: false`; execution disabled; zero provider adapters; verifier `refuse_all` / unavailable.
- **Artifacts:** migration `0032_ax_artifacts` is absent. The four artifact tables are missing, so mission artifacts use a local filesystem fallback and are explicitly non-durable.

- Render's seven-day event history contains repeated staging `server_failed` events on 2026-12-04 with `nonZeroExit: 1` and `evicted: false`; no OOM/eviction reason was reported in those events. Subsequent builds/deploys succeeded, and no newer `server_failed` event appeared through 2026-12-09 07:05 UTC. The historical exit cause is not established from event metadata alone.

- **Render resource samples:** one instance; CPU samples around 0.8–1.0%; memory samples rose from about 55 MB to 61 MB during the sampled 20-minute interval. These are samples, not peak-capacity proof. HTTP metrics returned no data series.

**Live conclusion:** the service process and device bridge are running, but the workforce is not executing scheduled steps and the provider gateway refuses dispatch. Durable artifacts and independent verification are not ready. No live mission acceptance has been demonstrated.

### API security and phone integration

The audit distinguished deployed production code, deployed staging code, and the current staging branch:

- **Production deployment** remains at `0d5eb6e4ab2eb62ee044f2b7708af8a1c250b788`. Its deployed content engine does not mount the staging `content-auth` guard; production content routes therefore remain unprotected by that guard. Production has not been changed.
- **Live staging deployment** `c56c8b46` does mount the original `HABITAT_CONTENT_API_TOKEN` guard. The Render staging environment key list does not contain that variable, so guarded `/content/*` requests fail closed with 503 until an accepted credential is configured. No secret values were read.
- **Current staging branch** has an authorization check for explicit AX chat commands, but ordinary `/chat` remains public. Legacy `/tasks` routes and the product research/render route families lack a shared authorization boundary.
- The Android `BrainAdapter` was not forwarding the paired-device headers and used a different device identity from `AndroidDeviceBridge`. That meant the phone's stored pairing credential was not consistently used by chat/task/content calls or the foreground heartbeat.

**PR #250 — draft, unmerged:** adds shared owner/paired-device authentication to chat, legacy tasks, orchestration, diagnostics, and product-generation APIs; extends content authorization to paired-device and scheduler-scoped credentials; prevents scheduler/content credentials from approving or publishing; requires explicit confirmation for approval/publish/inbox upload; binds signed owner requests to HTTP method and path; and wires the Android client to its existing paired-device credential and shared device ID.

Exact PR head: `9c9a6471d3bf733742761b8d705fbcca06366fe6`.

**TESTED on that exact head:** 2,530 total Node tests; 2,510 passed, 0 failed, 20 skipped. Application/pipeline checks, migration checks, OpenAPI checks, and AX status/authorization/command checks succeeded. **Android APK compilation is NOT TESTED**; the existing APK workflow is manual-dispatch/push-triggered and was not run for this PR.

Before any production deployment of the new guards, the scheduled production content/product workflows must send the scheduler-scoped credential. The production Render environment has the `HABITAT_AUTONOMOUS_SCHEDULER_TOKEN` key; the staging environment does not. The `HABITAT_CONTENT_API_TOKEN` key is absent from both services. The staging environment also lacks `HABITAT_TOKEN_ENCRYPTION_KEY`, matching the startup log that the TikTok token vault is unavailable; production has that key. Staging D1 binding keys are present and runtime logs report D1 ready, but TikTok OAuth cannot be marked connected until an independent staging encryption key is configured. GitHub secret availability was not verified. No values were read or exposed.


### Scheduler notification contract defect

A Render app log recorded `AX_SCHEDULER_NOTIFY_FAILED notifications.notify is not a function` at 2026-12-09 00:53 UTC. Read-only source inspection of the **currently deployed** `c56c8b46` confirms the mismatch: `device-command-bridge.mjs` passes `createNotificationService()` to `createSchedulerService()`, but the durable service exposes `record()`, not `notify()`. The scheduler calls `notifications.notify()` and catches the resulting TypeError. This can lose scheduler owner-attention notifications even though the tick continues.

**PR #251 — draft, unmerged:** adapts the scheduler to accept the durable `record()` interface while retaining compatibility with `notify()` and function adapters. It adds a regression test using the actual notification service and a durable repository test double. Exact head `3e2c0b08099b5e0a2d89bc634a1fcd06d4ecdc0b`; CI was queued at the time of this audit. Until this fix is merged and deployed to staging, scheduler-driven owner alerts are NOT ACCEPTED.

### Migration and review queue

- **PR #248:** owner-only, manual staging migration workflow for `0032_ax_artifacts`; open and mergeable; required CI checks passed. The workflow has not been dispatched and no D1 migration was applied.
- **PR #249:** corresponding owner-gated workflow placement on `main`; open draft and mergeable. No workflow dispatch or migration occurred.
- **PR #247:** this acceptance-document update; open.
- **PR #250:** API security and Android credential integration; open draft. No merge or deployment occurred.
- **PR #251:** scheduler notification contract fix; open draft. No merge or deployment occurred.


### Revenue-delivery component

The current staging branch contains `scripts/build-business-site.mjs` and `tests/mission-073-outcome-sites.test.mjs`. The tests verify two distinct sample business briefs, refusal of incomplete briefs, self-contained HTML/CSS/JS output, internal link targets, metadata, and SHA-256 manifest digests. The generated contact section explicitly sends nothing; no form, tracking request, external asset, publishing, or outreach is performed.

This is a **TESTED local delivery artifact**, not a customer deployment. The lead-to-paid workflow, customer acceptance, payment collection, support, and recurring revenue remain NOT PROVEN.

### Open pull-request backlog and branch reconciliation

A read-only GitHub inventory at 2026-12-09 07:03 UTC found **48 open pull requests**, compared against the unchanged `staging/integration` head `4160784d81218eb2528f1d09951ff4d53edbefd7`. PRs #247–#250 are the current acceptance/security/migration work queue. The remaining open PRs span autonomy, scheduler, Android bridge, provider, revenue, and older audit work.

Commit-graph comparisons show that several recent branches are **diverged** from the current staging branch rather than clean ancestors of it:

| PR | PR commits not in current staging graph | Staging commits not in PR graph | Interpretation |
|---|---:|---:|---|
| #241 | 16 | 10 | Diverged; requires file-level reconciliation. |
| #239 | 6 | 25 | Diverged; requires file-level reconciliation. |
| #223 | 30 | 47 | Diverged; substantial integration work remains to classify. |
| #189 | 9 | 190 | Stale/diverged health-watch branch; inspect unique files before deciding. |

Additional comparisons show PRs #196, #197, and #198 are stacked on separate mission branches and are not simply contained in PR #223; their heads retain 2, 5, and 8 commits respectively that are not in the #223 head's commit graph.

These are **commit-graph counts, not proof that every unique commit represents a still-needed feature**. Equivalent changes may have been cherry-picked or rewritten. Each branch needs a file-level diff and test/dependency review before merge or closure. Do not mass-merge or mass-close the backlog. Classify each PR as: integrated, unique and required, superseded, duplicate, or obsolete; then reconcile its tests and branch base.

### Migration 0032 read-only safety review

The SQL in `migrations/0032_ax_artifacts.sql` was reviewed: it is additive (`CREATE TABLE` / `CREATE INDEX`) and contains no `DROP`, `DELETE`, or `UPDATE` statements. It creates the four durable artifact tables and three indexes required by the artifact store.

The PR #248 workflow is manual-dispatch only, owner-only, pinned to `staging/integration`, requires the exact `apply-0032-staging` confirmation, checks that the staging D1 identity differs from production, requires a verified restore point, and runs post-migration table/index checks. The runner is constrained to the exact migration file. This is a **reviewed safety design**, not an applied migration. D1 remains unchanged until the owner explicitly approves and dispatches it.

### Updated readiness conclusion

Habitat has a substantial tested control/recovery foundation, but it is **not ready for autonomous live execution**. The current live staging runtime still lacks provider adapters, a usable independent verifier, and durable artifact schema; the workforce has not executed a scheduler step; scheduler durable state still requires reconciliation; the live scheduler notification adapter is defective until PR #251 is accepted; and no bounded live mission has passed acceptance. PR #250 adds important security protections but is not merged or deployed, and its Android build remains unverified.

Production remains untouched. Its deployed baseline is older than the staging security work and must not be treated as security-equivalent to the current staging branch.

## Remaining acceptance gates

1. **Health acceptance:** verify `/health` and read-only `/system/status` through an authoritative path; reconcile the earlier external 503 with current Render evidence.
2. **Security acceptance:** review PR #250, run the Android APK build, then obtain owner approval before merging or deploying it to staging.
3. **D1 artifact readiness:** review PR #248; owner approval is required before dispatching the exact staging-only 0032 migration workflow. Verify all four tables and indexes afterward.
4. **Scheduler reconciliation:** read the durable scheduler row and workflow variables together; prove recurrence is disarmed before any live tick.
5. **Runtime readiness:** verify provider adapters, verifier readiness, executor gate, control plane, D1 bindings, and recovery reader without exposing secret values.
6. **Live acceptance:** owner-approved, bounded, non-production mission; verify assignment, execution ledger, independent verification, checkpoint, and final durable artifacts.
7. **Restart acceptance:** owner-approved staging restart during a controlled task, then verify settlement/recovery from durable records.
8. **Production preparation:** update production scheduled workflows to send the scheduler-scoped credential before any future production deployment; do not modify production during staging acceptance.
9. **Recurring autonomy:** keep disabled until explicit owner limits exist for interval, task/time/token budgets, allowed capabilities, provider policy, notification escalation, and stop conditions.
10. **Revenue operation:** define a no-spend, approval-gated first offer and validate the full lead-to-delivery evidence chain before any outreach or external publishing.

## Safety invariants

- Staging first. Production is not a test target.
- No spending unless separately approved.
- No merges, deployments, D1 writes/migrations, environment changes, phone actions, provider contact, outreach, or external publishing without the required explicit approval.
- Recurring scheduling stays off until explicitly enabled by the owner.
- Never treat implemented, mounted, configured, or a passing test as proof of a successful live run.
- A paused, stopped, missing, malformed, or unreadable control plane must refuse new work.


## Follow-up security review — 2026-12-09 07:35 UTC

The read-only review of the current security PR head identified two concrete integration gaps and one omitted route family. A staging-only follow-up is open as **PR #252** (head `231bd1cf3bafb83e26d3eee43c454394058b43e6`), stacked on PR #250:

- Internal autonomous content stage requests now forward the dedicated scheduler credential. Without this, the initial `/content/autonomous-run` request could pass its route-local scheduler check while its internal research/script/render calls were rejected by the newly mounted `/content/*` guard.
- `/promotion/*` is now included in the shared private API route guards; it was omitted from PR #250's route registrations even though `/promotion/plan` was in the audit's anonymous compute findings.
- The mounted-route test now asserts the promotion guard registration and the internal scheduler credential forwarding.

PR #252 is draft, unmerged, and not live-tested. Its exact-head workflow results were not yet available at this review. PR #250 is open/draft at head `376a406077a877c41cbb8dd0eae0a41e20d600f8`; AX PR checks succeeded, but its Habitat Build Test run was cancelled, so the full regression gate is not green. PR #251 remains open/draft at head `a0e71a0433493cce84a11276275de348ffddcd04` for the scheduler notification adapter fix.



**Additional PR #252 review update — 2026-12-09 07:36 UTC:** the follow-up now also distinguishes the lower-privilege `HABITAT_AX_COMMAND_TOKEN` from the owner bridge credential. The command token is attributed as `ax_command`, not `owner:bridge`, and content approval/publish/inbox controls reject that identity. Regression tests were added for this privilege boundary. Exact PR #252 head: `a739e828d31926e6a2be59965cc5204e909f5070`. Exact-head CI has not yet reported results.

**AUTH-001 remains incomplete.** PR #252 does not close: command-token versus owner privilege separation; owner-only authorization for legacy mission approve/revoke; bounded model/provider budgets and concurrency; or the full route-by-route P0/P1 audit matrix. No merge, deployment, D1 operation, environment change, provider call, phone action, publish, recurring schedule activation, or spend was performed.


## Integration update — 2026-12-09 08:35 UTC

The staging branch advanced after this audit. The following changes were merged into `staging/integration` (GitHub only; no Render deploy, D1 migration, provider dispatch, or recurring schedule activation):

| PR | Merge commit | Scope |
|---|---|---|
| #255 | `fd668ceb314fcb603531b50b2c389d51a479b0eb` | Owner-attestation replay cache refuses overflow rather than evicting an unexpired nonce. |
| #256 | `e30e77caeb6155035e0eff0e4edea21de6f91803` | AUTH-001 route authentication consolidation and paired-device credential forwarding. |
| #257 | `1bd9c19c15a4eec2bc8897ce8850912d9432ed6d` | Durable workforce owner-approval nonce replay protection. |
| #258 | `1fae914213d697b7717ee42c08b868eeccf2f5c0` | Atomic browser approval claim before consequential action execution. |
| #251 | `001a3a55dcc454142a4ddb3d0728ab6c10f64564` | Scheduler owner alerts now adapt to the durable notification `record()` contract and failed notification writes degrade the tick. |

**Integrated test evidence:** Habitat Build Test succeeded on the #258 merge candidate `1fae914213d697b7717ee42c08b868eeccf2f5c0`: 2,558 tests, 2,538 passed, 0 failed, 20 skipped. It also succeeded on the subsequent #251 staging merge candidate `001a3a55dcc454142a4ddb3d0728ab6c10f64564`: 2,560 tests, 2,540 passed, 0 failed, 20 skipped. These are repository CI results, not live deployment acceptance.

**Current staging head:** `001a3a55dcc454142a4ddb3d0728ab6c10f64564`.

**Deployment remains unchanged:** Render staging service `habitat-staging-e3ie` still has auto-deploy disabled and its last live deployment remains `c56c8b46fe355176baa4fe250dcf31985c6db61a`. The new security and scheduler changes are therefore merged and tested in GitHub but are not yet live.

**Remaining blockers before a bounded live autonomy run:**
1. Migration 0032 is still unapplied; the durable artifact tables are absent. PR #248 is merged into `staging/integration` as `2cadc49ab0d78514719d289c4bb3a6cba817b729`, adding the owner-only, manual staging migration workflow definition. It has not been dispatched and no D1 write occurred. PR #249 places the workflow on `main` so GitHub can dispatch it; that is a separate non-staging merge and is not authorized by staging-only approval.
2. The live provider runtime still receives no provider adapters from `server.mjs`; `readyForDispatch` remains false. Provider execution must remain off until a specific adapter and zero-spend or separately approved budget policy are verified.
3. The durable artifact verifier cannot initialize until migration 0032 is applied and its schema is read back successfully.
4. The earlier external HTTP 503 remains unresolved; health and read-only status must be checked again after an approved staging deployment.
5. Recurring scheduling remains disabled. A one-shot, bounded, owner-approved staging mission and restart/recovery acceptance are still required before recurrence can be considered.

No production change, Render deployment/restart, D1 write/migration, environment/secret change, provider request, phone action, outreach, external publishing, spend, or recurring schedule activation was performed during this integration update.
