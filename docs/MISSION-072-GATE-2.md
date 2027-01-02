# Mission 072 — Gate 2 evidence

Authorization: owner approved `approve-mission-072-gate-2` on 2026-12-10.
Scope: exactly one bounded synthetic mission and exactly one scheduler tick. No recurring activation,
no second mission, no second tick, no recovery operation, no deploy, no merge, no production access.

Result in one line: **the mission passed independent verification; the tick ledger recorded an
overrun (`duration_exceeded`) because the mission advance finished 11 s after the tick's 60 s bound.**

## 1. Preflight

| Item | Value |
| --- | --- |
| Time | 2026-12-10T00:21:06Z |
| `GET /system/status` | HTTP 200 |
| Deployed commit | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` |
| Expected commit variable | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` |
| Identity check | `ok:true`, environment `staging`, `marked=true`, `databaseGuardActive=true`, `productionDatabaseRefused=false` |
| Scheduler before | `state=stale`, `enabled=true`, `missedTicks=276`, last run 2026-12-09T01:12:53Z |
| Tasks before | total 1, completed 1 |

## 2. Mission scope

| Item | Value |
| --- | --- |
| Objective | analyse the repository tests tree and report deterministic evidence |
| Tasks | one, `t1`, requires `engineering` |
| Constraints | read-only, no external action, no deploy, no spend |
| Project | `staging-acceptance` |
| Idempotency key | `mission-072-t1-gate2` |
| Expected outcome | mission `completed`, task verified by a different agent with recomputed evidence |

## 3. Submission

| Item | Value |
| --- | --- |
| Workflow run | 48438978703, `workflow_dispatch`, ref `staging/integration`, head `1e5fb4cc` |
| Dispatched | 2026-12-10T00:21:22Z |
| Submit report time | 2026-12-10T00:21:42.071Z |
| HTTP | 201, `ok:true`, `replay:false` |
| Mission id | `msn_9e15a2e5495eab9d2409c300` |
| Status at submit | `planned` |

The submit step passed its own identity preflight against the deployed commit.

## 4. The one tick

| Item | Value |
| --- | --- |
| Tick id | `tick_517e1480-a877-4c6d-bd21-0f45f5c2e489` |
| Started | 2026-12-10T00:21:51.564Z |
| Closed | 2026-12-10T00:22:52.222Z |
| Response | `ok:false`, `code:"duration_exceeded"`, `error:"scheduler tick exceeded 60000ms"`, `ran:true` |
| Ledger row | outcome `interrupted`, code `duration_exceeded` |
| Workflow step | failed, so the post-tick D1 check and the mission poll were skipped |

The tick did run. `ran:true` and the durable rows below prove it. It was closed as interrupted
because the work crossed `maxTickDurationMs=60000`.

## 5. Actual state transitions (durable mission events)

| Seq | Time (UTC) | Event | Detail |
| --- | --- | --- | --- |
| 98 | 00:21:49.208 | `mission.planned` | 1 task, 1 milestone, 0 approvals |
| 99 | 00:22:28.739 | `mission.resumed` | status `planned`, runId `tick_517e1480…` |
| 100 | 00:22:30.639 | `mission.run` | status `running`, same runId |
| 101 | 00:22:36.297 | `task.assigned` | `t1` → `worker-engineering`, assignment `asg_0037` |
| 102 | 00:22:39.472 | `task.lease_acquired` | lease `lse_4eddda87269b4e2cffdff2dc`, expires 00:23:38 |
| 103 | 00:23:02.095 | `task.verified` | verifier `worker-verifier`, tests 0/0/0 |
| 104 | 00:23:03.136 | `mission.completed` | 1 task |

The tick closed at 00:22:52.222. Events 103 and 104 happened after that.

## 6. Durable evidence

