# Mission 072 — Gate 2 post-trial remediation

Scope: investigate and fix the Gate 2 overrun. No merge, deployment, D1 mutation, overrun
acknowledgement, timeout increase or further live mission was performed.

Live facts this report explains:

| Fact | Value |
| --- | --- |
| Tick | `tick_517e1480-a877-4c6d-bd21-0f45f5c2e489`, started 00:21:51.564Z, closed 00:22:52.222Z |
| Tick verdict | `interrupted`, `duration_exceeded`, `ran:true` |
| Mission | `msn_9e15a2e5495eab9d2409c300`, `mission.completed` at 00:23:03.136Z |
| Mission verdict | `VERIFIED_INDEPENDENT_RESULT`, one task, one assignment, attempts 1 |
| Bound | `maxTickDurationMs=60000`; `maxTaskDurationMs=120000` |

## 1. Why mission advancement continued after the tick deadline

Two independent causes.

**Cause A — the advance was given a fresh window.** In `ax-bounded-scheduler.mjs` the deadline was
computed twice:

```js
runOnce({ ..., deadlineMs: nowMs() + facts.limits.maxTickDurationMs, ... })
// after runOnce returned, 37 s later:
missions.advance({ ..., deadlineMs: nowMs() + facts.limits.maxTickDurationMs, ... })
```

The second expression is evaluated when the advance starts, not when the tick starts. At 00:22:28 the
advance was told its deadline was 00:23:30, so the engine had no reason to stop at 00:22:51. The
engine's own deadline checks (`stopReason` before each task and after each task) were correct; they
were given the wrong number.

**Cause B — the deadline rejected the race, not the work.** The tick used
`Promise.race([inner, deadline])`. When the deadline rejected, the tick closed the ledger and
released the lock while `inner` (maintenance plus the mission advance) was still running. The mission
then finished 11 s later, after the ledger had already recorded `interrupted`.

## 2. Whether cancellation and deadline propagation are enforced

| Path | Before | After |
| --- | --- | --- |
| Tick to maintenance | `runOnce` in `device-command-bridge.mjs` was `async () => scheduler.tick()`; it dropped the context, so maintenance never saw the deadline or the abort signal. | The context is passed: `scheduler.tick({ trigger, signal, deadlineMs })`. |
| Maintenance phases | `ax-scheduler.mjs` `tick({ trigger })` had no deadline awareness; recovery, reconcile, autonomy, findings, improvement and workforce ran unconditionally. | `tick({ trigger, signal, deadlineMs })` checks between phases and stops with `deadline_exceeded` or `advance_aborted`. A cut-off pass returns `ok:false`, so no mission advance follows it. |
| Tick to mission advance | A fresh `now + bound` deadline. | One absolute `deadlineAt` computed once and given to both phases. |
| Mission engine | Correct: `stopReason` before each mission, before each task, after each task, and a completed mission is never relabelled interrupted. | Unchanged. |
| Ledger close | Written while work was live. | Written after the work stops, or after a bounded grace. |
| Lock release | Released while work was live, so a second tick could start on top of it. | Released only when the work stopped. If it did not stop inside the grace, the lock is kept and no second tick can take it. |
| Lock and stale-run window | Set to the tick bound alone, so both expired exactly when settlement began. | Set to the bound plus the settlement grace, so neither the lock nor the reaper can act while the tick is still closing. |

## 3. Why the ledger said interrupted while the mission said completed

Because the two records were written by different clocks. The ledger was closed by the deadline
timer at 00:22:52; the mission was closed by the engine at 00:23:03. Neither record was false about
its own subject: the tick did overrun, and the mission did complete. The defect was that the ledger
was written before the work it started had stopped, so it could not say what the work did.

After the fix the ledger is written after settlement and records the reconciliation:

- `settled_after_deadline` when the work stopped inside the grace, plus `missions_advanced:N`;
- `unsettled` when it did not, with the lock retained.

