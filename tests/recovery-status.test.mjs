import test from "node:test";
import assert from "node:assert/strict";
import { buildRecoveryStatus, buildSchedulerStatus } from "../recovery-status.mjs";
import { buildSystemStatus } from "../system-status.mjs";

const NOW = Date.parse("2026-12-06T07:30:00.000Z");

test("recovery with no input reports not_mounted and claims no result", () => {
  const status = buildRecoveryStatus(null);
  assert.equal(status.state, "not_mounted");
  assert.equal(status.implemented, true);
  assert.equal(status.mountedCount, 0);
  assert.equal(status.lastResult, null, "absent evidence is not success");
  assert.equal(status.lastSuccessfulRunAt, null);
  for (const item of Object.values(status.capabilities)) {
    assert.equal(item.state, "not_mounted");
    assert.equal(item.mounted, false);
    assert.equal(item.lastResult, null);
    assert.equal(item.lastRunAt, null);
    assert.ok(item.runsIn, "each capability names where it actually runs");
  }
});

test("mounted without a run is unverified, not healthy", () => {
  const status = buildRecoveryStatus({ handoffReconciliation: { mounted: true } });
  assert.equal(status.state, "mounted_unverified");
  assert.equal(status.capabilities.handoffReconciliation.state, "mounted_unverified");
  assert.equal(status.lastResult, null);
});

test("an observed run reports its result and time, and a success timestamp is kept", () => {
  const at = "2026-12-06T07:00:00.000Z";
  const status = buildRecoveryStatus({
    handoffReconciliation: { mounted: true, lastResult: "ok", lastRunAt: at },
    admissionSweep: { mounted: true, lastResult: "ok", lastRunAt: at },
    lastSuccessfulRunAt: at
  });
  assert.equal(status.state, "observed");
  assert.equal(status.lastResult, "ok");
  assert.equal(status.lastSuccessfulRunAt, at);
  assert.equal(status.capabilities.admissionSweep.lastRunAt, at);
});

test("a missing dependency is unavailable with a code, and a failed run degrades the component", () => {
  const missing = buildRecoveryStatus({
    checkpointPersistence: { mounted: true, available: false, code: "checkpoint_schema_missing" }
  });
  assert.equal(missing.capabilities.checkpointPersistence.state, "unavailable");
  assert.equal(missing.capabilities.checkpointPersistence.code, "checkpoint_schema_missing");
  assert.equal(missing.state, "degraded");
  assert.equal(missing.lastResult, null, "unavailable is not a successful run");

  const failed = buildRecoveryStatus({
    handoffReconciliation: { mounted: true, lastResult: "failed", lastRunAt: "2026-12-06T07:00:00.000Z", code: "handoff_reconcile_failed" },
    lastSuccessfulRunAt: "2026-12-06T06:00:00.000Z"
  });
  assert.equal(failed.state, "degraded");
  assert.equal(failed.lastResult, "failed");
  assert.equal(failed.lastFailure.code, "handoff_reconcile_failed");
  assert.equal(failed.capabilities.handoffReconciliation.lastRunAt, "2026-12-06T07:00:00.000Z");
  // The last success is older than the failure and stays reported as such; neither value is invented.
  assert.equal(failed.lastSuccessfulRunAt, "2026-12-06T06:00:00.000Z");
});

test("recovery status copies no payload, token or arbitrary caller field", () => {
  const status = buildRecoveryStatus({
    handoffReconciliation: {
      mounted: true,
      lastResult: "ok",
      lastRunAt: "2026-12-06T07:00:00.000Z",
      detail: "  3 handoffs\n reconciled  ",
      token: "d1_token_should_not_appear",
      databaseId: "db_should_not_appear"
    }
  });
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes("d1_token_should_not_appear"), false);
  assert.equal(serialized.includes("db_should_not_appear"), false);
  assert.equal(status.capabilities.handoffReconciliation.detail, "3 handoffs reconciled");
});

const iso = (ms) => new Date(ms).toISOString();
const FRESH_INTERVAL_MS = 60_000;

function serviceStatus(overrides = {}) {
  return {
    ok: true,
    scheduler: {
      lastStartAt: iso(NOW - 60_000),
      lastSuccessAt: iso(NOW - 30_000),
      lastStatus: "ok",
      status: "healthy",
      healthy: true,
      missedTicks: 0,
      tickIntervalMs: FRESH_INTERVAL_MS,
      tickCount: 4,
      failures: 0,
      ...overrides
    }
  };
}

