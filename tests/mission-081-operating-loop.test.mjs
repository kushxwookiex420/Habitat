import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRecoveryStatus,
  buildSchedulerStatus,
  recoveryCapabilitiesFromRun
} from "../recovery-status.mjs";
import { createSchedulerCompat } from "../ax-scheduler-compat.mjs";
import { buildCockpitPayload, normalizeCockpitRecovery } from "../ax-cockpit.mjs";

/**
 * Mission 081: the status surfaces must report the durable tick and recovery evidence they have.
 * These tests exercise the public projectors, not a private helper's happy path.
 */

const NOW = Date.parse("2026-12-12T08:00:00.000Z");
const iso = (offset) => new Date(NOW + offset).toISOString();

function oneShotRun(overrides = {}) {
  return {
    runId: "tick_081",
    lane: "nexus_tick",
    owner: "nexus-tick",
    outcome: "ok",
    startedAt: iso(-5_000),
    finishedAt: iso(0),
    checkpointStore: "d1",
    // Per-capability lifecycle facts, as the one-shot tick records them.
    capabilities: {
      handoffReconciliation: { state: "mounted", lastResult: "ok", at: iso(-4_000) },
      admissionSweep: { state: "mounted", lastResult: "ok", at: iso(-3_000) },
      checkpointPersistence: { state: "mounted", store: "d1", writes: "ok", at: iso(-1_000) }
    },
    ...overrides
  };
}

function boundedObservation(run, overrides = {}) {
  return {
    ok: true,
    runtimeMounted: true,
    bounded: {
      ok: true,
      enabled: true,
      state: "healthy",
      intervalMs: 60_000,
      missedTicks: 0,
      consecutiveFailures: 0,
      maxTickDurationMs: 60_000,
      lastRun: run,
      ...overrides
    }
  };
}

test("recovery counts the capabilities the one-shot tick actually mounted", () => {
  const run = oneShotRun();
  const status = buildRecoveryStatus({ ok: true, run }, { nowMs: NOW });
  assert.equal(status.state, "observed");
  assert.equal(status.mountedCount, 3, "the durable one-shot row is the mount evidence");
  assert.equal(status.capabilities.checkpointPersistence.available, true);
  assert.equal(status.lastSuccessfulRunAt, run.finishedAt);
});

test("a one-shot tick without a checkpoint store reports checkpoint unavailable", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: oneShotRun({
      checkpointStore: null,
      capabilities: {
        handoffReconciliation: { state: "mounted", lastResult: "ok", at: iso(-4_000) },
        admissionSweep: { state: "mounted", lastResult: "ok", at: iso(-3_000) },
        checkpointPersistence: { state: "unavailable", code: "checkpoint_store_unavailable", at: iso(-1_000) }
      }
    })
  }, { nowMs: NOW });
  assert.equal(status.mountedCount, 2, "an unavailable dependency is not a mount");
  assert.equal(status.capabilities.checkpointPersistence.state, "unavailable");
  assert.equal(status.capabilities.checkpointPersistence.code, "checkpoint_store_unavailable");
  assert.equal(status.state, "degraded", "a missing dependency is not observed health");
});

test("a bounded-scheduler row does not claim the one-shot recovery capabilities", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: oneShotRun({ owner: "scheduler:test" })
  }, { nowMs: NOW });
  assert.equal(status.mountedCount, 0);
  assert.deepEqual(recoveryCapabilitiesFromRun(oneShotRun({ owner: "scheduler:test" })), {});
});

test("success needs both durable edges", () => {
  const run = oneShotRun({ finishedAt: null });
  const status = buildRecoveryStatus({ ok: true, run }, { nowMs: NOW });
  assert.equal(status.lastRun.outcome, "incomplete");
  assert.equal(status.state, "degraded");
  assert.equal(status.lastSuccessfulRunAt, null);
});

test("failed, interrupted and incomplete recovery rows stay failures", () => {
  for (const outcome of ["failed", "interrupted", "incomplete"]) {
    const status = buildRecoveryStatus({
      ok: true,
      run: oneShotRun({ outcome })
    }, { nowMs: NOW });
    assert.equal(status.state, "degraded", outcome);
    assert.equal(status.lastResult, "failed", outcome);
    assert.equal(status.lastSuccessfulRunAt, null, outcome);
  }
});

