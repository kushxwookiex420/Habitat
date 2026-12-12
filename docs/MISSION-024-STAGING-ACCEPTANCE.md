# Mission 024 — staging acceptance runbook

This is the one runbook for controlled staging autonomy tests. It replaces the Gate A–E sketch in
`docs/MISSION-023-READINESS.md`. Nothing here is approved yet. Each gate needs its own owner approval.

Candidate: `security/mission-023-completion-provenance` at `dbbc1805`, which contains
`mission/023-fail-closed` at `cf589dec` and `mission/022-finish-line` at `eb720047`, on top of
`staging/integration` at `8f696c5a`. Merge order: PR #272, then PR #273. PR #271 is superseded.

The planner `scripts/mission-024-d1-acceptance.mjs` lists the same steps in machine-readable form:
`node scripts/mission-024-d1-acceptance.mjs --gate A`. It reads no network and writes no row. It
refuses unless the declared target is staging and not production.

## Approval rule

One exact phrase per gate: `approve-mission-024-gate-A` through `approve-mission-024-gate-G`. A phrase
for one gate never authorizes another. The planner enforces this by comparing one string per gate.

## Prerequisites

1. `HABITAT_ENVIRONMENT=staging` is set on the staging service, or the process refuses to start.
2. The deployed commit equals the approved head. Read it from `/health`.
3. `HABITAT_PROVIDER_EXECUTION_ENABLED` is unset or `false`.
4. The staging database id differs from production. The runbook uses ids, never tokens.

## Gate A — read-only staging identity and health

| Field | Value |
| --- | --- |
| Command | `curl -fsS https://habitat-staging-e3ie.onrender.com/health` |
| Read-only D1 check | `node scripts/d1-staging-verify.mjs --mode verify` with the account, staging and production ids |
| Credential | none for `/health`; `HABITAT_D1_API_TOKEN` for the SELECT-only check |
| Reads | `/health`, `sqlite_master` |
| Writes | none |
| Expected | HTTP 200, deployed commit equals the approved head, D1 report `ok:true`, 8/8 P1 tables, production id differs |
| Timeout | 180 s; a cold start can exceed 120 s |
| Rollback | none needed |
| Stop | non-200, commit mismatch, staging id equals production, any required table missing |

Last read-only observation, 2026-12-09: `ok:true`, 87 tables, 194 schema objects, 8/8 P1 tables,
production id differs. Required tables present: `habitat_ax_scheduler`, `habitat_ax_tick_runs`,
`habitat_ax_task_deliveries`, `habitat_ax_run_checkpoints`, `habitat_ax_provider_executions`,
`habitat_ax_artifact_manifests`.

## Gate B — recovery-only acceptance

| Field | Value |
| --- | --- |
| Command | `node scripts/nexus-recovery.mjs` |
| Credential | `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_D1_API_TOKEN`, `HABITAT_D1_DATABASE_ID`, `HABITAT_EXPECTED_STAGING_D1_DATABASE_ID`, `HABITAT_PRODUCTION_D1_DATABASE_ID` |
| Scopes | none; the pass calls no HTTP route |
| Reads | task deliveries, missions, tick runs, supervisor cycles |
| Writes | `habitat_ax_supervisor_cycles`: 1 new cycle row, plus a close of a stale running cycle if one exists; `habitat_ax_operational_events`: 0 to 2 append-only events; `habitat_ax_recovery_decisions`: 0 expected |
| Expected | exit 0, 1 cycle, 1 event, 0 applied decisions, 0 reaps, autonomy stays OBSERVE |
| Timeout | 180 s |
| Rollback | none; rows are append-only, and an extra cycle is not a repair |
| Stop | exit 3, exit 1, any repair, any claim, any provider call, any task state change |

## Gate C — authenticated read and bad-token rejection

| Field | Value |
| --- | --- |
| Command | `curl -fsS -H 'authorization: Bearer <token>' https://habitat-staging-e3ie.onrender.com/ax/v1/status` |
| Credential | a gateway client token with `status:read`; the second call uses a deliberately invalid token |
| Scopes | `status:read` |
| Reads | `/ax/v1/status` |
| Writes | none |
| Expected | 200 for the real token, 401 for the invalid token, no row written by either call |
| Timeout | 180 s |
| Rollback | none needed |
| Stop | 200 for the invalid token, any write, or a scope other than `status:read` needed |

If the ephemeral-client workflow `staging-gateway-read-verify.yml` is used instead, its footprint is
1 `habitat_ax_gateway_clients` row created and 1 revoked. That is a write, so the owner must approve
it as a write even though it is reverted.

## Gate D — one bounded scheduler tick

| Field | Value |
| --- | --- |
| Command | `gh workflow run staging-scheduler-tick.yml -f confirm=tick` |
| Credential | repository owner dispatch; `HABITAT_AX_COMMAND_TOKEN` for the preflight |
| Scopes | `missions:write` for mission submission; the tick token otherwise |
| Reads | scheduler queue, mission graph |
| Writes | `habitat_ax_scheduler`: 1 state row updated; `habitat_ax_tick_runs`: 1 tick-run row; missions: 0 new, because the queue must be empty |
| Expected | one tick, one tick-run row, no provider row, no duplicate mission |
| Timeout | 300 s |
| Rollback | do not delete the tick run; a second tick is a separate approval |
| Stop | non-empty queue, commit differs, any provider execution row, more than one tick in one dispatch |

