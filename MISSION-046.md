# Mission 046 — operational core: checkpoint record

## Verified baseline (this checkpoint)

- `staging/integration`: `952be205` (green: 2070/2070, `npm run check` exit 0)
- `main`: `8a47194b` (unchanged)
- Live staging: not re-confirmed in this checkpoint; last confirmed at `1ee5aea3`
- Tracked evidence file `.scratch/mission-043/lifecycle.json` was dirty from acceptance
  runs and has been restored to its committed content.

## Historical checkpoint (superseded by the Mission 046 integration below)

The baseline and next-action notes in this section describe the earlier checkpoint at `952be205`.
They are retained as history and must not be read as the current branch state.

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
- Added `docs/HABITAT-OPERATIONAL-SCORECARD.md`: **45/100 at its recorded checkpoint** (`f287fd04`), scored only from evidence, with
  per-capability limitations and the dependency-ordered path to 90.
- Scheduler unification was subsequently locally verified at `00966adf` (10/10 acceptance checks), as recorded in the scorecard.
- Next action unchanged: `ax-scheduler-compat.mjs`, explicit configure, route wiring, `reapStale`
  in the bounded tick, `scripts/scheduler-unification-acceptance.mjs` (A–J, two OS processes),
  tests 730–733 green, then full suite + three acceptance scripts against the final SHA.
- Worker disabled, recovery disabled, autonomy Level 0, no deploy, no env change, no R2, no spend,
  production and `main` untouched.


## Current integration checkpoint — PR #173

- PR: https://github.com/kushxwookiex420/Habitat/pull/173
- Head at review: `daf736686e4f0edd20f2a4563dde1c6dff11eae2`; base: `staging/integration` at `952be205`.
- Full GitHub Actions build/test job and AX PR checks both passed on that exact head SHA.
- Added durable mission graph tables/repository and a mission runtime that reconciles graph tasks with the existing command engine, uses deterministic task identity, and independently verifies artifacts before marking graph tasks verified.
- Added bounded scheduler-to-mission advancement, bounded conflict retries, cancellation handling, and local SQLite / cross-process acceptance coverage.
- Added a provider-neutral gateway with scope checks, idempotency, bounded concurrency/retries/timeouts, audit redaction, kill switch, and independent verification. OpenCode, OpenHands, and Goose remain unconfigured and disabled; tests prove they do not spawn or make requests while disabled.
- Important limitation: the provider gateway is deliberately in-memory/pure at this stage (no database persistence of provider executions). It is a provider seam, not yet restart-durable external-agent execution.
- The mission graph migration `0030_ax_mission_graph.sql` is source-only. It has NOT been applied to staging or production.
- This PR does not deploy Render, enable the worker, enable recovery, change environment variables, provision R2, pair the phone, or modify production.
- Render staging auto-deploy remains disabled. The live staging health/commit has not been re-confirmed at this PR head.
- The scorecard's 45/100 is a historical evidence score at `f287fd04`; it has not been rescored at this PR head. No points are claimed for live operation or autonomy from local acceptance tests alone.
- Merge gate: full CI is green; documentation is now reconciled; before merge, review the final diff and confirm the worker/provider kill switches remain disabled. After merge, staging deployment and migration remain separate gated steps.
- Current operational status: worker disabled, recovery disabled, autonomy Level 0, no provider configured, no R2 bucket, no live 24-hour soak evidence.