test("bounded scheduler status overrides stale legacy history and remains truthful", () => {
  const observed = {
    ok: true,
    scheduler: serviceStatus({
      lastStartAt: iso(NOW - 25 * 60_000),
      lastSuccessAt: iso(NOW - 25 * 60_000),
      status: "healthy",
      tickIntervalMs: FRESH_INTERVAL_MS
    }),
    bounded: {
      ok: true,
      enabled: false,
      state: "disabled",
      intervalMs: 300_000,
      missedTicks: 0,
      consecutiveFailures: 0,
      lastRun: null
    }
  };
  const status = buildSchedulerStatus({ nowMs: NOW, observed });
  assert.equal(status.state, "disabled");
  assert.equal(status.enabled, false);
  assert.equal(status.tickIntervalMs, 300_000);
  assert.equal(status.lastRunAt, null, "legacy history must not be presented as a bounded run");
});

test("bounded scheduler pause and stop states are preserved", () => {
  for (const state of ["paused", "stopped"]) {
    const status = buildSchedulerStatus({
      nowMs: NOW,
      observed: {
        ok: true,
        bounded: {
          ok: true,
          enabled: true,
          state,
          intervalMs: 300_000,
          missedTicks: 0,
          consecutiveFailures: 0,
          lastRun: null
        }
      }
    });
    assert.equal(status.state, state);
  }
});

test("bounded scheduler fresh run is healthy even when legacy scheduler history is stale", () => {
  const observed = {
    ok: true,
    scheduler: serviceStatus({
      lastStartAt: iso(NOW - 25 * 60_000),
      lastSuccessAt: iso(NOW - 25 * 60_000),
      status: "stale"
    }),
    bounded: {
      ok: true,
      enabled: true,
      state: "healthy",
      intervalMs: 300_000,
      missedTicks: 0,
      consecutiveFailures: 0,
      lastRun: {
        startedAt: iso(NOW - 2_000),
        finishedAt: iso(NOW - 1_000),
        outcome: "ok",
        code: null
      }
    }
  };
  const status = buildSchedulerStatus({ nowMs: NOW, observed });
  assert.equal(status.state, "healthy");
  assert.equal(status.enabled, true);
  assert.equal(status.lastRunAt, iso(NOW - 1_000));
  assert.equal(status.tickIntervalMs, 300_000);
});

test("a fresh successful tick is healthy, and a scheduler never enables execution", () => {
  const fresh = buildSchedulerStatus({ env: { NEXUS_RUNTIME_ENABLED: "false" }, nowMs: NOW, observed: serviceStatus() });
  assert.equal(fresh.state, "healthy");
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.executorEnabled, false, "a ticking scheduler does not enable execution");
  assert.equal(fresh.lastRunAt, iso(NOW - 30_000));
  assert.equal(fresh.nextExpectedAt, iso(NOW + 30_000), "next tick is measured from the last success");
  assert.equal(fresh.tickCount, 4);
});

test("a historic success is stale, even when the record itself says healthy", () => {
  // The failure this prevents: a scheduler that stopped 25 minutes ago still claiming health because
  // a success is on file. 2.5 x a 60s interval is 150s, so this record is far outside the window.
  const historic = serviceStatus({
    lastStartAt: iso(NOW - 25 * 60_000),
    lastSuccessAt: iso(NOW - 25 * 60_000),
    status: "healthy",
    healthy: true
  });
  const status = buildSchedulerStatus({ env: {}, nowMs: NOW, observed: historic });
  assert.equal(status.state, "stale");
  assert.equal(status.fresh, false);
  assert.equal(status.ageMs, 25 * 60_000);
  assert.equal(status.staleAfterMs, 150_000);
  assert.equal(status.lastStatus, "ok", "the historical result is reported, not hidden");
});

test("the freshness boundary is inclusive, and one millisecond past it is not healthy", () => {
  const edge = serviceStatus({ lastSuccessAt: iso(NOW - 150_000) });
  assert.equal(buildSchedulerStatus({ nowMs: NOW, observed: edge }).state, "healthy");
  const past = serviceStatus({ lastSuccessAt: iso(NOW - 150_001) });
  assert.equal(buildSchedulerStatus({ nowMs: NOW, observed: past }).state, "stale");
});

