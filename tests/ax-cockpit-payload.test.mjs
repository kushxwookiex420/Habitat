import test from "node:test";
import assert from "node:assert/strict";
import { buildCockpitPayload, summarizeTaskCounts, missingCockpitInputs, COCKPIT_VERSION } from "../ax-cockpit.mjs";
import { evaluateAutonomyStatus } from "../ax-autonomy-status.mjs";

/**
 * The cockpit is a composition, not a source of truth. These tests pin that down: every field must be
 * the collector's own value, missing inputs must stay null rather than becoming "healthy", and no
 * credential can appear in the payload.
 */

function statusFixture() {
  return {
    ok: true,
    generatedAt: "2026-12-06T18:00:00.000Z",
    commit: "2009cff9317e9f00e50f2c5fb043ffb9035fd00d",
    components: {
      backend: { state: "healthy", detail: "answered in 12ms" },
      brain: { state: "ready" },
      environment: { name: "staging", databaseGuardActive: true },
      tasks: { total: 5, queued: 1, claimed: 0, running: 1, completed: 2, failed: 1, blocked: 0, other: 0 },
      workers: { state: "idle", counts: { registered: 11 }, items: [], execution: { canExecute: false } },
      recovery: { state: "observed", lastRun: { runId: "tick_1" } },
      scheduler: { state: "stale", enabled: false, lastRunAt: "2026-12-05T02:58:39.318Z" }
    }
  };
}

test("the payload copies every section from its owning input", () => {
  const status = statusFixture();
  const controls = { ok: true, state: "paused", limits: { maxTasksPerTick: 1 }, pausedAt: "2026-12-06T17:00:00.000Z", pauseReason: "owner review", version: 3 };
  const scheduler = { ok: true, enabled: false, state: "stale", intervalMs: 300000 };
  const queue = { eligible: 1, blocked: 0, stale: false };
  const approvals = { pending: [{ id: "rule-1" }], count: 1 };
  const events = [{ event: "control.pause" }];
  const exceptions = [{ kind: "scheduler_stale" }];

  const payload = buildCockpitPayload({ status, controls, scheduler, queue, approvals, events, exceptions, now: "2026-12-06T18:01:00.000Z" });

  assert.equal(payload.ok, true);
  assert.equal(payload.version, COCKPIT_VERSION);
  assert.equal(payload.generatedAt, "2026-12-06T18:01:00.000Z");
  assert.equal(payload.commit, "2009cff9" + status.commit.slice(8));
  assert.equal(payload.core.backend, "healthy");
  assert.equal(payload.core.brain, "ready");
  assert.deepEqual(payload.core.nexus, { canExecute: false });
  assert.deepEqual(payload.core.environment, status.components.environment);
  assert.equal(payload.scheduler, scheduler);
  assert.equal(payload.workers, status.components.workers);
  assert.equal(payload.queue, queue);
  assert.deepEqual(payload.tasks, { running: 1, completed: 2, failed: 1, queued: 1, total: 5 });
  // Recovery is the one section that is normalized rather than copied by reference: `ok` and a
  // success timestamp are success claims, so they may appear only for an observed run.
  assert.deepEqual(payload.recovery, {
    ...status.components.recovery,
    ok: true,
    lastSuccessfulRunAt: null
  });
  assert.equal(status.components.recovery.ok, undefined, "the caller's object is not mutated");
  assert.equal(payload.approvals, approvals);
  assert.deepEqual(payload.events, events);
  assert.deepEqual(payload.exceptions, exceptions);
  assert.equal(payload.controls.state, "paused");
  assert.deepEqual(payload.controls.limits, { maxTasksPerTick: 1 });
  assert.equal(payload.controls.pauseReason, "owner review");
  assert.equal(payload.controls.schedulerEnabled, false);
});

test("operational readiness is passed through without re-derivation", () => {
  const operational = { ok: false, state: "unknown", reason: "control_unavailable", controlState: null, observedAt: null };
  const payload = buildCockpitPayload({ status: { ok: true, generatedAt: "2026-12-09T00:00:00.000Z", components: {} }, operational });
  assert.deepEqual(payload.operational, operational);
});

test("an unreported section stays null instead of becoming healthy", () => {
  const payload = buildCockpitPayload({ status: { ok: true, commit: "abc", components: {} } });

  assert.equal(payload.ok, true);
  assert.equal(payload.core.backend, null);
  assert.equal(payload.core.brain, null);
  assert.equal(payload.core.nexus, null);
  assert.equal(payload.scheduler, null);
  assert.equal(payload.workers, null);
  assert.equal(payload.queue, null);
  assert.equal(payload.tasks, null);
  assert.equal(payload.recovery, null);
  assert.equal(payload.approvals, null);
  assert.equal(payload.controls.state, null);
  assert.equal(payload.controls.limits, null);
  assert.equal(payload.controls.schedulerEnabled, null);
  assert.equal(payload.controls.version, null);
});

