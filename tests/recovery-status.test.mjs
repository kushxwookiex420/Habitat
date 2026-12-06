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

test("scheduler is reported separately from the executor gate", () => {
  const off = buildSchedulerStatus({ env: { NEXUS_RUNTIME_ENABLED: "false" }, observed: { configured: true, enabled: true, lastStatus: "ok", lastRunAt: "2026-12-06T07:05:00.000Z" } });
  assert.equal(off.state, "running");
  assert.equal(off.enabled, true);
  assert.equal(off.executorEnabled, false, "a ticking scheduler does not enable execution");
  assert.equal(off.lastRunAt, "2026-12-06T07:05:00.000Z");

  const on = buildSchedulerStatus({ env: { NEXUS_RUNTIME_ENABLED: "true" }, observed: { configured: true, enabled: false } });
  assert.equal(on.state, "disabled");
  assert.equal(on.executorEnabled, true, "executor state is independent of scheduler state");

  const absent = buildSchedulerStatus({ env: {} });
  assert.equal(absent.state, "not_configured");
  assert.equal(absent.enabled, false);
  assert.equal(absent.executorEnabled, false);
  assert.equal(absent.lastRunAt, null, "no observation means no run is claimed");
  assert.equal(absent.missedTicks, null);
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
    scheduler: { configured: true, enabled: true, lastStatus: "ok", lastRunAt: "2026-12-06T07:05:00.000Z", missedTicks: 0, staleQueue: 0 }
  });
  assert.equal(observed.components.recovery.state, "observed");
  assert.equal(observed.components.scheduler.state, "running");
  assert.equal(observed.components.scheduler.executorEnabled, false);
});
