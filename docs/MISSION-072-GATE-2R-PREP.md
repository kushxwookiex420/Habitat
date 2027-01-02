# Mission 072 — Gate 2R preparation (Finding 2)

Status: **proposal only.** No merge, deployment, timeout change, overrun acknowledgement, D1 write,
mission, tick or recovery operation was performed. Production was not read or written. Gate 3 is not
started.

This report answers Finding 2 — the 60 s tick bound and the evidence loss after a failed tick — from
the measured Gate 2 timeline, and prepares Gate 2R so a single tick can be accepted reliably.

## 1. State when the work started

| Fact | Verified value |
| --- | --- |
| PR #276 | open, head `844bdc111d856b4b670c6f5e646233f58d7d2890` (`mission/072-live-trial`), base `staging/integration` |
| Mergeability | `MERGEABLE`, `CLEAN` |
| CI at `844bdc11` | “AX status, authorization and command tests” SUCCESS; “test” SUCCESS |
| Deployed staging commit | `1e5fb4ccd719146ddeb741f9edae71b18ea85e68` (unchanged) |
| Tick bound | `maxTickDurationMs=60000`, `maxTaskDurationMs=120000`, `maxTasksPerTick=1` |
| Control plane | `state=running`, version 1, updated 2026-12-06T19:38:19.411Z |
| Staging D1 counts | missions 10, tick_runs 18, assignments 15, mission events 102 (same as after Gate 2) |
| Scheduler revision | 32, updated 2026-12-10T00:22:25.588Z (no new tick) |
| Overrun record | `tick_517e1480-a877-4c6d-bd21-0f45f5c2e489` `interrupted` / `duration_exceeded`, closed 00:22:52.222Z; `consecutive_failures=1`; scheduler lock clear |

The staging process itself had restarted since Gate 2 (`uptimeSeconds=122` at
2026-12-10T01:14:39Z), which is normal for an idle instance. The deployed commit, the limits, the
D1 counts and the revision did not change, so this was not a deployment.

## 2. Measured Gate 2 timeline

All times are UTC on 2026-12-10. Seconds are from the tick ledger `started_at` 00:21:51.564Z. The
sources are the tick-run ledger row, the scheduler row, the mission row and the mission event
stream; none of this is estimated.

| t (s) | Time | Event |
| --- | --- | --- |
| 0.000 | 00:21:51.564 | tick starts (ledger `started_at`) |
| 0.934 | 00:21:52.498 | maintenance begins (scheduler `lastStartAt`) |
| 10.9 | 00:22:02.715 | workforce result `res_0035` (`durability_gap`) |
| 22.3 | 00:22:13.853 | workforce result `res_0036` (`configuration_missing`) |
| 33.5 | 00:22:25.041 | `scheduler.tick` notification recorded |
| 34.0 | 00:22:25.588 | scheduler revision advanced (last maintenance write) |
| 37.2 | 00:22:28.739 | `mission.resumed` — maintenance returned to the bounded scheduler |
| 39.1 | 00:22:30.639 | `mission.run` |
| 44.7 | 00:22:36.297 | `task.assigned` (`asg_0037`, `worker-engineering`) |
| 47.9 | 00:22:39.472 | `task.lease_acquired`, lease expires 00:23:38.825 |
| 58.0 | 00:22:49.520 | worker result recorded on the mission row |
| 59.9 | 00:22:51.564 | the 60 s deadline fires |
| 60.7 | 00:22:52.222 | ledger closed by the old code, while the advance was still running |
| 70.5 | 00:23:02.095 | `task.verified` (`worker-verifier`, recomputed) |
| 71.6 | 00:23:03.136 | `mission.completed` |

Breakdown of the 71.572 s:

| Segment | Measured | Share |
| --- | --- | --- |
| Tick start to maintenance start | 0.934 s | 1.3 % |
| Maintenance (`runOnce`) | 37.175 s | 52.0 % |
| — of which workforce intake and two plan-only runs | 23.0 s | 32.1 % |
| — of which recovery, reconcile, autonomy, findings, notification and completion writes | 14.2 s | 19.8 % |
| Mission advance | 34.397 s | 48.1 % |
| — advance start (resume, run) | 1.900 s | 2.7 % |
| — assignment and lease acquisition | 8.833 s | 12.3 % |
| — worker execution (lease to result) | 10.048 s | 14.0 % |
| — independent verifier recomputation and verification write | 12.575 s | 17.6 % |
| — completion write | 1.041 s | 1.5 % |

Two facts matter for the fix:

1. The tick needed **71.572 s** for work that a 60 s bound can never cover. The overrun was a capacity
   mismatch, not a slow path.
