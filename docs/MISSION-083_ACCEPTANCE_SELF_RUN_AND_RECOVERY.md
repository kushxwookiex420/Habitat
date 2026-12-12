# Mission 083 — Acceptance self-run deadlock and blocked-task recovery

Status: code-only fix and recovery analysis. No staging or production write, no task mutation, no
dispatch, no migration and no activation was made for this document.

## 1. What failed

The one-task acceptance for commit `2b032217b2ee876413ba904813112746567339a8` ran once as GitHub
Actions run `49021006671` (run number 2, attempt 1). Steps 1 to 9 passed. Step 10, the independent
read-back, failed. The artifact `mission-020-one-task-acceptance-49021006671` shows:

- One mission was created: `msn_18f69f41d544628896237746`.
- One planned delivery task was created: `tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810`, kind
  `ci.status`, directive `/habitat-task ci.status 2b032217…`.
- The one worker tick moved the task `acknowledged -> running -> blocked` and returned
  `ok:false`, `status:"blocked"`, `code:"workflow_runs_pending"`, `workerId:null`.
- The verify step recorded `FAIL` with `worker_identity_mismatch`, because a blocked result had no
  worker identity to compare with the assigned worker.

## 2. Root cause A — the run counted itself

`scripts/habitat-worker.mjs` asks GitHub for every workflow run of the commit. The acceptance
workflow is itself a workflow run of that commit, and it is still `in_progress` while the worker
runs. The worker filtered `status !== "completed"` over all runs, so its own run always made the
set non-empty. The task blocked on every attempt, before it could report a terminal CI result.

The gateway verifier (`ax-ci-verifier.mjs`) was not the cause. It already uses an allowlist that
does not contain the acceptance workflow. The worker's own pre-check was stricter and counted
every workflow.

## 3. Fix A — exclude exactly the current acceptance run

The worker now learns its own context from the standard GitHub Actions environment:

- `GITHUB_RUN_ID` — the current run id.
- `GITHUB_WORKFLOW_REF` — `<owner>/<repo>/<workflow path>@<ref>`.

`acceptanceSelfRun()` returns a context only when all of these are true:

- the run id is a positive integer;
- the workflow ref names the exact file
  `.github/workflows/staging-one-task-acceptance.yml`;
- the ref has the `@` separator.

In `ci.status`, the worker removes a run only when its `id` matches that context and its `path`
matches that same workflow file. Then it applies the existing rules to the remaining runs:

- no independent run -> failed, `no_workflow_runs`;
- any independent run not `completed` -> blocked, `workflow_runs_pending`;
- any independent run not `success` -> failed;
- all independent runs successful -> completed.

No other run is ignored. A pending, failed, cancelled or missing independent run still blocks or
fails the task. A worker outside the acceptance workflow gets no exclusion, even if it passes a
run id. A missing or malformed context also gets no exclusion. This is fail-closed.

The completed and blocked results also report `excludedSelfRunId` so the acceptance artifact shows
which run was removed.

## 4. Root cause B — identity was dropped on early outcomes

`runRemoteWorker` reported `workerId` only on claim conflicts, an unexpected task and a completed
task. The common `tracked()` helper, used by blocked, failed, read-back mismatch and execution
error paths, did not add it. The assigned worker therefore looked like an unknown worker.

## 5. Fix B — one identity on every result

The worker now normalizes `WORKER_ID` once (`worker-unidentified` when unset) and puts it on every
result: configuration refusal, host refusal, idle, conflict, unexpected task, acknowledged,
blocked, failed, completed and uncertain/running. Status and reason codes are unchanged. A blocked
or failed result still has `ok:false`; identity reporting never changes the outcome.

`workerExitCode` is unchanged: `completed` with `ok:true` and `idle` are `0`; a bounded `blocked`
tick is `0` for the scheduled worker, but its result is `ok:false`. The acceptance verify step
requires `ok:true`, `status:"completed"` and `readBack:true`, so a blocked result can never pass it.