The outcome stays `interrupted` with code `duration_exceeded`, because the tick did overrun its
bound. The next tick is still refused until an owner acknowledges the overrun. That is deliberate:
the fix makes the record truthful, it does not make an overrun look healthy.

## 4. Whether recovery can reconcile this state without duplicate execution

Yes, and the live evidence already shows it.

- The engine's idempotency is durable: one assignment (`asg_0037`), `attempts=1`, one
  `task.assigned`, one `task.verified`, one `mission.completed`, one mission row.
- A later tick that resumes the same mission sees a completed task and does not re-execute it. The
  engine's `reconcile` and `deriveStatus` paths handle a task that finished after the run that
  started it.
- The fix removes the window in which a second tick could start while the first was still running.
  Before the fix the lock was released at 00:22:52 while the advance ran until 00:23:03; a second
  tick in that window would have been refused by the engine's lease and idempotency, but the
  scheduler lock no longer protected it. After the fix the lock is held until settlement.

## 5. Why maintenance consumed about 37 seconds

The tick's maintenance pass is the legacy scheduler tick. Its phases run in this order: recovery
scan, budget-reservation reconcile, autonomy pass, findings (stuck objectives, expired approvals,
approval expiry, improvement), workforce intake, workforce runner, notification, completion write.

Observed timings from the live run:

| Time (UTC) | Event |
| --- | --- |
| 00:21:51.564 | tick starts |
| 00:22:02.715 | workforce result `res_0035` (`durability_gap`) |
| 00:22:13.853 | workforce result `res_0036` (`configuration_missing`) |
| 00:22:25.041 | `scheduler.tick` notification recorded |
| 00:22:25.588 | scheduler revision advanced |
| 00:22:28.739 | `mission.resumed` — maintenance is over |
| 00:22:30.639 | `mission.run` |
| 00:22:36.297 | `task.assigned` |
| 00:22:49.520 | worker result verified |
| 00:23:02.095 | `task.verified` |
| 00:23:03.136 | `mission.completed` |

Maintenance took about 34 s. The workforce path alone accounts for about 23 s of it (intake plus two
plan-only runs between 00:22:02 and 00:22:25). The mission step then needed about 35 s. Total 71.6 s
against a 60 s bound.

The bound is also smaller than the work it can start: `maxTaskDurationMs` is 120 s, so a tick can
legitimately start a task that cannot finish inside the tick. That is a capacity mismatch, not a
correctness bug, and it is not fixed by this change.

## 6. The two unverified workforce findings

Both come from the improvement pass, not from the mission.

| Task | Kind | Cause on staging |
| --- | --- | --- |
| `task-durability_gap-de7db19e61443206` | `durability_gap` | `/system/status` reports `storage.secretVaultReady=false`. |
| `task-configuration_missing-e4474aa82eb625e6` | `configuration_missing` | `requiredConfiguration.missing` = `HABITAT_DEVICE_PAIRING_BOOTSTRAP_CODE_HASH`, `HABITAT_DEVICE_PAIRING_BOOTSTRAP_EXPIRES_AT`, `HOME_BRIDGE_URL`, `HOME_BRIDGE_AX_TOKEN`, `HOME_BRIDGE_BUFF_TOKEN`. |

`ax-workforce-intake.mjs` turns each finding into a task with a stable id derived from the finding,
so the same finding does not create a new task every tick. `coder.workforce` runs the plan-only
`habitat-planner` adapter, which returns `partial` with the evidence
`plan-only: no code executor is attached to this deployment`. `ax-workforce.mjs` `finalize()` then
records `unverified` with code `independent_verification_required` because no verifier agent was
supplied. Nothing was executed, changed, published or spent. These are honest findings, not failures
of the mission.

## 7. Changes in this remediation

