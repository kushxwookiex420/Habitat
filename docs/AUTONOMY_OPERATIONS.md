# Autonomy operations: tick ledger, recovery status, supervised cycles

This document describes the operational contract of the durable tick ledger added in migration
`0028_ax_tick_runs.sql` and what is still required before Habitat may run autonomously in staging.

Nothing in this document authorizes a deployment, a migration, a D1 write or enabling execution. Each
of those remains an owner-approved step.

## 1. What a tick is

`scripts/nexus-tick.mjs` executes **at most one unit of work** and exits. It is a process-per-run
entrypoint: no timer, no socket, no background loop. It is the only place recovery work (handoff
reconciliation, admission sweeping, expired-lease recovery, checkpoint persistence) is mounted.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Tick ran. No eligible work is past the stale-queue deadline. |
| 1 | Tick failed: D1 unreachable, schema unavailable, claim failed, or unexpected error. |
| 2 | Tick ran but eligible work has waited past `NEXUS_STALE_QUEUE_SECONDS`. |
| 3 | Not runnable: configuration missing, or `NEXUS_RUNTIME_ENABLED` is not exactly `true`. Nothing was attempted. |

Exit code 3 is a gate, not a run: no tick-run row is written because no work was attempted.

## 2. Durable tick-run ledger (`habitat_ax_tick_runs`)

One row per tick attempt, written by the tick itself:

- `run_id` — `tick_<uuid>`; the idempotency key (`INSERT ... ON CONFLICT DO NOTHING`).
- `lane` — currently `nexus_tick`.
- `outcome` — `running` → `ok` | `failed` | `interrupted` | `incomplete`.
- `started_at`, `finished_at`, `stage`, `code`, `detail` (≤200 chars, diagnostic only).
- Counters: tasks claimed/completed/failed, checkpoints saved/failed, handoffs reconciled,
  admissions swept, and the checkpoint store used.

Rules enforced by `ax-tick-run-repository.mjs`:

- A duplicate `begin()` writes nothing and reports `duplicate: true`.
- `finish()` only closes a `running` row; a second close returns `tick_run_not_open` and cannot rewrite
  a result.
- A row left `running` past twice the lease window is reaped as `interrupted` by the next tick. It is
  never converted to `ok`.
- Retention is bounded: `prune({ keepDays })` deletes only diagnostics older than the window.
- No objective, payload, adapter output, credential or database identifier is stored.

Ledger failure never decides whether a task completed. A task is completed only by the fenced task
repository after its checkpoint write succeeds; the ledger is diagnostics and reports its own failure
in `report.tickRun`.

## 3. What `/system/status` reports

`components.recovery` is built from the **latest durable run**, not from the web process's mounts:

| State | Meaning |
| --- | --- |
| `observed` | Last run `ok` and within the freshness window (15 min default). |
| `stale` | Last run `ok` but older than the window, or `running` and abandoned. |
| `running` | A run is in progress; no result yet. |
| `degraded` | Last run was `failed`, `interrupted` or `incomplete`. |
| `unavailable` | The ledger could not be read (for example migration 0028 is absent). |
| `not_mounted` | No durable run exists and this process mounts no recovery component. |

`components.scheduler` continues to report the scheduler's own verdict with the same freshness rule.
A durable policy, a mounted process, an active tick and an available executor are separate facts:

- `scheduler.enabled` / `scheduler.enabledByPolicy` — the persisted policy is on. This is not proof
  that a process is mounted or that a tick is running.
- `scheduler.configured` — a scheduler record exists.
- `scheduler.runtimeMounted` — this process mounted a scheduler.
- `scheduler.activelyTicking` — a tick is in progress. A closed or interrupted run is not active.
- `scheduler.lastTickHealthy` — the last completed tick succeeded and is inside the freshness window.
- `scheduler.stale` / `scheduler.failed` — independent freshness and failure verdicts.
- `scheduler.operational` — true only for a mounted, healthy, fresh scheduler with no failure.
- `scheduler.executorEnabled` — the `NEXUS_RUNTIME_ENABLED` gate.
- `scheduler.executorAvailable` — the observed executor can claim work. A gate that is on over an
  unmounted executor is reported as unavailable.

GitHub Actions cron state is external. `/system/status` does not invent it: the recurring workflow
stays disabled while `HABITAT_STAGING_SCHEDULER_ENABLED` is not `true`, and a manual run needs its
own confirmation. The internal scheduler can therefore be policy-enabled while no external run is
delivering ticks.

`components.tasks` reports ledger counts by status from the task list the caller supplies.

## 4. Continuous scheduling (not yet installed)

A 512 MB free Render web service sleeps and cannot be trusted to tick. The tick is deliberately a
one-shot process. Continuous operation therefore needs an **external** trigger. None is installed by
this milestone. Acceptable designs, each requiring owner approval and no paid dependency:

1. **GitHub Actions scheduled workflow** running `node scripts/nexus-tick.mjs` with repository secrets
   for `CLOUDFLARE_ACCOUNT_ID`, `HABITAT_D1_DATABASE_ID`, `HABITAT_D1_API_TOKEN` and
   `NEXUS_RUNTIME_ENABLED=true`. Free for public repositories within minute limits; the workflow needs
   its own concurrency group so two runs never overlap.
2. **An owner-operated host / cron** with the same environment, invoking the same command on a fixed
   interval, with output captured as evidence.

Constraints for either design:

- One tick at a time per lane; overlapping runs are safe for claims but make the ledger harder to read.
- The scheduler's recorded tick count and freshness are the operator's signal, not the trigger's own
  logs.
- Secrets live in the scheduler's secret store, never in the repository.
- A failed tick must be visible: exit 1/2 surfaces in the workflow run history.

## 5. Supervised autonomous cycle (requires separate approval)

The first real cycle must be observed, not assumed:

1. Owner approves and applies migration 0028 to the **staging** D1 database
   (`STAGING_D1_DATABASE_ID`, never production) and records the migration output.
2. Owner approves a staging deployment of the integrated branch.
3. Owner authorizes one tick with `NEXUS_RUNTIME_ENABLED=true` and scoped D1 writes, for a single
   queued task with a read-only adapter.
4. Capture the tick's JSON report and the resulting row in `habitat_ax_tick_runs`.
5. Read `/system/status`: `recovery.state` must be `observed` (fresh `ok`), `scheduler` must not be
   `stale`, and `execution` must show what actually happened.
6. Only then consider a second tick and a continuous trigger.

If any of steps 1–3 is refused or fails, stop. Do not enable the executor to "see if it works", and do
not treat a 200 from `/system/status` as proof of a run.