2. The work that was still running when the deadline fired needed **11.572 s** to finish
   (00:22:51.564 → 00:23:03.136). `settleGraceMs` is 10 s, so at a 60 s bound this same workload would
   record `interrupted` with detail `unsettled` and keep the lock, by about **1.6 s**. That is honest,
   but it means the current 60 s bound plus 10 s grace cannot produce `settled_after_deadline` for the
   measured workload either.

The HTTP client saw the response at 00:22:53.959, 64.2 s after it sent the request. The old workflow
then failed the step on `ok:false`, so the D1-advance step and the mission-verification step were
skipped: the durable facts above were never collected by the run.

## 3. Is 180 s justified?

**Yes, for this trial.** The measured need is 71.572 s. 180 s gives 2.5× the measured work and
108 s of margin, which covers a slower cold start, one extra maintenance phase and normal staging
latency without hiding an overrun.

Safety reasoning, item by item:

| Concern | Fact |
| --- | --- |
| Allowed range | `SCHEDULER_BOUNDS.maxTickDurationMs` is 1 000–300 000 ms. 180 000 is inside it. |
| Lock TTL | `holdMs = maxTickDurationMs + graceMs` = 190 s. That is above the 30 s floor and below the 900 s ceiling. |
| Stale-run reaper | `reapStale` runs with `maxAgeMs = holdMs` = 190 s and only closes rows older than that. A live 180 s tick is never reaped. |
| Overlapping ticks | The conditional lock excludes a second caller while its TTL is live, and the workflow serializes dispatches. The TTL is bound + grace, not a hard kill of an executor. A task/verifier that outlives that window can outlive tick ownership; the engine lease limits duplicate task claims but does not prove that no tick work overlaps. Gate 2R is one manual tick with recurring scheduling off. Do not generalize this to a no-overlap guarantee. |
| Lock expiry during settlement | The TTL covers the bound **plus** the 10 s settlement grace. It cannot expire while the tick is still closing (test 7 and test 8 of the deadline suite). |
| Detached work | The tick waits, bounded, for the work to stop before it writes the ledger. If the work does not stop, it keeps the lock and records `unsettled`; the next tick is refused with `overlap` until the TTL expires. |
| Worker shutdown and cancellation | The engine checks `stopReason()` before each mission, before each task and after each task. The lease keeper renews every 20 s against a 60 s lease and halts before release. There is no forced kill of an in-flight executor, which is exactly why settlement and lock retention exist. |
| `maxTaskDurationMs` | 120 s. It is enforced as a bounded-time check on an attempt (`withinTaskDuration()`) and as a policy limit in the control plane, not as a hard cancel of a running executor. A task plus its verifier recomputation can therefore outlast a 180 s tick. |
| Workflow client | `curl --max-time` is raised to 240 s, above the 190 s lock window, so a slow tick is not cut off by the client. |
| Platform | Render documents HTTP responses of up to 100 minutes, so 180 s is not a proxy limit. |
| Workflow job timeout | 12 minutes, unchanged. A 180 s tick plus a 180 s verification poll stays inside it. |
| Cost | No new service, no extra instance, no new request. $0. |

What 180 s **does not** guarantee: a hard ceiling on mission work. The engine can start one task
(worker) and then a second execution for the verifier, so a worst-case mission pass is about
2 × 120 s plus maintenance. At that point the tick still stops at its own deadline, records
`interrupted`, settles or records `unsettled`, and keeps the lock. 180 s is a capacity decision for
the measured Gate 2R mission, not a proof that every mission fits. Raising it to the 300 s maximum
would not remove that property either; only splitting maintenance and mission advancement into
separate ticks would.

Why not keep 60 s and change the acceptance definition: the measured mission cannot complete one
task inside 60 s even when maintenance were free (worker + verifier alone is 22.6 s, plus 8.8 s of
assignment and lease setup, plus 37 s of maintenance). A 60 s acceptance test would always be
`interrupted` and would only test reconciliation, not autonomy. That remains a valid separate test
(option B), but it does not answer Gate 2R.

Other reasons a mission can stay incomplete after one tick, independent of the bound:

- `maxTasksPerTick=1`, so a mission with two or more tasks needs two or more ticks. The Gate 2R
  mission has one task.
- `maxConcurrentTasks=1`: one task runs at a time.
- A refusal from the control plane or an expired lease stops the pass before the next task. That is
  fail-closed by design and must not be retried blindly.
- The scheduler only runs when an authorized caller dispatches it. No timer exists in this
  deployment.

## 4. Evidence hardening for Gate 2R

### 4.1 Workflow changes (`.github/workflows/staging-scheduler-tick.yml`)

