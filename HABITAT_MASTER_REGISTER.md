# Habitat Master Project Register

**Created:** 2026-12-29  
**Purpose:** One durable, decision-oriented source for project status, completed work, blockers, income progress, and time tracking.  
**Repository:** `kushxwookiex420/Habitat`  
**Working branch:** `docs/habitat-master-register-2026-12-29`  
**Safety:** Documentation-only branch. No source code, production, staging, database, service, secret, or billing changes are authorized by this register.

## 1. North-star outcome

Habitat must become useful in the real world, not remain an endless development project. Priority order:

1. Get one real, safe business workflow operating and producing measurable revenue opportunities.
2. Make that workflow run on a schedule without the owner manually prompting every task.
3. Persist tasks, results, approvals, and audit history across restarts.
4. Let AX/Nexus monitor, diagnose, and propose repairs; protected changes remain owner-approved.
5. Expand autonomy only after real operation and recovery are demonstrated.

The owner does not plan to sell Habitat. Prefer free/open-source and existing infrastructure. No spending or paid subscriptions without explicit owner approval. No production changes without explicit approval. Staging-first.

## 2. Current executive status — 2026-12-29

**Overall:** NOT YET OPERATIONAL / AUTONOMY NOT PROVEN / INCOME NOT VERIFIED.

- Habitat has a substantial existing codebase and a long history of implementation, tests, missions, and safety work.
- Mission 021's self-improvement demo repair was reported independently reviewed and tested locally. Repair tip: `258af53f668378eecb8c6e7f8ca5f98fadb0c10a`.
- Mission 024 local integration rehearsal was reported PASS. Base: `aa238be380e5cc624c570aaac4e127880598d226`; rehearsal result: `906330373790e8e27b7e55b2db59e86a7b0e3f3a`. Reported full suite: 3294 passed, 0 failed, 0 skipped. This is local test evidence, not live staging proof.
- Mission 025 was reported complete with verdict `HOLD_PENDING_BLOCKERS`. Its six outputs were reported created in the Nexus workspace, but were not found at the expected paths on the inspected GitHub documentation branch during this register creation. Treat those outputs as owner-supplied report evidence until their durable location is confirmed.
- Mission 025's reported P0 blockers: unknown current Render live state; unpinned remote promotion target; migrations 0036–0038 pending; scheduler/recovery blockage; no verified backup/restore point; incomplete environment inventory.
- Current Render deployment, live scheduler state, current database migration state, and restore-point availability remain UNKNOWN until rechecked against live read-only evidence.
- No claim is made that Habitat currently operates autonomously or generates income.

## 3. Verified / reported / unknown — keep evidence classes separate

| Item | Status | Evidence boundary |
|---|---|---|
| Mission 021 repair commits | REPORTED VERIFIED | User supplied Nexus report; exact commit hashes recorded above and in prior mission notes. |
| Mission 024 local rehearsal | REPORTED VERIFIED | User supplied Nexus report; local rehearsal only. |
| Mission 025 audit | REPORTED COMPLETE | User supplied final report; detailed output files not found at expected paths on inspected documentation branch. |
| Mission 020 PR #351–#354 | VERIFIED IN GITHUB HISTORY PER PRIOR AUDIT | Merged into a safety branch chain; not equivalent to main/staging integration or deployment. |
| Current main continuity file | STALE | Inspected GitHub main `AX_CONTINUITY.md` begins with an October 2026 checkpoint. Do not use it as the sole current status source. |
| Separate continuity branch | PARTIAL / STALE | Inspected `docs/ax-continuity-mission-020-2026-12-29`; its visible ledger content ends at Mission 021. |
| Render staging deployment | UNKNOWN | Mission 025 reported no current external Render call. |
| Current live health and runtime flags | UNKNOWN | Do not infer from source configuration or historical status. |
| Current D1 schema / migrations | UNKNOWN pending live read-only check | Mission 025 reported schema through 0035 and 0036–0038 pending, based on 2026-12-28 evidence. |
| Verified backup / restore point | NOT VERIFIED | Mission 025 reported none confirmed. |
| Autonomous operation | NOT PROVEN | Must demonstrate scheduled execution, durable state, recovery, owner gating, and audit evidence in staging. |
| Revenue from Habitat | NOT VERIFIED | Must be measured from actual orders, sales, commissions, or other receipts. |