test("no status means the cockpit is not ok and reports no fabricated core", () => {
  const payload = buildCockpitPayload({});
  assert.equal(payload.ok, false);
  assert.equal(payload.core, null);
  assert.equal(payload.commit, null);
  assert.deepEqual(missingCockpitInputs(payload), ["status", "scheduler", "controls", "queue"]);
});

test("task counts preserve the difference between zero and not reported", () => {
  assert.deepEqual(
    summarizeTaskCounts({ tasks: { total: 0, completed: 0, failed: 0, running: 0, queued: 0 } }),
    { total: 0, queued: 0, claimed: null, running: 0, completed: 0, failed: 0, blocked: null, other: null }
  );
  assert.equal(summarizeTaskCounts({}), null);
  assert.equal(summarizeTaskCounts(null), null);
});

test("lists are bounded copies, never the caller's array", () => {
  const events = Array.from({ length: 40 }, (_, index) => ({ event: "e" + index }));
  const payload = buildCockpitPayload({ status: statusFixture(), events });
  assert.equal(payload.events.length, 25);
  payload.events.push({ event: "mutated" });
  assert.equal(events.length, 40);
});

test("schedulerEnabled is only a boolean when the scheduler reported one", () => {
  const payload = buildCockpitPayload({ status: statusFixture(), scheduler: { ok: true, enabled: "yes" } });
  assert.equal(payload.controls.schedulerEnabled, null);
});

test("workload readiness is a bounded copy and never relabelled as executable", () => {
  const workloads = Array.from({ length: 30 }, (_, index) => ({ kind: "w" + index, executionReady: null, economics: { estimate: true } }));
  const payload = buildCockpitPayload({ status: statusFixture(), workloads });
  assert.equal(payload.workloads.length, 20);
  assert.equal(payload.workloads[0].executionReady, null, "an undeclared readiness stays unknown");
  payload.workloads.push({ kind: "mutated" });
  assert.equal(workloads.length, 30);
});

test("the cockpit copies the authoritative autonomy model without re-deriving it", () => {
  const autonomy = evaluateAutonomyStatus({
    observations: {
      api: { configured: true, mounted: true, running: true, healthy: true, evidence: { status: 200 } },
      scheduler: { configured: true, mounted: true, healthy: true, evidence: { lastRunAt: "2026-12-06T18:00:00.000Z" } }
    },
    now: "2026-12-06T18:01:00.000Z"
  });
  const payload = buildCockpitPayload({ status: statusFixture(), autonomy });
  assert.equal(payload.autonomy.overall, autonomy.overall);
  assert.equal(payload.autonomy.operational, false);
  assert.equal(payload.autonomy.subsystems.find(item => item.id === "scheduler").state, "HEALTHY");
  assert.equal(payload.autonomy.subsystems.find(item => item.id === "artifact_store").state, "UNKNOWN");
  assert.equal(JSON.stringify(payload).includes("should-not-be-copied"), false);
});

test("the payload can never carry a credential", () => {
  const status = statusFixture();
  status.components.authentication = { axBridgeTokenConfigured: true, token: "should-not-be-copied" };
  const payload = buildCockpitPayload({ status, controls: { ok: true, state: "running", limits: {} } });
  const text = JSON.stringify(payload);
  assert.equal(text.includes("Bearer"), false);
  assert.equal(text.includes("should-not-be-copied"), false);
});

test("the delivery reconciliation condition is copied and stays null when unobserved", () => {
  const status = statusFixture();
  status.components.missions = {
    enabled: true,
    counts: { total: 2, byStatus: { failed: 0 } },
    deliveryRecovery: {
      state: "stranded",
      at: "2026-12-06T18:00:30.000Z",
      scanned: 1,
      advanced: 0,
      failedMissions: 0,
      deferred: 0,
      findings: [{ deliveryId: "tsk_1", missionId: "msn_1", code: "delivery_proof_unverified" }]
    }
  };
  const payload = buildCockpitPayload({ status });
  assert.equal(payload.delivery.state, "stranded");
  assert.equal(payload.delivery.scanned, 1);
  assert.equal(payload.delivery.findings[0].code, "delivery_proof_unverified");

  const absent = buildCockpitPayload({ status: statusFixture() });
  assert.equal(absent.delivery, null, "an unobserved reconciliation is not presented as clear");
});