test("missed ticks are degraded, and a failed tick is failed even with a fresh success", () => {
  const degraded = buildSchedulerStatus({ nowMs: NOW, observed: serviceStatus({ missedTicks: 3 }) });
  assert.equal(degraded.state, "degraded");
  assert.equal(degraded.missedTicks, 3);

  const reported = buildSchedulerStatus({ nowMs: NOW, observed: serviceStatus({ status: "degraded", missedTicks: null }) });
  assert.equal(reported.state, "degraded", "the scheduler's own degraded verdict is respected");

  const failed = buildSchedulerStatus({ nowMs: NOW, observed: serviceStatus({ lastStatus: "failed", status: "failed" }) });
  assert.equal(failed.state, "failed");
  assert.equal(failed.fresh, true, "failure is reported even though a recent success exists");
});

test("a scheduler that never ran is never_run and claims no result", () => {
  const never = buildSchedulerStatus({
    nowMs: NOW,
    observed: { ok: true, scheduler: { lastStartAt: null, lastSuccessAt: null, lastStatus: null, status: "never_run", missedTicks: null, tickIntervalMs: FRESH_INTERVAL_MS, tickCount: 0, failures: 0 } }
  });
  assert.equal(never.state, "never_run");
  assert.equal(never.lastRunAt, null);
  assert.equal(never.fresh, null);
  assert.equal(never.nextExpectedAt, null);
});

test("an unreadable scheduler store is unavailable and claims no run", () => {
  const unavailable = buildSchedulerStatus({ nowMs: NOW, observed: { ok: false, code: "scheduler_status_unavailable" } });
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.code, "scheduler_status_unavailable");
  assert.equal(unavailable.lastRunAt, null, "an unreadable store is not evidence of any run");
  assert.equal(unavailable.fresh, null);
  assert.equal(unavailable.executorEnabled, false);
});

test("scheduler is reported separately from the executor gate", () => {
  const on = buildSchedulerStatus({ env: { NEXUS_RUNTIME_ENABLED: "true" }, nowMs: NOW, observed: { configured: true, enabled: false } });
  assert.equal(on.state, "disabled");
  assert.equal(on.executorEnabled, true, "executor state is independent of scheduler state");

  const absent = buildSchedulerStatus({ env: {} });
  assert.equal(absent.state, "not_configured");
  assert.equal(absent.enabled, false);
  assert.equal(absent.executorEnabled, false);
  assert.equal(absent.lastRunAt, null, "no observation means no run is claimed");
  assert.equal(absent.missedTicks, null);
});

test("executor status uses the same exact-true rule as activation readiness", () => {
  for (const value of ["1", "yes", "on", "TRUE", " true "]) {
    const status = buildSchedulerStatus({ env: { NEXUS_RUNTIME_ENABLED: value } });
    assert.equal(status.executorEnabled, value.trim().toLowerCase() === "true", JSON.stringify(value));
  }
  for (const value of ["false", "0", "no", "off", "enabled", ""]) {
    const status = buildSchedulerStatus({ env: { NEXUS_RUNTIME_ENABLED: value } });
    assert.equal(status.executorEnabled, false, JSON.stringify(value));
  }
});

test("system status carries both components and defaults them truthfully", () => {
  const status = buildSystemStatus({ env: {}, now: NOW });
  assert.equal(status.components.recovery.state, "not_mounted");
  assert.equal(status.components.recovery.implemented, true);
  assert.equal(status.components.scheduler.state, "not_configured");
  assert.equal(status.components.scheduler.executorEnabled, false);

  const observed = buildSystemStatus({
    env: { NEXUS_RUNTIME_ENABLED: "false" },
    now: NOW,
    recovery: { admissionSweep: { mounted: true, lastResult: "ok", lastRunAt: "2026-12-06T07:00:00.000Z" } },
    scheduler: serviceStatus()
  });
  assert.equal(observed.components.recovery.state, "observed");
  assert.equal(observed.components.scheduler.state, "healthy");
  assert.equal(observed.components.scheduler.executorEnabled, false);
});

test("system status cannot turn a stale scheduler into current health", () => {
  const status = buildSystemStatus({
    env: {},
    now: NOW,
    scheduler: serviceStatus({ lastSuccessAt: iso(NOW - 3 * 60 * 60_000), status: "healthy", healthy: true })
  });
  assert.equal(status.components.scheduler.state, "stale");
  assert.equal(status.components.scheduler.fresh, false);
  // Recovery is untouched by scheduler freshness.
  assert.equal(status.components.recovery.state, "not_mounted");
});