## 4. Do-not-repeat rules

1. Read this register and the mission ledger before proposing work.
2. A task marked VERIFIED stays closed unless new evidence demonstrates regression or a changed requirement.
3. Never rerun a broad suite merely to create activity. Run only the narrow regression check needed for a changed component, plus required integration gates.
4. Research mature projects and inspect existing Habitat code before building replacements.
5. Reuse is preferred when license, security, maintenance, and integration fit are acceptable.
6. A merged PR is not a deployment. A passing test is not live verification. A local rehearsal is not staging verification.
7. Every mission must end with a tangible deliverable, a closed blocker, or a clearly justified stop.
8. No mission should exist solely to produce another report.

## 5. Income-first operating priorities

**Priority A — first cash-generating operation.** Choose one existing business workflow with the shortest route to legitimate revenue. Candidate direction already discussed: DropPilot / Shopify product operations and content. Do not assume store connectivity, inventory accuracy, publishing authorization, sales, or profitability; inspect current data before recommending actions.

**Priority B — autonomous routine execution.** Once the workflow is proven manually and safely, schedule the read/analysis/preparation steps, persist task state, and surface results to the owner. Public publishing, purchases, price changes, refunds, and other consequential actions remain approval-gated unless separately authorized.

**Priority C — self-maintenance.** Build on the existing mission/approval architecture. AX may inspect, diagnose, draft, test in isolation, and present evidence. Merges, deployments, migrations, production writes, secrets, and spending require explicit owner approval.

## 6. Acceleration / reuse-first research

Candidates previously discussed; none are approved or installed by this register:

- OpenHands — investigate for autonomous software-development tasks and isolated agent execution.
- Temporal — investigate for durable workflows, retries, timers, and restart recovery.
- n8n — investigate for business-system integrations and scheduled workflows; review license and hosting implications.
- LangGraph — investigate for stateful agent orchestration and approval checkpoints.

Do not add overlapping frameworks by default. Compare against Habitat's actual code first. For each candidate record: repository URL, license and version, maintenance/activity, security model, capabilities already present in Habitat, exact code/modules that could be reused, integration effort, operating costs, data handling, and a recommendation. No install or subscription until approved.

## 7. Time tracking — honest baseline

Historical time is not reliably measured. A prior conversation estimated approximately **115–135 cumulative project hours as of 2026-12-29**, midpoint approximately 125 hours. This is a rough retrospective estimate, not a timesheet and not a verified total.

**Starting now, record actual time separately:**
- Owner hands-on time: minutes the owner actively spends on Habitat.
- AX/Nexus execution time: measured active tool/agent execution time where available.
- Total active project time: sum only when both are measured and non-overlapping.
- Waiting time: report separately; do not count idle waiting as active work.
- Mission elapsed time: start/end timestamps, not a substitute for active hours.

No retrospective precision should be invented. Each new time entry must include date, mission/task, owner minutes, agent minutes (if measurable), waiting minutes, and evidence/source.

## 8. Computer / spending decision

A dedicated computer may eventually make local development and always-on operation easier, but do not buy hardware before the architecture and actual workload are established. First determine whether a low-cost cloud runner, existing hosting, or a modest local machine is sufficient. Preserve the owner's $0-spend preference until an explicit budget is approved and a credible income path is demonstrated.

## 9. Mission intake / closeout template

For every mission, append:

- Mission ID and date:
- Business outcome or blocker targeted:
- Existing verified work reused:
- Work performed:
- Files/commits/PRs:
- Tests run and exact results:
- Live staging evidence:
- Production impact:
- Owner approvals obtained:
- Owner active minutes:
- AX/Nexus active minutes:
- Waiting minutes:
- Final status: VERIFIED / FIXED / PENDING / REGRESSED / UNKNOWN
- What is now closed and must not be repeated:
- One next action, with owner and expected tangible outcome:

## 10. Immediate next objective

**Mission 027 — Income & Reuse Acceleration.** This should not be another broad testing campaign.