| Row | Value |
| --- | --- |
| Mission `msn_9e15a2e5495eab9d2409c300` | `completed`, created 00:21:48.365Z, updated 00:23:02.712Z |
| Task `t1` | `completed`, agent `worker-engineering`, assignment `asg_0037`, verifier `worker-verifier` |
| Worker evidence | `eng.files=308`, `eng.bytes=2944450`, `eng.markers=2`, `eng.tree_sha256=9655ab87038969b345d2279c1b75bac2a0d77814dbb0363b175458e679754bfa` |
| Assignment `asg_0037` | state `completed`, `attempts=1`, assigned 00:22:31.460Z, updated 00:23:00.438Z |
| Result `res_0038` | status `verified`, verifier `worker-verifier`, at 00:22:49.520Z |
| Scheduler row | revision 30 → 32, `updated_at=2026-12-10T00:22:25.588Z` |
| Notification | `ntf_dd1d8ace…`, type `scheduler.tick`, status `recorded`, 00:22:25.041Z |
| Mission count | 9 → 10 |
| Tick-run count | 17 → 18 |
| Assignment count | 14 → 15 |
| Checkpoint rows | 2 → 2 (no new run checkpoint for a single-task mission) |

## 7. Independent verification

| Item | Value |
| --- | --- |
| Verifier agent | `worker-verifier`, different from `worker-engineering` |
| Verification evidence | `verifier:recomputed=true`, `verifier:evidence_match=true`, `verifier:artifacts_checked=0`, `verifier:tests_consistent=true`, `verifier:second_run_status=completed` |
| Result row status | `verified` |
| Runner classifier on the real rows | `VERIFIED_INDEPENDENT_RESULT` |
| Classifier detail | every task has matching durable assignment and verification events before completion, explicit passing counters, and independent recomputation |
| Verified task ids | `["t1"]` |
| Event count checked | 7 |

The classifier was run locally with the real mission record and the real event stream from staging
D1. The workflow's own poll step was skipped because the tick step failed first.

## 8. No duplicate execution

| Check | Result |
| --- | --- |
| Assignments for `msn_…t1` | exactly 1 (`asg_0037`) |
| Assignment attempts | 1 |
| `task.assigned` events | 1 |
| `task.verified` events | 1 |
| `mission.completed` events | 1 |
| Mission rows for this id | 1 |
| Second submission | none; the workflow ran once and the key is fixed |

## 9. Finding: the tick bound is shorter than the work it starts

The tick spent about 37 s on its maintenance pass before it resumed the mission at 00:22:28. The
mission step then needed about 35 s, so it crossed the 60 s bound at 00:22:51. The tick closed as
`interrupted`, but the mission advance kept running and completed at 00:23:03.

Consequences:

- The mission outcome is correct and verified. Nothing was executed twice.
- The tick ledger and the mission disagree about the same run: one says interrupted, the other says
  completed.
- The scheduler now refuses the next tick with `duration_exceeded` until an owner acknowledges the
  overrun. Gate 4 cannot run until that is resolved.
- No external action, spend or production access occurred.

Options, each needing its own approval:

1. Raise `maxTickDurationMs` from 60000 to a value above the observed work (for example 180000). This
   is a control-plane write.
2. Make the mission advance stop at the deadline, so the ledger and the mission agree and the rest
   resumes on the next tick. This is a code change.
3. Acknowledge the overrun once, to allow the next tick. This is a scheduler write.

Option 2 is the honest fix; option 1 alone hides the mismatch. I did not apply any of them.

## 10. Side effects disclosed

| Write | Count | Note |
| --- | --- | --- |
| Mission row | 1 | the approved mission |
| Mission events | 7 | ordered stream above |
| Worker assignment | 1 | `asg_0037`, attempts 1 |
| Worker result | 1 | `res_0038`, verified |
| Tick-run row | 1 | `tick_517e1480…`, interrupted |
| Scheduler revision | +2 | legacy and bounded tick |
| Notification | 1 | `scheduler.tick`, inbox `recorded` |
| Workforce results | 2 | `task-durability_gap-…`, `task-configuration_missing-…`, agent `coder.workforce`, status `unverified`, code `independent_verification_required`, evidence `plan-only: no code executor is attached to this deployment` |

The two workforce results are findings from the tick's improvement pass. They are plan-only and
executed nothing.

## 11. Limits respected

| Limit | Result |
| --- | --- |
| Staging only | yes; production never contacted |
| Exactly one mission | yes, `msn_9e15a2e5495eab9d2409c300` |
| Exactly one tick | yes, `tick_517e1480…` |
| No recurring activation | yes; policy unchanged |
| No additional missions | yes |
| No recovery operations | yes |
| No deployment or merge | yes |
| Stop on uncertain evidence | stopped after the tick; no retry |

Gate 3 has not started and needs its own approval.
