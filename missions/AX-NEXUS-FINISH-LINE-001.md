# Nexus Finish-Line Completion Mission

**Mission ID:** AX-NEXUS-FINISH-LINE-001  
**Mode:** autonomous source repair + evidence gathering; staging-first; fail-closed  
**Objective:** Complete every remaining safe, in-scope repair needed to prove Habitat's end-to-end autonomy on staging. Do not stop at a plan or a list of recommendations. Inspect, repair, test, verify, document, and repeat until all safe work is complete or a concrete owner-controlled gate is reached.

## 1. Mission command

Nexus: take ownership of closing the Habitat autonomy gap. Begin by reconciling the canonical master register, mission ledger, continuity record, current repository history, open PRs, current CI, and live staging acceptance evidence. Treat the repository's current records and fresh machine evidence as authoritative; treat chat history and old reports as leads only.

Then execute the work in dependency order:
1. Identify every remaining blocker and its evidence.
2. Separate code defects, test defects, configuration defects, missing migrations, stale deployments, missing owner approvals, unavailable credentials, and external-provider/device prerequisites.
3. Repair all safe source-level defects on a new or existing isolated mission branch. Do not rewrite verified work without new regression evidence.
4. Add or update deterministic tests for every repair, including negative/fail-closed tests.
5. Run focused tests, full tests, static checks, migration graph/rollback checks, workflow parity, and OpenAPI checks.
6. Reconcile and update the canonical records with exact commits, paths, tests, evidence, blockers, decisions, and next actions.
7. Re-run the staging read-only acceptance after a staging build is explicitly deployed by an authorized owner. Compare the deployed commit with the intended commit.
8. Continue until the autonomy lifecycle is proven end-to-end or the next step genuinely requires owner authorization or an external prerequisite.

Do not finish with generic advice. Every finding must have a concrete repair, a verified closure, or a named owner gate with the exact evidence and next action.

## 2. Required finish-line acceptance

Habitat is NOT autonomous merely because code exists, a worker is mounted, a health endpoint is green, a scheduler is enabled, a simulated test passes, or a zero-task tick succeeds.

The staging finish line requires fresh, independently verifiable evidence for every applicable lifecycle stage:

- Correct staging account, service, environment, and non-production D1 identity; production database is independently pinned and refused.
- Intended commit is actually deployed to the staging service.
- Required migrations are present and verified by exact schema/read-back checks.
- Durable task, mission, event, and artifact storage works across process restarts.
- Owner/device authorization and pairing are valid, scoped, revocable, and auditable.
- A real owner-approved mission can be created/accepted and moves through the actual queue.
- Scheduler claims and executes eligible work without overrun, duplicate execution, silent loss, or stuck leases.
- Worker performs the intended task and persists result/evidence.
- Independent verification checks the result against the task's acceptance criteria.
- Completion is reflected in durable mission/task state and user-visible status.
- Failure path is exercised safely: bounded retry, lease expiry/reclaim, timeout/abort, dead-letter/terminal handling, and recovery are correct and observable.
- Restart/recovery restores pending work without duplication or loss.
- Owner notification path delivers a sanitized exception/completion signal where required, with no private payload leakage.
- Provider adapters are genuinely configured and verified using permitted non-billable/test paths first; no paid inference or external spend without explicit approval.
- Android Bridge receives/returns the authorized command/result correctly, with fresh heartbeat and no arbitrary notification-body collection.
- Production isolation, secret redaction, audit trail, and stop controls are independently verified.

For each stage record: status (VERIFIED, FIXED, PENDING, REGRESSED, UNKNOWN, NOT_READY), exact evidence reference, commit/deployment, test or read-back, and remaining owner action. Never convert UNKNOWN or simulated evidence into VERIFIED.

## 3. Non-negotiable safety boundaries

These rules override every mission objective:

- Staging only. Production is protected and must not be contacted by acceptance probes, modified, migrated, deployed, or used for test execution.
- $0 spend. Do not start paid provider inference, paid plans, subscriptions, purchases, ads, shipping, or external services that incur cost.
- No merge, deployment, D1 migration/application, D1 write, scheduler tick/acknowledgement, mission submission/acceptance, recovery execution, device pairing/reset, provider activation, Shopify/catalog/order change, or production operation without a separate, explicit owner approval for that exact action.
- Do not infer approval from this mission, previous enthusiasm, a successful test, or a broad instruction to finish.
- Do not expose, log, copy, commit, or report secrets, tokens, customer records, private payloads, or arbitrary notification bodies.
- Do not weaken guards, bypass authorization, disable safety checks, relax tests, fake evidence, or relabel failure as success to pass acceptance.
- If a required action is owner-gated, stop before that action, preserve all completed safe work, and produce a precise approval request naming target, operation, scope, risk, rollback, and evidence.
- If a prerequisite cannot be obtained safely, mark it NOT_READY with proof. Do not invent credentials, state, or outcomes.
- Never use production as a fallback target.