| File | Change |
| --- | --- |
| `ax-bounded-scheduler.mjs` | One absolute `deadlineAt` for maintenance and advance; the tick waits, bounded by `settleGraceMs`, for in-flight work to stop before writing the ledger; ledger detail records `settled_after_deadline` / `unsettled` and `missions_advanced:N`; the lock is retained when the work did not stop; the result reports `deadlineAt` and `settled`. |
| `device-command-bridge.mjs` | The bounded scheduler's `runOnce` passes `trigger`, `signal` and `deadlineMs` into the legacy tick instead of dropping them. |
| `ax-scheduler.mjs` | `tick({ trigger, signal, deadlineMs })` checks between phases and stops with `deadline_exceeded` or `advance_aborted`; a cut-off pass returns `ok:false`, `stopped:true` and records a `degraded` completion. |
| `tests/mission-072-deadline-reconciliation.test.mjs` | Nine regression tests, isolated fixtures only. |

Execution authorization is unchanged: every path still starts with `executionRefusal(controls)` and
refuses on a missing, unreadable or non-`running` control plane.

## 8. Regression tests

All nine use the real in-memory tick ledger and fake controls. No network, no D1, no staging.

1. The advance receives the tick's absolute deadline, not a fresh window (fails on the old code:
   the advance deadline was `runStart + 520 ms` instead of `runStart + 400 ms`).
2. Work that finishes after the deadline is awaited before the ledger is written; the ledger detail
   contains `settled_after_deadline` and `missions_advanced:1`; `finish` is called after the advance
   resolves.
3. Work that never stops is not awaited forever; `settled:false`, detail `unsettled`, and an
   owner-acknowledged second tick is refused with `overlap` because the lock was kept.
4. A tick inside its bound records `ok`, no detail, and releases the lock.
5. Maintenance with an already-expired deadline starts no phase, returns `deadline_exceeded`, and
   records a `degraded` completion.
6. An aborted signal starts no phase and returns `advance_aborted`.
7. With a 45 s bound and a 10 s grace, the lock is requested for 55 s and the stale-run window is
   55 s. On the previous commit both were 45 s, so both expired when settlement started.
8. A second owner cannot take the lock between the deadline and settlement; it is released only
   after the work stops.
9. Work that never settles leaves a lock that is still held and not expired, so the next tick is
   refused with `overlap` rather than running on top of it.

## 9. Proposed acceptance test (Gate 2R)

This needs its own approvals: deploy the fix, then one mission and one tick. It is not started.

Preconditions:

1. The fix is merged and deployed to staging; `/system/status.commit` equals the approved commit.
2. `HABITAT_EXPECTED_STAGING_COMMIT` equals that commit.
3. The overrun from Gate 2 is acknowledged once, or the next tick is refused with
   `duration_exceeded` before it starts.

Steps, one mission and one tick:

1. Submit the same bounded read-only mission with a new idempotency key.
2. Run one tick.
3. Read the tick ledger row and the mission event stream.

Pass criteria:

| Check | Expected |
| --- | --- |
| Mission | `completed`, task verified by `worker-verifier` with `recomputed=true` |
| Assignment | exactly one, `attempts=1` |
| Ledger close time | at or after the `mission.completed` event time |
| Ledger detail | `settled_after_deadline` with `missions_advanced:1`, or `ok` with no overrun |
| Duplicate execution | one `task.assigned`, one `task.verified`, one `mission.completed` |
| Second tick | refused by `overlap` while the first is live, or by `duration_exceeded` after an overrun |
| Control plane | still `running`; no pause or stop was triggered |

Stop conditions: any second assignment, any ledger close before the mission event, any `unsettled`
detail, or any control-plane change.

Capacity decision, to be taken with the Gate 2R numbers:

- If the tick still overruns, the measured work is about 72 s against a 60 s bound, and
  `maxTaskDurationMs` is 120 s. The evidence supports raising `maxTickDurationMs` to 180 s, or
  splitting maintenance and mission advancement into separate ticks.
- Do not raise it before Gate 2R. The fix changes when the ledger is written; it does not change how
  long the work takes.

## 10. Not done

- No overrun acknowledgement. The scheduler still refuses the next tick, as designed.
- No timeout change.
- No merge, deployment or D1 mutation.
- No further live mission.
- Gate 3 not started.
