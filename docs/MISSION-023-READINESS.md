# Mission 023 — readiness package

Branch: `mission/023-fail-closed`. Base: `staging/integration` at `8f696c5a`. Built on Mission 022
PR #270 at `eb720047`. Nothing is merged, deployed or written to D1.

## P0 — completion fails closed

`ax-agent-task-worker.mjs` refuses completion unless all of these hold:

1. `gateway.reconcileTask` exists.
2. The closure returns `ok: true`.
3. The closure returns `durable: true`.
4. The closure returns `terminal: true`, re-read from the ledger.
5. The named execution row belongs to this task.

`ax-agent-provider.mjs` `reconcileTask` now:

- refuses when no execution store is attached, instead of returning `ok: true, durable: false`;
- refuses when the named execution row belongs to another task (`execution_task_mismatch`);
- refuses a `dispatching` row (`execution_dispatch_uncertain`);
- re-reads every row for the task and refuses when one is not terminal;
- reports `terminal` only after that readback.

The task stays `running` on every refusal, so the lease sweep recovers it and a restart adopts the
same execution. No refusal path sends `/complete`.

| Condition | Code |
| --- | --- |
| No `reconcileTask` | `execution_ledger_unavailable` |
| No execution store | `execution_store_unavailable` |
| `durable !== true` | `execution_ledger_not_durable` |
| Open row after closure | `execution_ledger_not_terminal` |
| Row owned by another task | `execution_task_mismatch` |
| Readback failure | `execution_store_unavailable` |

## P1 — alternate completion paths

`ax-gateway.mjs` `/ax/v1/tasks/:id/complete` reads the task and applies the same durable verification
proof as the worker. A completed `agent.run` task requires a named execution row owned by that task,
state `succeeded`, `verified=true`, a non-empty verifier identity, and a terminal readback of every
execution row for the task. Reconciliation is read-only: it never upgrades a running or unverified
row to success. Failed task completion uses the requested failed outcome and still refuses while any
provider execution is nonterminal. Without the hook the route refuses with
`provider_completion_requires_worker_reconciliation`. Deterministic `ci.status` tasks are unchanged.

## P1 — artifact provenance and worker activation

The headless provider worker intentionally refuses with `agent_artifact_verifier_unconfigured` until
a durable D1 artifact-manifest verifier is injected. Provider-reported filenames are not read as
proof of task output. A future verifier must bind task ID, provider execution ID, objective digest,
artifact digest and byte count to a durable manifest. This is a deliberate activation block, not a
live-ready provider worker.

The command-task file verifier also resolves real filesystem paths before reading, rejects traversal
and symlink escapes, binds manifests to task/objective/artifact bytes, and checks the provider-result
record against the exact execution ID carried through task persistence and checkpoint replay.

## P1 — lease and shutdown

- Renewal is implemented and now tested: long poll renews on schedule, a transient 500 does not stop
  the worker, a 409 stops it with `lease_lost` before completion.
- `SIGTERM` and `SIGINT` abort a bounded `AbortSignal`. The worker returns `worker_shutdown` and
  leaves the execution for lease recovery. It sends no completion.
- Renewal is **tested**, not live-verified.

## P1 — safety corrections

- `staging-guard.mjs` fails closed: a missing `HABITAT_ENVIRONMENT` refuses `environment_not_declared`;
  an unknown value refuses `environment_unknown`.
- `start_scheduler` is removed from `SAFE_RECOVERY_ACTIONS`. Findings now recommend `notify_owner`.
- `/ax/v1/recover` requires `missions:write`, so `recovery:write` alone cannot advance a mission.
- Production identity checks and secret redaction are unchanged.

## Corrected 20-stage evidence

`D1` means a test against the real D1 HTTP API. Every repository test here uses SQLite with the D1 SQL
contract, so it proves durability logic, not D1 itself.