| Before | After |
| --- | --- |
| `response="$(curl ...)"`, then `jq -e '.ok == true'` exits the step | The body is written to `.scratch/mission-072r/tick-response.json`, the HTTP code to `tick-http-code.txt` and the curl error to `tick-error.txt`. The step still fails when the tick is not ok. |
| Client timeout 120 s | 240 s, above the 190 s lock window |
| D1-advance, mission-verification steps had no `always()`, so they were skipped after the failed tick | Both run with `if: always()`; the D1 step refuses to compare without the pre-tick row; the mission step resolves `steps.submit_mission.outputs.mission_id`, then `inputs.mission_id`, and fails closed when neither exists |
| The upload step had narrow paths | Uploads `.scratch/mission-072r/` as well |
| No post-tick evidence step | New step **“Collect Gate 2R evidence (runs even when the tick failed)”** |

No `continue-on-error` is used anywhere: `always()` makes the evidence steps run, and their own
failure keeps the job red. An unsuccessful tick can never produce a green workflow.

### 4.2 Collector (`scripts/staging-tick-evidence.mjs`)

One read-only pass, no writes, no tick, no mission:

| Source | Evidence |
| --- | --- |
| `GET /system/status` | deployed commit, staging guard, required configuration, scheduler component |
| `GET /ax/command/scheduler/status` | limits, lock, last run, reaper window |
| `GET /ax/missions/<id>` | mission status, tasks, verifier evidence, event stream |
| `GET /ax/command/notifications?limit=20` | inbox notifications (optional section) |
| staging D1 `SELECT` only | tick ledger rows, scheduler state, control plane limits, assignment rows, recent missions |

It refuses any SQL that is not a `SELECT`, refuses a production host (through the existing staging
resolver) and refuses the known production database id. The resolved mission id is recorded, so a
lost submit step does not hide the mission. A failed read is recorded as an unavailable section and
the bundle is still written.

The verdict is separate from the tick verdict: `ACCEPTED`, `FAILED` or `INCONCLUSIVE`. Acceptance
requires all of: tick HTTP 200 and `ok:true`; ledger row for the same tick id with outcome `ok` and no
`unsettled`; a completed mission independently verified; exactly one assignment event, verification
event and assignment row per task with `attempts=1`; the ledger closed at or after
`mission.completed`; no scheduler lock held; control plane still `running`; staging identity and
expected commit unchanged. A lost tick response is `INCONCLUSIVE`, never a pass.

## 5. Tests and checks

New file `tests/staging-tick-evidence.test.mjs`, isolated fixtures only (fake fetch router, fake
staging D1 reader, temporary directory):

1. A clean tick, verified mission and closed ledger are accepted and the bundle is written.
2. A failed tick (`ok:false`, HTTP 500, ledger `interrupted`) still writes the bundle, and the verdict
   is `FAILED` with the reasons, including `ledger_closed_before_mission_completed`.
3. A lost tick response is `INCONCLUSIVE`, even when the ledger row says `ok`.
4. An unreadable mission read still records every other section and fails evidence completeness.
5. Unsettled work and a held lock fail acceptance.
6. Duplicate assignment events and assignment rows fail acceptance.
7. A maintenance-only tick needs no mission.
8. The D1 helpers refuse non-`SELECT` SQL and the production database.
9. The command line refuses a production host and a missing credential before any request.
10. A failing read through the command line still writes the bundle and exits non-zero.
11. The workflow keeps the tick verdict separate from the mission verdict.
12. The workflow file itself is checked: the tick body is saved before the step can fail, the
    evidence, verification and upload steps carry `always()`, the client timeout is 240 s, and the
    collector is invoked with `--require-mission` when a mission was requested.

Results: 12/12 new tests pass. Full suite: **2748 tests, 2748 pass, 0 fail**. `npm run check`: exit 0
(the new script is in the check list). No existing test was changed.

Safety checks from the request:

| Check | Result |
| --- | --- |
| No duplicate mission execution | The collector counts assignment events, verification events and assignment rows per task and fails on anything but one with `attempts=1` (tests 1, 6). |
| No overlapping tick ownership | Not proven beyond the live lock TTL. The manual Gate 2R run is single-shot and recurring scheduling remains off; a universal no-overlap guarantee requires a separate executor-lifetime/lock fix. |
| No lock expiry during settlement | TTL 190 s at a 180 s bound (deadline suite test 7). |
| No detached work after tick closure | Settlement wait, `unsettled` detail and lock retention (deadline suite tests 2–3). |
| No false successful tick verdict | Tick step requires HTTP 200 and `ok:true`; collector rejects `ok:false`, `interrupted`, `unsettled` and a held lock (tests 2, 3, 5). |
| No loss of evidence after a failed step | `always()` on every post-tick step plus a collector that writes the bundle on every path (tests 2–4, 10, 12). |
| Production guards unchanged | `resolveOrigin` staging-only check, staging D1 identity check in the workflow, and the new production database refusal (tests 8, 9). |

