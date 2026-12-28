# Bounded supervised scheduler — staging activation checklist

**Status: nothing in this checklist has been executed.** The scheduler ships disabled
(`enabled: false`), no timer exists in the code, no Render cron job or GitHub schedule was created,
and `NEXUS_RUNTIME_ENABLED` remains `false` on the staging service. Every command below is written
down so the owner can decide later; none of them was run while building Mission 053.

## 1. What exists before activation

| Component | State |
|---|---|
| `ax-bounded-scheduler.mjs` | Implemented, unit-tested. `tick()` is the only entry point; no `setInterval`, no self-scheduling. |
| Execution control plane (`ax-execution-controls.mjs`) | Owns state (running/paused/stopped) and execution limits. Scheduler reads it; it never keeps a second copy. |
| Tick-run ledger (0028) | Applied on staging. Every scheduler run is a durable row with outcome and counters. |
| Staging service executor | `NEXUS_RUNTIME_ENABLED=false`; `workers.execution.canExecute=false`. |
| Trigger | None. There is no recurring workflow, no Render cron job and no background worker. |

## 2. Prerequisites (all must be true, each one independently checked)

1. Staging serves the release candidate commit: `/health` `commit` equals the candidate SHA.
2. `/system/status` reports `components.environment.name=staging` and
   `components.environment.databaseGuardActive=true`.
3. The staging D1 id differs from the production D1 id (the control and tick code refuses equality).
4. Migrations 0026 and 0028 are present. Verify with `node scripts/d1-staging-verify.mjs --mode verify`
   from a job that holds the D1 credential; **do not** run `--mode migrate` as part of activation.
5. Mission 050 and Mission 051 evidence rows still exist (`habitat_command_tasks`,
   `habitat_ax_run_checkpoints`, `habitat_ax_tick_runs`).
6. The command queue is understood: no unknown eligible task, and the one pre-existing blocked row
   (adapter-less, unclaimable) is still present and untouched.
7. `NEXUS_RUNTIME_ENABLED` is still `false` **before** activation, so the service itself cannot execute.

Stop if any of 1–7 is ambiguous. A missing fact is never treated as healthy.

## 3. Owner approvals required (in this order)

Activation is a chain of separate decisions. Approving one does not approve the next.

| # | Decision | Why it is separate |
|---|---|---|
| A | Accept the release candidate commit on `staging/integration` | Code review and CI evidence |
| B | Authorize one **manual** bounded scheduler tick in an isolated job | Proves the tick path on real staging without persistent execution |
| C | Authorize a single supervised task through the scheduler (the Mission 050 task shape) | Proves claim → execute → ledger under the scheduler |
| D | Authorize a recurring trigger (Render cron job **or** GitHub schedule) | This is the step that creates autonomy; it is never implied by A–C |
| E | Authorize enabling a non-zero `intervalMs` and `enabled: true` | Policy change; bounded and reversible |

Until D and E are both granted, Habitat runs only when a human triggers a single tick.

## 4. Commands that would be run (not run here)

Read-only inspection first:

```bash
curl -sS "$STAGING_BASE_URL/health" | jq '{commit, nexus}'
curl -sS "$STAGING_BASE_URL/system/status" | jq '.components | {environment, scheduler, recovery}'
curl -sS "$STAGING_BASE_URL/ax/command/cockpit" -H "authorization: Bearer $AX_TOKEN" | jq
```

One bounded tick, in an isolated CI job with the staging D1 credential and
`NEXUS_RUNTIME_ENABLED=true` scoped to that process only:

```bash
# The scheduler refuses when disabled, so the job enables the policy for the duration of one run:
node -e '
import("./ax-bounded-scheduler.mjs").then(async ({ createBoundedScheduler }) => { /* configured by the job */ });
'
# or, once the integration wiring exists, through the one-shot entry point the job already uses:
node scripts/nexus-tick.mjs
```

Enable the policy (owner-authenticated, audited):

```bash
curl -sS -X POST "$STAGING_BASE_URL/ax/command/control/scheduler" \
  -H "authorization: Bearer $AX_TOKEN" \
  -H "x-owner-device-id: $OWNER_DEVICE_ID" \
  -H "x-owner-device-token: $OWNER_DEVICE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"enabled":true,"intervalMs":300000,"maxTasksPerTick":1,"maxTickDurationMs":60000,"failureThreshold":3}'
```

Pause, resume and stop:

```bash
curl -sS -X POST "$STAGING_BASE_URL/ax/command/control/pause"  -H "authorization: Bearer $AX_TOKEN" -H 'content-type: application/json' -d '{"reason":"maintenance"}'
curl -sS -X POST "$STAGING_BASE_URL/ax/command/control/resume" -H "authorization: Bearer $AX_TOKEN" -H 'content-type: application/json' -d '{}'
curl -sS -X POST "$STAGING_BASE_URL/ax/command/control/stop"   -H "authorization: Bearer $AX_TOKEN" -H "x-owner-device-id: $OWNER_DEVICE_ID" -H "x-owner-device-token: $OWNER_DEVICE_TOKEN" -H 'content-type: application/json' -d '{"reason":"owner emergency stop"}'
```

The route names above are the mounted routes in `ax-control-routes.mjs` and `command-routes.mjs`.
The scheduler, stop, reset, limits and cancel routes require both the Ax credential and the paired
owner device headers; pause and resume require only the Ax credential. Re-check the routes against
the deployed commit before activation.

## 5. Verification after a manual tick

1. `GET /ax/command/scheduler/status` (or the cockpit) shows `enabled`, `state`, `intervalMs`,
   `lastRun.runId`, `missedTicks: 0`, `stale: false`.
2. The tick-run row exists with `outcome: "ok"` and counters matching the work performed.
3. `GET /ax/command/control/events` shows the configuration and tick events with actor and timestamp.
4. `/system/status` `components.recovery.lastRun.runId` equals the scheduler run id.
5. A second tick started concurrently returns `overlap` and records nothing.
6. A pause makes the next tick return `paused`; a resume makes it run again.
7. A stop makes the next tick return `stopped` and leaves any `working` task recoverable.

## 6. Rollback and emergency shutdown

| Situation | Action | Effect |
|---|---|---|
| Wrong behaviour, no harm yet | `POST /ax/command/control/pause` | New claims stop; running work finishes |
| Anything looks unsafe | `POST /ax/command/control/stop` | Claims and recovery requeue stop; leases expire and work stays recoverable |
| Recurring trigger misbehaving | Delete/disable the trigger (Render cron job or GitHub schedule) | No further ticks are started |
| Scheduler policy wrong | `POST /ax/command/control/scheduler {"enabled":false}` with owner device headers | Policy off; no run starts |
| Release candidate is bad | Redeploy the previous known-good staging commit (owner action) | Service returns to the prior build |
| Need to un-execute entirely | Keep `NEXUS_RUNTIME_ENABLED=false` and leave the trigger off | Staging returns to manual, on-demand operation |

A stop never deletes evidence: tick runs, checkpoints and task rows remain. Reset only after the cause
is understood, and only from an owner-attested session.

## 7. What is explicitly **not** part of activation

- No migration is applied by activation; 0026/0028 are verified, not created.
- No Render service configuration is changed by this checklist.
- No production service, branch or database is touched.
- No paid service, purchase, publication or external message is involved.
- The scheduler cannot create a recurring trigger by itself; only the owner can.