| # | Stage | Impl | Unit | Integ | D1 | Restart | Live |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Scheduler trigger | Yes | Yes | Yes | No | Yes | No |
| 2 | Scheduler admission | Yes | Yes | Yes | No | Yes | No |
| 3 | Mission selection | Yes | Yes | Yes | No | Yes | No |
| 4 | Task creation | Yes | Yes | Yes | No | Yes | No |
| 5 | Authenticated delivery | Yes | Yes | Yes | No | Yes | No |
| 6 | Acknowledgment | Yes | Yes | Yes | No | Yes | No |
| 7 | Explicit start | Yes | Yes | Yes | No | Yes | No |
| 8 | Lease ownership | Yes | Yes | Yes | No | Yes | No |
| 9 | Worker execution | Yes | Yes | Yes | No | Yes | No |
| 10 | Progress | Yes | Yes | Yes | No | Yes | No |
| 11 | Checkpoint | Yes | Yes | Yes | No | No | No |
| 12 | Artifact | Yes | Yes | Yes | No | Yes | No |
| 13 | Independent verification | Yes | Yes | Yes | No | Yes | No |
| 14 | Durable completion | Yes | Yes | Yes | No | Yes | No |
| 15 | Supervisor observation | Yes | Yes | Yes | No | Yes | No |
| 16 | Failure detection | Yes | Yes | Yes | No | Yes | No |
| 17 | Recovery decision | Yes | Yes | Yes | No | Yes | No |
| 18 | Owner approval | Yes | Yes | Yes | No | Yes | No |
| 19 | Notification delivery | Yes | Yes | Yes | No | Yes | No |
| 20 | Restart and resume | Yes | Yes | Yes | No | Yes | No |

Reading: 20/20 implemented, 20/20 unit, 20/20 integration, 0/20 D1, 19/20 restart, 0/20 live.

## Scores

- Engineering readiness: 88%. Basis: 20/20 implemented and tested, 0/20 proven on D1, 19/20 restart,
  five open defects below.
- Demonstrated live autonomy: 10%. Basis: 0 of 20 stages proven end to end on staging; status, queue
  and the last scheduler tick were observed read-only.

## Remaining defects

| Defect | Severity |
| --- | --- |
| No stage is proven against the real D1 API in CI | High |
| Existing `recovery:write` tokens no longer authorize `/ax/v1/recover`; clients need an explicitly issued `missions:write` scope for mission advancement | Medium |
| `staging-guard` now requires `HABITAT_ENVIRONMENT` on every deployment | Medium (deployment) |
| Checkpoints are not restart-tested | Medium |
| No external notification transport | Low |
| The headless provider worker remains disabled until a durable D1 artifact-manifest verifier is wired | Low |

## Staging deployment prerequisites

1. Set `HABITAT_ENVIRONMENT=staging` on staging and `HABITAT_ENVIRONMENT=production` on production before deploy; a database-backed service with no declared environment refuses to start.
2. `HABITAT_D1_DATABASE_ID` is the staging database, not production.
3. `HABITAT_PROVIDER_EXECUTION_ENABLED` is unset or `false`.
4. The deployed commit equals the merged `staging/integration` head.

## Gate A — recovery-only observation

Run `node scripts/nexus-recovery.mjs` with the five identity variables.
Expected writes: 1 cycle row, 1 event, 0 decisions, 0 reaps. Expected reads: deliveries, missions,
tick runs.
Stop on exit 3, exit 1, any repair, any claim, any provider call.

## Gate B — authenticated task read

Dispatch the merged read-verify workflow from `main`. Expected: one authenticated task read, 401 for
anonymous and bogus tokens, deployed commit echoed. Read-only. Stop on any write or 200 for a bad
token.

## Gate C — one scheduler tick

Dispatch the manual tick workflow with `confirm=tick`. Expected writes: one scheduler state update,
one tick-run row. Expected reads: queue, missions. Stop if the queue is non-empty, the commit differs,
or a provider is enabled.

## Gate D — first controlled task

Run `scripts/habitat-worker.mjs` for `ci.status`. Expected: claim, start, progress, complete with
evidence, one task row `completed`. No provider, no spend. Stop on any refusal code.

## Gate E — provider execution

Not prepared beyond `docs/MISSION-021-FINISH-LINE.md`. Requires the provider URL, key and
`HABITAT_PROVIDER_EXECUTION_ENABLED=true`. The new chain is: claim, start, dispatch, poll, verify,
close the ledger, read it back terminal, then complete. Stop on any closure refusal; the task must
stay `running`.

## Owner approvals

1. Merge the branch.
2. Set `HABITAT_ENVIRONMENT=staging`, then deploy.
3. Gate A.
4. Gate B.
5. Gate C.
6. Gate D.
7. Gate E, with provider credentials.