function boundedObservation({ enabled = true, state = "stale", intervalMs = 300_000, missedTicks = 0, lastRun = null } = {}) {
  return {
    ok: true,
    runtimeMounted: true,
    bounded: { ok: true, enabled, state, intervalMs, missedTicks, consecutiveFailures: 0, lastRun }
  };
}

test("an enabled policy with an old OK tick is stale, inactive and not operational", () => {
  const status = buildSchedulerStatus({
    nowMs: NOW,
    execution: { canExecute: false },
    observed: boundedObservation({
      state: "stale",
      lastRun: {
        startedAt: iso(NOW - 30 * 60_000),
        finishedAt: iso(NOW - 29 * 60_000),
        outcome: "ok"
      }
    })
  });
  assert.equal(status.enabledByPolicy, true, "the persisted policy is enabled");
  assert.equal(status.enabled, true, "the legacy field keeps the same policy meaning");
  assert.equal(status.runtimeMounted, true);
  assert.equal(status.activelyTicking, false, "old history is not an active tick");
  assert.equal(status.lastTickHealthy, false);
  assert.equal(status.stale, true);
  assert.equal(status.failed, false);
  assert.equal(status.operational, false);
  assert.equal(status.executorAvailable, false);
});

test("an interrupted tick is history, not an active scheduler", () => {
  const status = buildSchedulerStatus({
    nowMs: NOW,
    observed: boundedObservation({
      state: "failed",
      lastRun: {
        startedAt: iso(NOW - 31 * 60_000),
        finishedAt: iso(NOW - 30 * 60_000),
        outcome: "interrupted",
        code: "duration_exceeded_unsettled"
      }
    })
  });
  assert.equal(status.state, "failed");
  assert.equal(status.lastStatus, "failed");
  assert.equal(status.lastTickOutcome, "interrupted", "the closed outcome is preserved");
  assert.equal(status.activelyTicking, false);
  assert.equal(status.lastTickHealthy, false);
  assert.equal(status.stale, true);
  assert.equal(status.failed, true);
  assert.equal(status.operational, false);
  assert.equal(status.code, "duration_exceeded_unsettled");
});

test("a disabled executor is reported separately from scheduler health", () => {
  const status = buildSchedulerStatus({
    env: { NEXUS_RUNTIME_ENABLED: "false" },
    nowMs: NOW,
    execution: { canExecute: false },
    observed: boundedObservation({
      state: "healthy",
      lastRun: { startedAt: iso(NOW - 2_000), finishedAt: iso(NOW - 1_000), outcome: "ok" }
    })
  });
  assert.equal(status.state, "healthy");
  assert.equal(status.operational, true, "the scheduler can be healthy while execution is off");
  assert.equal(status.executorEnabled, false);
  assert.equal(status.executorAvailable, false);
});

test("a restart that re-reads an enabled stale policy remains inactive", () => {
  const persisted = boundedObservation({
    state: "stale",
    lastRun: {
      startedAt: iso(NOW - 40 * 60_000),
      finishedAt: iso(NOW - 39 * 60_000),
      outcome: "ok"
    }
  });
  const first = buildSchedulerStatus({ nowMs: NOW, observed: persisted });
  const restarted = buildSchedulerStatus({ nowMs: NOW, observed: JSON.parse(JSON.stringify(persisted)) });
  for (const key of ["enabledByPolicy", "runtimeMounted", "activelyTicking", "lastTickHealthy", "stale", "failed", "operational"]) {
    assert.equal(restarted[key], first[key], key);
  }
  assert.equal(restarted.enabledByPolicy, true);
  assert.equal(restarted.activelyTicking, false);
  assert.equal(restarted.operational, false);
});

test("a recovered scheduler reports the completed tick as healthy and not actively ticking", () => {
  const status = buildSchedulerStatus({
    nowMs: NOW,
    observed: boundedObservation({
      state: "healthy",
      lastRun: { startedAt: iso(NOW - 2_000), finishedAt: iso(NOW - 1_000), outcome: "ok" }
    })
  });
  assert.equal(status.state, "healthy");
  assert.equal(status.operational, true);
  assert.equal(status.activelyTicking, false);
  assert.equal(status.lastTickHealthy, true);
  assert.equal(status.lastTickOutcome, "ok");
  assert.equal(status.stale, false);
  assert.equal(status.failed, false);
});
