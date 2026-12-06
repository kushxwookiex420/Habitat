# Mission 046 — operational core: checkpoint record

## Verified baseline (this checkpoint)

- `staging/integration`: `952be205` (green: 2070/2070, `npm run check` exit 0)
- `main`: `8a47194b` (unchanged)
- Live staging: not re-confirmed in this checkpoint; last confirmed at `1ee5aea3`
- Tracked evidence file `.scratch/mission-043/lifecycle.json` was dirty from acceptance
  runs and has been restored to its committed content.

## Current phase

PHASE 0 complete. PHASE 3 (authoritative scheduler) NOT STARTED on this branch.
No scheduler, route, worker or configuration change is included.

## Confirmed gaps (from the repository)

- `createBoundedScheduler` returns `{ status, configure, tick, emergencyStop, store }`;
  `tick({ trigger })` matches the route call shape.
- Its `tick` returns `{ schemaVersion, ok, ran, code, trigger, ... }` and answers
  `code: "disabled"` until configured — the reason tests 730–733 failed under a provider swap.
- `runOnce` delegates to `resolveScheduler().tick()`, keeping one maintenance implementation.
- `reapStale` (`ax-tick-run-repository.mjs`) has no tick-path caller.
- `POST /ax/command/scheduler/tick` calls `scheduler.tick({ trigger })`; `GET .../status` calls
  `scheduler.status()`; both are served by `resolveScheduler()`.

## Next concrete action (one batch on this branch)

1. `ax-scheduler-compat.mjs` mapping bounded results to the legacy contract, never turning
   disabled/stopped/overlap/degraded into success; unit tests.
2. Explicit `configure({ enabled, intervalMs })`, persisted, readiness reported separately from
   execution permission.
3. Point `schedulerProvider` at the adapter; leave legacy code in place.
4. Invoke `reapStale` inside the bounded tick and record the outcome on the tick-run row.
5. `scripts/scheduler-unification-acceptance.mjs` for A–J over the sqlite D1 shim, two OS processes,
   with tests 730–733 green.

## Owner approvals

None granted. Deploy, env change, worker, recovery, R2, D1 migration and autonomy all remain
unapproved and untouched.

## Safety state

Worker disabled, recovery disabled, autonomy Level 0, no R2 bucket, no deployment, no env change,
production and `main` untouched.

## Checkpoint 2 — Mission 047 scorecard

- Branch `mission/046-operational-core`; code unchanged from `952be205`.
- Added `docs/HABITAT-OPERATIONAL-SCORECARD.md`: **38/100**, scored only from evidence, with
  per-capability limitations and the dependency-ordered path to 90.
- Scheduler unification remains NOT STARTED; no unprovable change was made.
- Next action unchanged: `ax-scheduler-compat.mjs`, explicit configure, route wiring, `reapStale`
  in the bounded tick, `scripts/scheduler-unification-acceptance.mjs` (A–J, two OS processes),
  tests 730–733 green, then full suite + three acceptance scripts against the final SHA.
- Worker disabled, recovery disabled, autonomy Level 0, no deploy, no env change, no R2, no spend,
  production and `main` untouched.