## 6. Tests for the deadlock and identity

`tests/habitat-worker-transport.test.mjs` gains deterministic cases:

- the current acceptance run is excluded and the task completes on the independent success;
- an independent queued or in-progress run still blocks after the exclusion, and the progress note
  counts exactly one run;
- an independent `failure`, `cancelled`, `timed_out` or missing conclusion fails the task;
- the acceptance run alone is not enough independent evidence;
- a run id that names another workflow is not excluded;
- a self run id absent from the list excludes nothing;
- blocked and failed results carry the worker identity and stay `ok:false`;
- an interrupted GitHub read leaves the task running and returns a non-success outcome;
- the environment parser refuses missing, non-numeric, foreign and lookalike workflow refs.

## 7. Recovery analysis for the existing blocked task

### 7.1 Persisted state now

- Task `tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810` is `blocked`, attempt count 1, mission
  `msn_18f69f41d544628896237746`.
- Its blocked note is `ci.status waiting: 1 workflow run(s) are not complete`.
- The mission plan has one external task, `delivery`.
- Verified read-back evidence is absent, so the acceptance is not proven successful.

### 7.2 State transitions in the current code

| From | Action | To | Counts as execution? |
| --- | --- | --- | --- |
| `queued` | `claim-expected` (worker) | `acknowledged` | No |
| `acknowledged`/expired | `start` | `running` | Yes |
| `blocked` | `claim-expected` | refused (409) | — |
| `blocked` | legacy `POST /tasks/:id/claim` | `running`, attempts + 1 | Yes |
| `blocked` | `progress` by lease owner | `running` (needs live lease) | No |
| `running` + live lease | `complete` | `completed`/`failed` | No, terminal close |
| `running`, expired lease | lease sweep | `queued` (attempts < 3) or `timed_out` | No |
| `blocked` | lease sweep | unchanged | No |

The important facts:

- `claim-expected` never claims a blocked row. A worker using the acceptance path cannot move it.
- `completeTask` requires `state = 'running'`, the same lease owner and a live lease. A blocked row
  cannot be completed directly.
- The old lease is expired, so no owner can use `progress` to move it back to running.
- Only the legacy `POST /ax/v1/tasks/{id}/claim` route accepts a blocked row. It sets `running`,
  increments `attempts` and starts a new lease. That is re-execution of the handler, not a pure
  re-verification.
- A blocked row is not requeued by the lease sweep. It stays until an explicit action changes it.
- A blocked task is not terminal for acceptance. `preflight()` treats it as active work, so the
  next acceptance on any commit stops with `queue_not_isolated`.
- The same commit is also refused by `existing_acceptance_found`, because an acceptance task with
  the same directive and a mission id already exists.

### 7.3 Can it be re-verified without re-execution?

Not with the routes that exist today. The gateway can verify CI again, but no route can move
`blocked` to `completed` without first moving it to `running` through the legacy claim, and that
claim runs the handler again and increments the attempt count.

A pure re-verification needs a small, explicit, owner-gated action:

1. Read the task, the mission plan and the queue. Refuse unless every fact matches the assessment
   in `scripts/acceptance-recovery-assessment.mjs`: exact task id, exact commit, kind `ci.status`,
   state `blocked`, attempts 1, the known pending-run note, no live lease, the same mission, an
   open mission with one external delivery task, and no other active work.
2. Call the gateway CI verifier again for the exact commit. It uses the allowed workflow list, so
   the acceptance run is irrelevant. Require a terminal success.
3. In one SQL compare-and-set, set `state = 'completed'`, write the verifier proof and
   `lease_expires_at = NULL` where `delivery_id = ? AND state = 'blocked' AND attempts = 1`.
   Do not change `attempts`, do not set a lease and do not run the worker.
4. Advance the parent mission from the stored proof with the same helper the completion route uses.
5. Read the task and mission back. Require `completed`, the same attempt count, a released lease,
   a proof for the exact commit, and one completed `delivery` plan task.
