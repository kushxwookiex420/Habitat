import test from "node:test";
import assert from "node:assert/strict";
import { recoveryCapabilitiesFromRun, recoveryFromTickRun } from "../device-command-bridge.mjs";
import { buildRecoveryStatus } from "../recovery-status.mjs";

/**
 * The owner cockpit reads `recovery.state` and `recovery.lastSuccessfulRunAt`. Before this the bridge
 * published `{ok, latestRun}`, so the phone showed "unknown" and "never" while recovery was healthy.
 */

test("a successful tick is reported as observed with its finish time", () => {
  const view = recoveryFromTickRun({ outcome: "ok", startedAt: "2026-12-09T01:07:56.766Z", finishedAt: "2026-12-09T01:08:09.528Z" });
  assert.equal(view.ok, true);
  assert.equal(view.state, "observed");
  assert.equal(view.lastSuccessfulRunAt, "2026-12-09T01:08:09.528Z");
  assert.equal(view.lastRunAt, "2026-12-09T01:07:56.766Z");
  assert.equal(view.outcome, "ok");
});

test("a failed or interrupted tick is degraded and claims no success", () => {
  for (const outcome of ["failed", "interrupted", "incomplete"]) {
    const view = recoveryFromTickRun({ outcome, startedAt: "2026-12-09T00:00:00.000Z", finishedAt: "2026-12-09T00:01:00.000Z" });
    assert.equal(view.ok, false, outcome, "a closed failure is not a successful recovery");
    assert.equal(view.state, "degraded", outcome);
    assert.equal(view.lastSuccessfulRunAt, null, outcome);
  }
});

test("a running tick is running, and no tick at all is unavailable", () => {
  const running = recoveryFromTickRun({ outcome: "running", startedAt: "2026-12-09T00:00:00.000Z" });
  assert.equal(running.ok, false, "an in-flight tick has no success yet");
  assert.equal(running.state, "running");
  const none = recoveryFromTickRun(null);
  assert.equal(none.ok, false);
  assert.equal(none.state, "unavailable");
  assert.equal(none.lastSuccessfulRunAt, null);
  assert.equal(none.latestRun, null);
});

test("an ok row without a durable finish is degraded, not observed", () => {
  const view = recoveryFromTickRun({ outcome: "ok", startedAt: "2026-12-09T00:00:00.000Z" });
  assert.equal(view.ok, false);
  assert.equal(view.state, "degraded");
  assert.equal(view.code, "tick_run_incomplete");
  assert.equal(view.lastSuccessfulRunAt, null, "start evidence alone is not success");
});

test("the one-shot tick's recorded evidence proves which recovery capabilities were mounted", () => {
  const anchor = Date.now();
  const run = {
    runId: "tick_mounted",
    owner: "nexus-tick",
    outcome: "ok",
    startedAt: new Date(anchor - 5_000).toISOString(),
    finishedAt: new Date(anchor).toISOString(),
    checkpointStore: "d1",
    capabilities: {
      handoffReconciliation: { state: "mounted", lastResult: "ok" },
      admissionSweep: { state: "mounted", lastResult: "ok" },
      checkpointPersistence: { state: "mounted", store: "d1", writes: "ok" }
    }
  };
  const capabilities = recoveryCapabilitiesFromRun(run);
  const status = buildRecoveryStatus({ ok: true, run, ...capabilities });
  assert.equal(status.mountedCount, 3, "all three one-shot capabilities are mounted");
  assert.equal(status.capabilities.checkpointPersistence.available, true);
  assert.equal(status.state, "observed");

  const noStore = recoveryCapabilitiesFromRun({
    ...run,
    capabilities: { ...run.capabilities, checkpointPersistence: { state: "unavailable", code: "checkpoint_store_unavailable" } }
  });
  assert.equal(noStore.checkpointPersistence.available, false);
  assert.equal(noStore.checkpointPersistence.code, "checkpoint_store_unavailable");

  // A bounded-scheduler row does not mount the one-shot recovery components.
  assert.deepEqual(recoveryCapabilitiesFromRun({ ...run, owner: "scheduler:test" }), {});
});

test("a malformed row does not claim success", () => {
  assert.equal(recoveryFromTickRun("junk").ok, false);
  assert.equal(recoveryFromTickRun("junk").state, "unavailable");
  assert.equal(recoveryFromTickRun({}).ok, false);
  assert.equal(recoveryFromTickRun({}).state, "degraded");
  assert.equal(recoveryFromTickRun({}).lastSuccessfulRunAt, null);
});
