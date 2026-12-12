# Mission 042 — Dependency and Blocker Report

This map uses repository evidence, not feature names. A component is listed as connected only where
an actual call path exists in the runtime or in the acceptance harness.

## Runtime dependency map

```
HTTP /ax/missions
  └─ mission-runtime.mjs
       ├─ ax-mission-engine.mjs        durable mission aggregate, dependency waves, approval gate
       ├─ mission-pipeline.mjs         deterministic routing, bounded repair, escalation
       ├─ ax-workforce-runtime.mjs
       │    ├─ ax-durable-workforce.mjs
       │    ├─ d1-workforce-repository.mjs
       │    └─ ax-workforce-v1.mjs      leases, fencing, execution ledger
       ├─ worker-executors.mjs          real repo/test/content/ops executors
       └─ worker-verifier              independent recomputation

Scheduler tick
  └─ device-command-bridge.mjs boundedScheduler.runOnce
       └─ ax-scheduler.mjs tick
            ├─ recovery
            ├─ workforce intake / workforce runner
            └─ missionRuntime.tick  -> ax-mission-engine.recover()

Owner cockpit
  ├─ ax-cockpit.mjs
  ├─ ax-autonomy-status.mjs            one evidence-based model
  └─ /system/autonomy                   same model, redacted
```

## Connected today

| Path | Evidence |
| --- | --- |
| Mission → durable store | `mission-runtime.mjs` builds `createMissionRepository`; `ax-mission-engine` persists every transition with version CAS. |
| Mission → workforce | `createMissionService` passes the already-hydrated durable workforce into `createMissionEngine`; no second workforce is built. |
| Mission → execution intent | `ax-mission-engine.runTask` acquires a lease and begins an at-most-once execution before calling the executor. |
| Mission → artifact | `mission-pipeline` routes content/test work to `worker-executors`; artifacts are written under `HABITAT_MISSION_ARTIFACTS_DIR`. |
| Mission → verifier | A separate `worker-verifier` agent recomputes evidence; `ax-workforce.finalize` refuses self-verification. |
| Mission → dependent work | `execute()` only selects a task whose dependencies are all `completed`; a failed verification leaves dependants `pending`. |
| Mission → restart | `ax-mission-engine.recover()` sweeps leases, reconciles in-flight work and executes active missions. |
| Scheduler → mission | `server.mjs` passes `missionRuntime.tick` as `missionTick`; the scheduler tick invokes it while holding the tick lease. |
| Mission → events | `ax-mission-engine.emit` appends to `habitat_ax_mission_events`; Mission 042 adds durable `mission.escalated`. |
| Cockpit → truth | Cockpit builds autonomy from the same `/system/status` collector and provider runtime status; no separate health opinion. |

## Real integration limits

1. **Two mission surfaces share the same data, not one scheduler adapter.** The bounded scheduler
   advances the older mission-graph runtime through `ax-scheduler-missions.mjs`; the richer mission
   engine advances through `missionRuntime.tick` inside the legacy scheduler. Both use durable mission
   rows and are idempotent, but they are separate `advance` entry points. Mission 042 did not merge
   them in production because that would create a second mission authority.
2. **Mission artifacts are filesystem artifacts, not the D1 artifact store.** The D1 artifact store
   (`0032`) and mission artifacts are distinct durability domains. The acceptance suite proves
   filesystem persistence across a process restart; it does not prove D1 object persistence.
3. **Supervisor recovers command tasks, mission recovery recovers mission tasks.** The supervisor
   service in `device-command-bridge` applies `requeue_expired_lease` through the command engine. The
   mission engine has its own `recover()` path. Both are tested, but they are not the same recovery
   ledger.
4. **Mission checkpoints are mission records/events, not the `habitat_ax_run_checkpoints` table.** The
   checkpoint table belongs to the command runtime. The mission aggregate's persisted task state and
   events are its checkpoint. Do not describe them as the same store.
5. **No live scheduler was enabled.** The acceptance calls the real scheduler and supervisor modules
   locally; staging recurring execution remains off.

## Blockers to genuine autonomous operation

| Blocker | State | Why it blocks | Owner action |
| --- | --- | --- | --- |
| Migration 0032 | source checked, not applied | D1 artifact store cannot become durable/healthy without it | Manually dispatch the guarded migration workflow after review |
| Mission/workforce migrations on staging | not verified live | Mission runtime refuses to start without 0011/0010/0018 | Verify schema preflight against staging D1; apply only with approval |
| Staging deployment | not deployed | No live route, scheduler or cockpit observation | Authorize Render staging deploy |
| Provider execution | OFF | No paid inference or external provider is permitted | Separate owner decision; keep OFF for this mission |
| Outbound ChatGPT/connector | absent | No mounted connector, credential or tunnel | Separate owner decision |
| Phone/app cockpit | contract-tested only | No paired device or visual inspection | Pair the phone and inspect once staging is live |
| Live D1 proof | not run | SQLite validates SQL shape, not Cloudflare behavior | Owner-approved live probe after migration and deploy |

## Safe default

When any of the above is missing, `/system/autonomy` must report `BLOCKED` or `UNKNOWN` and the mission
engine must refuse work. A configured migration, a mounted route or a registered agent is not proof of
operational health.