6. Record one recovery record keyed by task id, commit and approval. A second request must see the
   record and refuse. A compare-and-set that changes zero rows must refuse, not retry.

This action must not exist automatically, must not run from a scheduler, must not requeue, and
must not be reachable from the normal worker claim paths. It requires a separate owner approval
and a separate reviewed change. It is not implemented in this PR.

### 7.4 Safest choice now

Leave the blocked task unchanged. It is the audit record of the failed acceptance. Do not use the
legacy claim route to re-execute it: that adds an attempt, starts a lease and mixes a retry with a
recovery. For a new acceptance, the owner must first decide the blocked task's fate:

- approve the one-time compare-and-set recovery above, then run a fresh acceptance on a new fixed
  commit; or
- leave the task blocked as evidence and explicitly authorize a later cleanup path that records it
  as failed without treating it as success.

Both choices change staging data and are outside this PR.

### 7.5 Evidence required before recovery is called successful

- Task before: `blocked`, attempts 1, exact directive, known note, no live lease.
- CI proof: exact full commit, allowed workflow, terminal `success`, run id and verification time.
- Task after: `completed`, attempts still 1, lease null, stored proof parses and names the commit.
- Mission after: same mission, one `delivery` task, status verified/completed.
- The compare-and-set changed exactly one row.
- Exactly one recovery record exists for the task; a replay returns the same terminal state without
  a second write and without a second mission advance.
- No other task changed state, no new task exists, and no production request was made.

`tests/mission-083-acceptance-recovery.test.mjs` proves the ownership phrase gate, the blocked and
attempt checks, the lease and queue gates, the mission plan gates, the one-recovery rule and the
completion evidence checks.

### 7.6 Validator hardening

The assessment is pinned to exactly one known failure:

- task `tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810`;
- mission `msn_18f69f41d544628896237746`;
- commit `2b032217b2ee876413ba904813112746567339a8`.

Any other task, mission or commit is refused, even with the correct owner phrase. The function
still makes no request and performs no write.

The completion proof check now fails closed on every part of the proof:

- `verification` must exist and have `ok === true`;
- the stored proof commit must equal the original task directive and the pinned commit;
- the workflow path must be one of the approved independent CI workflows;
- the run id must be a positive safe integer;
- the conclusion must be exactly `success`;
- the task id and the mission read-back must be the pinned pair.

Missing verification, an unsuccessful verification, an unknown workflow, a bad run id, a
non-success conclusion, or a different commit, task or mission all refuse the proof.

The before task must also carry its own pinned `mission_id`. The validator does not read the
mission from `missionAfter` in its place. A missing or mismatched value is refused.

The after task must carry its own pinned `mission_id` too. A completion read-back with no mission,
or with another mission, is refused. The validator does not infer the mission from the before task
or from `missionAfter`.

The post-recovery mission plan must be an array with exactly one task. That task must be
`id = "delivery"`, `external = true` and `status = "completed"`. A missing, empty, multiple,
wrong-task, non-external or incomplete plan is refused.

The recovery record must bind the exact task, commit and attempt count. No acceptance-recovery
table or writer exists today. The current `habitat_ax_workforce_recovery` journal is for workforce
leases and has no commit column, so it cannot prove this record. A one-time recovery action must
add a dedicated record with at least:

- `task_id` equal to the pinned task;
- `mission_id` equal to the pinned mission; it matches the persisted column name;
- `commit` equal to the pinned commit;
- `attempts = 1`;
- a unique constraint on `task_id` so a replay cannot create a second record.

The validator accepts the in-memory form `{ taskId, missionId, commit, attempts }` from that row;
`missionId` is the camelCase form of the `mission_id` column. A missing field, a different task,
mission or commit, or any attempt count other than the number `1` is refused. Until
the dedicated row exists, no recovery can be called successful; this is a required schema change,
not a value that can be inferred.

## 8. Not done

No merge, deployment, migration, SQL, task mutation, recovery action, worker activation or new
acceptance dispatch. No credential, secret or environment value changed.
