# MISSION-075 report

All facts read on 2026-12-09 in this session. No migration, D1 write, tick, deploy, publish, spend or
production change was made.

## Phase 1 — live state

| Fact | Value |
|---|---|
| `origin/main` | `b26e133d439c5b1e7d5d34586507c698a0ef5438` |
| `origin/staging/integration` | `77be395c0b9dcd8ddf924b139a5de03fe88fafb0` |
| #234 merge commit | `77be395c` — MERGED, verified ancestor of staging (`git merge-base --is-ancestor`) |
| Preceding merges | #233 `c56c8b46`, #232 `19d9aba1`, #231 `c49c51f4`, #230 `861d15c1` |
| Deployed staging (`/health`) | `c56c8b46fe355176baa4fe250dcf31985c6db61a`, HTTP 200 |
| Deploy gap | **#234 is merged but not deployed.** The strict affirmative-control rule is not live. |
| Production (`/health`, read-only) | `0d5eb6e4ab2eb62ee044f2b7708af8a1c250b788` |
| PR #223 | OPEN, head `60bb7710`, base `staging/integration`, 69 files |

Three separate scheduling layers, read separately:

| Layer | Reading |
|---|---|
| GitHub workflow schedule | `staging-scheduler-recurring.yml` has a `*/10` cron gated on a repository variable; the manual tick workflow is dispatched only. |
| Durable D1 scheduler row | `/system/status` `scheduler.schedule = null`, `tickCount = 15`, `failures = 0`, `lastStatus = ok`. |
| Runtime control state | `scheduler.state = stale` (no schedule, tick older than the freshness window); `recovery.state = stale`, `lastSuccessfulRunAt = 2026-12-09T01:12:53.264Z`. |
| Deployed runtime version | `c56c8b46`, i.e. it does not contain #234. |

Tests on the exact staging head `77be395c`: `npm test` → **2418 pass, 0 fail, exit 0** (104 s);
`npm run check` exit 0.

## Phase 2 — #223 reader sliced out (migration-free)

New file `ax-supervisor-operational-reader.mjs` (521 lines) taken from
`origin/mission/071-autonomous-supervision:ax-supervisor-operational-reader.mjs`, cut at
`createOperationalSignalReader`. Left out deliberately:

- `createDurableLeaseRecovery`, the only writer in that file (`UPDATE habitat_ax_workforce_leases`).
- The mission-071 tick authorization layer, which needs migration `0033`.
- `ax-scheduler-compat.mjs`, `command-routes.mjs`, `ax-bounded-scheduler.mjs` and workflow changes.

Dependency map — every table the reader touches and the migration that creates it:

| Table | Migration |
|---|---|
| `habitat_ax_missions`, `habitat_ax_mission_events` | `0011_ax_missions.sql` |
| `habitat_ax_workforce_executions`, `_leases`, `_workers` | `0018_ax_workforce_v1.sql` |
| `habitat_ax_tick_runs` | `0028_ax_tick_runs.sql` |
| `habitat_ax_access_requests` | `0008_ax_capability_registry.sql` |
| `habitat_paired_devices` | no `CREATE` in `migrations/` (pre-migration table) |
| `habitat_ax_scheduler_state` | no `CREATE` in `migrations/` (created by the scheduler store) |

`0033` is not needed: it adds the sibling table `habitat_ax_tick_run_authorization`, which the reader
never reads. The two tables without a migration are a real risk and are handled as a reported
`unavailable` domain, never as healthy.

Read-only by construction: the slice issues only `SELECT` (asserted by a test that inspects every SQL
string). It cannot claim a task, write scheduler state or dispatch work.

Added `operationalVerdict(collection, refusal)`: one truthful verdict composed from the reader and the
#234 control rule. `ok: true` only when every domain answered and none is degraded; a refusal from
`executionRefusal` turns the verdict `paused`/`stopped`/`unknown` with `ok: false`.

Tests — `tests/mission-075-operational-reader.test.mjs`, **8/8 pass**:

1. readable store, scheduler healthy only when enabled and fresh;
2. no query function → every domain `unavailable`, no throw;
3. missing tables → every domain `unavailable`, verdict `degraded`, `ok: false`;
4. one failing table does not poison the others, verdict `degraded`;
5. malformed records and an unparseable tick are never `healthy`;
6. truncated lease inventory is flagged (`signals.truncated`, `inventoryComplete: false`);
7. verdict is never green while control is `paused`, `stopped`, unknown or unavailable;
8. only `SELECT` statements are issued.

Full suite with this slice: **2426 tests, 2426 pass, 0 fail, exit 0**. `npm run check` exit 0.

## Phase 3 — lifecycle status

Verified in earlier missions with live staging evidence: intake → plan → assign → lease → execute →
independent verify → durable record → complete, plus deadline interruption, resume, and idempotent
replay (mission `msn_41ffe47af2d5ee78c0facd1e`, events 78–93).

Not yet covered by a test in this mission: concurrent claims, stale-worker fencing, verification
refusal with retry, finalization failure, and interruption between every durable transition. These
need names in the suite before they can be claimed.

## Phase 4 — hard restart

Not run, and not requested. The Render key in this session has no `services.read_write`. The exact
owner procedure and the pre-declared pass/fail rule are in `docs/MISSION-073-RESTART-WINDOW.md`.
No scheduler timeout is offered as a substitute.

## Phase 5 and 6

- Cockpit: the recovery false negative was fixed earlier (#230). The remaining top gap is that
  mission-engine missions have no list route; that needs its own slice.
- Deliverables: both sites re-inspected in Chromium at 390 px and 1280 px. One defect fixed earlier
  (17 px tel:/mailto: tap targets are now 44 px). No overflow, no console errors, no external assets.

## Blockers, in order

1. #234 is merged but **not deployed**; the strict control rule is not live on staging.
2. Migration `0032`/`0033` applied state is unverified here (no D1 credential). #223 cannot merge
   before `0033` is reviewed and applied.
3. Hard-restart recovery needs an owner restart window.
4. #223 still needs a semantic port of its workflow, compat and route slices.

## Next concrete action

Deploy `77be395c` to staging (owner), then the manual tick dispatch already in the runbook proves the
deployed strict rule end to end: a tick with an unreadable control plane must be refused with
`control_state_unavailable`, and the cockpit must show `degraded`, not green.