## 6. Files and proposed diff

| File | Change |
| --- | --- |
| `scripts/staging-tick-evidence.mjs` | New read-only evidence collector and verdict. |
| `tests/staging-tick-evidence.test.mjs` | New isolated tests, 12 cases. |
| `.github/workflows/staging-scheduler-tick.yml` | Save the tick body before failing; `always()` on post-tick evidence, verification and upload; 240 s client timeout; new evidence step; wider artifact paths. |
| `package.json` | `check` also syntax-checks the new script. |
| `docs/MISSION-072-GATE-2R-PREP.md` | This report. |

No scheduler, engine, workbook or control-plane source changed. `maxTickDurationMs` is still 60000 in
staging.

The essential workflow hunk:

```diff
-          response="$(curl -sS --max-time 120 -X POST "${base}/ax/command/scheduler/tick" ...)"
-          printf '%s\n' "${response}" | jq .
-          printf '%s\n' "${response}" | jq -e '.ok == true' > /dev/null
+          code="$(curl -sS --max-time 240 -o "${dir}/tick-response.json" -w '%{http_code}' -X POST "${base}/ax/command/scheduler/tick" ... 2> "${dir}/tick-error.txt")"
+          printf '%s' "${code:-0}" > "${dir}/tick-http-code.txt"
+          ...
+          [ "${tick_ok}" = "true" ]

-      - name: Confirm the tick advanced the staging D1 scheduler row
-        if: env.SKIP_TICK != '1'
+      - name: Confirm the tick advanced the staging D1 scheduler row
+        if: always() && env.SKIP_TICK != '1'

+      - name: Collect Gate 2R evidence (runs even when the tick failed)
+        if: always() && env.SKIP_TICK != '1'
```

## 7. Remaining risks

1. The 180 s figure rests on one measured run (71.572 s). The 2.5× margin is large, but it is not a
   distribution. A second slow sample after deployment would confirm it.
2. The worker execution plus verifier recomputation can exceed 180 s for a slow task. The tick then
   stops at the deadline, records `interrupted` and `settled_after_deadline` or `unsettled`, and the
   lock protects the settlement window. It does not complete the mission.
3. The 10 s settlement grace is shorter than the 11.572 s of post-deadline work measured in Gate 2.
   At a 180 s bound this grace is not reached by the trial mission, so it is left unchanged. It is a
   real residual risk for any overrun near the bound and needs its own evidence before it changes.
4. Staging is a single instance with cold starts. The dispatch may need a warm-up status call; the
   workflow already does one before the tick.
5. The maintenance pass still does about 37 s of work, 23 s of it workforce intake for two known
   plan-only findings. If those change, the measured budget changes with them.
6. The evidence collector's duplicate checks read the last 50 mission events. For a one-task mission
   that is complete coverage; a long mission could hide an older event. The bundle records that limit.
7. The Gate 2 tick took about 60.658 s. The scheduler's overrun refusal compares the previous
   duration with the current bound. If the bound is raised to 180 s first, that prior run is inside
   the new bound, so no acknowledgement is required and `acknowledge_overrun=true` is a no-op.
   Do not perform an acknowledgement as part of this plan.

## 8. Owner approvals required, in order and separately

1. **Merge PR #276** (head after this commit) into `staging/integration`. Not done.
2. **Deploy staging** from that merge and record the deployed SHA. Not done.
3. **Align `HABITAT_EXPECTED_STAGING_COMMIT`** to the deployed SHA. Not done.
4. **Change `maxTickDurationMs` from 60000 to 180000** in the staging control plane as an audited
   owner action. Not done; the live value is still 60000.
5. **Dispatch the Gate 2R tick** (one mission, one tick). Not done. No overrun acknowledgement
   is required after the 180 s limit change; the prior 60.658 s run is below that bound.
6. Gate 3, recurring execution, production and any further timeout change each need their own
   approval.

Suggested Gate 2R dispatch after approvals 1–5:

```bash
gh workflow run staging-scheduler-tick.yml --repo kushxwookiex420/Habitat --ref staging/integration \
  -f confirm=tick -f first_mission=submit-first \
  -f idempotency_key=mission-072r-20261210
```

Then read `evidence.json`, `verdict.json` and `summary.md` from the `first-staging-mission`
artifact: they contain the tick response, ledger row, mission and task status, assignment and lease
state, verifier result, lock and reaper state, notifications, workforce findings and any unsettled
or deadline-exceeded work.