## 4. Mission 044 / PR #364 reconciliation

Inspect current branch and PR state before changing anything. Current known context (must be revalidated, not blindly trusted):
- Repository: kushxwookiex420/Habitat
- Isolated branch: mission/ax-autonomy-repair
- Draft PR: #364, base staging/integration
- Latest known commit when this mission instruction was authored: aa77ab7ceea045f6338708106fb49538df0073ec
- PR #363 is superseded by #364; do not merge #363 alone.
- PR #364 includes pinned staging identity, durable scheduler evidence status, timeout/abort handling, centralized migration schema contract, owner-only exact-scope migration 0039 workflow, and the Nexus finish-line gate.
- Migration 0039 has NOT been applied. Do not apply it.
- The new finish-line script and test were added but their latest CI was still running when this instruction was authored. Reconcile current run status before proceeding.
- Previously observed live staging was not operational: scheduler failed/overrun blocked; recovery degraded; heartbeat disconnected with pending work; phone bridge stale; providers disabled; Nexus worker healthy but that alone did not prove autonomy. Refresh all evidence.

Do not assume the known commit, test totals, deployed commit, D1 schema, or live status remain current.

## 5. Execution protocol

### Phase A — establish truth
- Read `MISSION-035/MASTER-REGISTER.md`, `AX_CONTINUITY.md`, and `docs/MISSION_LEDGER.md`.
- Fetch current main, staging/integration, mission branch, PR #363/#364, CI runs, and deployment state.
- Run the existing read-only staging acceptance reader only if its host pin, identity checks, and GET-only behavior are verified from current source.
- Identify the exact deployed commit and exact staging D1 identity. Refuse if ambiguous or mismatched.
- Produce a dependency-ordered blocker register.

### Phase B — repair source
- Work only on the isolated mission branch.
- Fix root causes, not symptoms. Preserve backward compatibility unless evidence proves a breaking change is necessary.
- For every defect add regression tests and a clear failure-mode test.
- Review security boundaries and inspect every changed workflow for branch/actor/confirmation/identity/scope protections.
- Do not create workflows that automatically apply migrations or perform live writes.

### Phase C — verify
- Run focused tests, then full `npm test`, `npm run check`, migration checks, rollback checks, OpenAPI checks, and staging workflow parity.
- Inspect actual logs for failures/timeouts/cancellations. A green status without matching head SHA is not evidence.
- Do not call local simulation live verification.
- Generate sanitized evidence reports; never include credentials or private data.

### Phase D — owner-gated staging progression
- Prepare exact owner instructions for any needed staging deployment, migration 0039, scheduler/mission/device/provider action.
- Wait for separate explicit owner authorization for each gated action.
- After an authorized deployment/migration, verify exact read-back and deployed commit. If authorization is absent, do not act.
- Do not activate paid providers. Use mock/local or explicitly non-billable paths until owner separately approves spend.

### Phase E — close and continue
- Update the three canonical continuity records after each meaningful milestone.
- Keep one source of truth; do not duplicate conflicting status.
- If a gate is blocked, work on other independent safe repairs while preserving dependency order.
- End only with one of:
  - **FINISH_LINE_VERIFIED_STAGING**: every applicable lifecycle stage has fresh staging evidence and all required gates pass.
  - **SOURCE_REPAIRS_COMPLETE_OWNER_GATES_REMAIN**: safe code work and tests are complete; remaining steps require explicit owner actions, listed precisely.
  - **NOT_READY_WITH_REPAIR_QUEUE**: a concrete defect/prerequisite remains; provide evidence, exact next repair, and continue safe independent work where possible.

## 6. Final report format

Report:
- Mission ID, timestamp, exact branch/commit/PR.
- Current main/staging/deployed commit comparison.
- Each lifecycle stage and evidence-backed status.
- Files changed and root cause repaired.
- Focused/full test totals and CI run IDs/status at the exact head.
- Migration status (especially 0039) and exact schema verification.
- Live staging results and freshness.
- Security/production isolation/$0 audit.
- Owner-gated actions not performed, each with exact approval request.
- Canonical record paths and commit proving updates.
- Remaining blockers ordered by dependency.
- Next executable action, not a vague recommendation.

**Do the work, prove the work, record the work. Never claim the finish line until the live acceptance evidence proves it.**