test("a fresh recovery run is running, and an abandoned one is stale", () => {
  const fresh = buildRecoveryStatus({
    ok: true,
    run: oneShotRun({ outcome: "running", finishedAt: null })
  }, { nowMs: NOW });
  assert.equal(fresh.state, "running");
  assert.equal(fresh.lastResult, null);

  const stale = buildRecoveryStatus({
    ok: true,
    run: oneShotRun({ outcome: "running", startedAt: iso(-60 * 60_000), finishedAt: null })
  }, { nowMs: NOW });
  assert.equal(stale.state, "stale");
});

test("a fresh in-flight scheduler tick is running, never operational", () => {
  const status = buildSchedulerStatus({
    nowMs: NOW,
    observed: boundedObservation({ outcome: "running", startedAt: iso(-5_000), finishedAt: null })
  });
  assert.equal(status.state, "running");
  assert.equal(status.activelyTicking, true);
  assert.equal(status.lastTickHealthy, false);
  assert.equal(status.operational, false);
});

test("an incomplete or overrun tick is failed", () => {
  const incomplete = buildSchedulerStatus({
    nowMs: NOW,
    observed: boundedObservation({ outcome: "incomplete" })
  });
  assert.equal(incomplete.state, "failed");
  assert.equal(incomplete.failed, true);
  assert.equal(incomplete.operational, false);

  const overrun = buildSchedulerStatus({
    nowMs: NOW,
    observed: boundedObservation({ outcome: "ok", startedAt: iso(-90_000), finishedAt: iso(-1_000) })
  });
  assert.equal(overrun.state, "failed");
  assert.equal(overrun.overrunBlocked, true);
  assert.equal(overrun.acknowledgementRequired, true);
  assert.equal(overrun.lastTickHealthy, false);
  assert.equal(overrun.code, "duration_exceeded_acknowledgement_required");
});

test("the compatibility status projects running, incomplete and overrun truthfully", async () => {
  async function statusFor(lastRun) {
    const bounded = {
      async tick() { return { ok: false, ran: false, code: "disabled" }; },
      async status() {
        return {
          ok: true,
          enabled: true,
          state: "healthy",
          intervalMs: 60_000,
          limits: { maxTickDurationMs: 60_000 },
          lastRun
        };
      }
    };
    return createSchedulerCompat({ bounded }).status();
  }

  const running = await statusFor({ outcome: "running", startedAt: iso(-5_000), finishedAt: null });
  assert.equal(running.state, "running");
  assert.equal(running.bounded.state, "running");

  const incomplete = await statusFor({ outcome: "incomplete", startedAt: iso(-5_000), finishedAt: iso(-1_000) });
  assert.equal(incomplete.state, "failed");

  const overrun = await statusFor({ outcome: "ok", startedAt: iso(-90_000), finishedAt: iso(-1_000) });
  assert.equal(overrun.state, "failed");
  assert.equal(overrun.overrunBlocked, true);
  assert.equal(overrun.acknowledgementRequired, true);
});

test("a manual observation never enables recurring scheduling", async () => {
  let configured = 0;
  const bounded = {
    async tick() { return { ok: false, ran: false, code: "disabled" }; },
    async status() { return { ok: true, enabled: false, state: "disabled", intervalMs: 60_000, lastRun: null }; },
    async configure() { configured += 1; return { ok: true }; }
  };
  const compat = createSchedulerCompat({ bounded });
  const result = await compat.tick({ trigger: "status-observe" });
  assert.equal(result.ok, false);
  assert.equal(result.ran, false);
  assert.equal(configured, 0, "a tick is not an owner enable decision");
  assert.equal((await compat.status()).enabled, false);
});

test("the cockpit cannot publish a failed recovery as successful", () => {
  const failed = normalizeCockpitRecovery({
    state: "degraded",
    ok: true,
    lastSuccessfulRunAt: iso(-60_000)
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.lastSuccessfulRunAt, null);

  const payload = buildCockpitPayload({
    status: { components: { recovery: { state: "interrupted", ok: true, lastSuccessfulRunAt: iso(-60_000) } } }
  });
  assert.equal(payload.recovery.ok, false);
  assert.equal(payload.recovery.lastSuccessfulRunAt, null);

  const observed = normalizeCockpitRecovery({ state: "observed", lastSuccessfulRunAt: iso(-5_000) });
  assert.equal(observed.ok, true);
  assert.equal(observed.lastSuccessfulRunAt, iso(-5_000));
});