## Gate E — one `ci.status` task to verified completion

| Field | Value |
| --- | --- |
| Command | `gh workflow run habitat-task-worker.yml -f worker=manual` |
| Directive | `/habitat-task ci.status <7-40 hex commit>` |
| Credential | `HABITAT_STAGING_TASKS_TOKEN` with `tasks:write` |
| Scopes | `tasks:write` |
| Reads | task delivery, GitHub Actions runs for one commit |
| Writes | `habitat_ax_task_deliveries`: 1 existing row moves acknowledged, running, completed; provider executions: 0 |
| Expected | claim, start, progress, complete with evidence, read-back state `completed` |
| Timeout | 300 s |
| Rollback | the lease sweep recovers an abandoned run; do not edit the row by hand |
| Stop | any refusal code, a provider row, a read-back that is not `completed`, a second task claimed |

## Gate F — restart and checkpoint recovery

| Field | Value |
| --- | --- |
| Command | restart the staging service, then read the task, lease and checkpoint rows back |
| Credential | `tasks:write` for the read-back; hosting dashboard access for the restart |
| Scopes | `tasks:write` |
| Reads | task delivery, lease, checkpoint rows, provider execution rows |
| Writes | task deliveries: 0 new rows, at most 1 lease state update on an existing row; checkpoints: 0 new rows, read back only |
| Expected | checkpoint rows survive the restart; a lease left by an interrupted run is recovered once; no duplicate execution |
| Timeout | 600 s |
| Rollback | if a duplicate execution appears, stop the worker and record the execution ids before any other run |
| Stop | a second provider execution for one task, a missing checkpoint, a task returned to queued with no lease owner |

Task workers do not write checkpoints; the Nexus tick path does. Gate F therefore proves restart
recovery for the task path and checkpoint persistence for the tick path, and it does not prove a
task-path checkpoint.

## Gate G — provider execution, blocked

| Field | Value |
| --- | --- |
| Status | **blocked** |
| Current behaviour | `scripts/habitat-agent-worker.mjs` refuses with `agent_artifact_verifier_unconfigured` before it claims a task |
| Credential for a future run | `HABITAT_PROVIDER_EXECUTION_ENABLED=true`, `HABITAT_OPENHANDS_BASE_URL`, `HABITAT_OPENHANDS_API_KEY` |
| Writes in a future run | `habitat_ax_provider_executions`: 1 row per execution, written before the provider call; artifact objects, manifests and verifications; the object row count is unbounded by the current design and needs a stated cap first |
| Stop | any attempt to enable the provider flag before the verifier is wired |

The smallest safe implementation is three changes:

1. Upload the provider result bytes into the D1 artifact store before verification, so the verifier
   reads durable bytes instead of worker-local files.
2. Add a small adapter that calls `createDurableArtifactVerifier` and returns a verdict bound to
   `taskId`, `executionId`, `durable:true` and a non-empty `verifierId`, which is the shape
   `createFileArtifactVerifier` already requires.
3. Pass that adapter as `verifyArtifact` in `scripts/habitat-agent-worker.mjs`, and add one test that
   proves a missing store, a missing execution id and a mismatched execution id each refuse.

That work belongs to its own mission. It must not be done inside an acceptance run.

## Which of the 20 stages each gate covers

| Stage | Gate that can prove it | Proven on real D1 today |
| --- | --- | --- |
| 1 Scheduler trigger | D | No |
| 2 Scheduler admission | D | No |
| 3 Mission selection | D (queue must be empty, so admission is observed, not exercised) | No |
| 4 Task creation | D, E | No |
| 5 Authenticated delivery | E | No |
| 6 Acknowledgment | E | No |
| 7 Explicit start | E | No |
| 8 Lease ownership | E, F | No |
| 9 Worker execution | E (deterministic only) | No |
| 10 Progress | E | No |
| 11 Checkpoint | D, F (Nexus path only) | No |
| 12 Artifact | E (no artifact), G (blocked) | No |
| 13 Independent verification | G (blocked) | No |
| 14 Durable completion | E | No |
| 15 Supervisor observation | B | No |
| 16 Failure detection | B | No |
| 17 Recovery decision | B | No |
| 18 Owner approval | not covered by a gate; separate owner action | No |
| 19 Notification delivery | B records an event; no external transport exists | No |
| 20 Restart and resume | F | No |

Read this table as a plan, not as evidence. Stage 12 and 13 stay blocked while Gate G is blocked.

## Write footprint for owner approval

| Gate | Database writes |
| --- | --- |
| A | 0 |
| B | 1 cycle row, 0–2 events, 0 decisions |
| C | 0 (or 1 client row created and revoked if the ephemeral-client workflow is used) |
| D | 1 scheduler row update, 1 tick-run row |
| E | 1 task row updated through 4 states |
| F | 0 new rows, at most 1 lease update |
| G | not approved |

## Order and independence

Run A, then B, then C, then D, then E, then F. Stop after any failure. Do not combine gates in one
dispatch, one script run or one approval. Gate G is not part of this sequence until its verifier is
wired and tested.