Deliver:
1. Inspect the current Habitat repository and durable mission records before coding.
2. Locate and reconcile the missing Mission 022–025 artifacts into the canonical record, without rewriting historical entries.
3. Produce a ranked reuse map of mature open-source components against existing Habitat capabilities.
4. Identify the single shortest path to a real, measurable business operation and the data/access required.
5. Define one end-to-end vertical slice: scheduled task → durable record → business result/opportunity → owner review → measurable outcome.
6. Separate work that can proceed now from work blocked by Render/D1/runtime verification.
7. Propose a larger implementation mission with parallel workstreams and a single integration owner.
8. No broad retesting, installation, spend, merge, migration, deployment, or production change without explicit approval.

**Success measure:** Habitat completes one useful business operation with evidence, then repeats it on a schedule without manual prompting. A dashboard or passing test alone does not satisfy this milestone.


## 11. Reuse-first architecture findings — 2026-12-29

**Source inspected:** GitHub branch `staging/integration` (repository source only; this does not prove the branch is deployed or current production state).

### Existing Habitat components found

- `ax-durable-workforce.mjs`: write-through persistence and hydration for agents, assignments, results, and audit history.
- `ax-workforce-runtime.mjs`: explicit workforce startup states, D1 schema checks, and fail-closed configuration. Its default adapters are deliberately plan-only.
- `nexus-runtime.mjs`: durable task queue worker, leases, bounded retry handling, and read-only/contained adapter policy. Side-effecting adapters are explicitly disabled.
- `scripts/nexus-tick.mjs`: one-shot scheduler entrypoint; records tick/capability evidence and is designed for a process-per-run scheduler.
- `agent-roles.mjs`: AX/NEXUS/ORION/SENTINEL/ATLAS are logical roles, and the source explicitly marks every role `deployed: false`.

**Interpretation:** Do not replace Habitat's existing durable queue or workforce wholesale before proving a need. The immediate gap is the real, isolated execution runtime and its safe adapter wiring—not a blank-slate scheduler or another large orchestration rewrite.

### Ranked reuse decision (initial; subject to isolated proof)

1. **OpenHands Software Agent SDK / Agent Server — top candidate for NEXUS coding execution.** Official documentation describes Python/TypeScript/REST interfaces, agent workspaces, remote execution, and Docker-isolated workspaces. It can execute code tasks in a separate sandbox while Habitat remains the owner of task identity, approvals, and durable records. The Agent Server must be authenticated before exposure; never expose an unauthenticated command/file execution service. Start with a disposable repository/worktree and have the agent return a patch/PR artifact; no direct main/staging writes or deployment.
2. **Existing Habitat D1 queue + one-shot tick — retain as the control plane initially.** It already models durable tasks, leases, bounded retries, and process-per-run execution. First prove actual scheduler operation and D1 recovery before introducing another workflow engine.
3. **Temporal — defer unless a measured gap remains.** Its durable execution, event history, replay, and retry capabilities are strong, but it may duplicate guarantees Habitat already attempts to provide. Compare after measuring the current queue's real restart/retry behavior.
4. **LangGraph — secondary candidate for complex stateful agent graphs and human approval pauses.** Do not add it if the OpenHands runtime plus Habitat's current control plane covers the first vertical slice.
5. **n8n — candidate for later business operations/integrations, not the first self-repair engine.** Review the Sustainable Use License against the exact intended use before adoption.

### First safe proof target

Build and test a thin OpenHands-to-Habitat adapter in an isolated branch/worktree:
- Habitat creates and durably records a bounded coding task.
- A separately sandboxed OpenHands worker receives only a disposable worktree and minimum required credentials.
- Worker inspects, proposes a patch, runs the task-specific tests, and returns logs plus a patch/PR artifact.
- Habitat independently verifies changed files, test evidence, policy compliance, and approval state.
- AX records the result; owner approval is required before merge/deploy.
- Restart the worker mid-task and prove that Habitat's durable queue records/reconciles the interruption and does not silently mark it complete.

**Not yet done:** No dependency installed, no service provisioned, no runtime flag enabled, no credentials changed, no code modified, no PR/merge/deployment, and no spend. This is a research-backed integration recommendation, not an implementation or autonomy claim.

**Research references:** OpenHands docs: https://docs.openhands.dev/overview/introduction ; Agent Server security/deployment: https://github.com/OpenHands/docs/blob/main/sdk/arch/agent-server.mdx ; Temporal durable execution: https://docs.temporal.io/durable-execution ; LangGraph overview: https://docs.langchain.com/oss/python/langgraph/overview ; n8n license FAQ: https://support.n8n.io/article/can-i-use-your-license-for-my-use-case .
