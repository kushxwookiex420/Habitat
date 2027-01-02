import test from "node:test";
import assert from "node:assert/strict";
import { buildRecoveryStatus } from "../recovery-status.mjs";

/**
 * Every lifecycle state the tick can record has one honest projection.
 *
 * The rule under test: `mounted` means a successful mount. A failed invocation or an unavailable
 * dependency was attempted, and is never counted as mounted. Zero work is an invocation, not a
 * completed recovery result. No evidence is not_mounted, with a code that says why.
 */

const NOW = Date.parse("2026-12-06T12:00:00.000Z");

function runWith(capabilities, extra = {}) {
  return {
    runId: "tick_states",
    owner: "nexus-tick",
    outcome: "ok",
    startedAt: "2026-12-06T11:59:00.000Z",
    finishedAt: "2026-12-06T11:59:30.000Z",
    capabilityEvidence: "ok",
    capabilities,
    ...extra
  };
}

test("a failed capability is attempted and not mounted", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: runWith({
      handoffReconciliation: { state: "failed", lastResult: "failed", code: "handoff_reconcile_failed", work: 2 },
      admissionSweep: { state: "mounted", lastResult: "ok", work: 1 },
      checkpointPersistence: { state: "mounted", store: "d1", writes: "ok", work: 3 }
    })
  }, { nowMs: NOW });

  const handoff = status.capabilities.handoffReconciliation;
  assert.equal(handoff.state, "failed");
  assert.equal(handoff.attempted, true);
  assert.equal(handoff.mounted, false, "a failure is not a mount");
  assert.equal(handoff.available, false);
  assert.equal(handoff.lastResult, "failed");
  assert.equal(status.mountedCount, 2, "failed never raises mountedCount");
  assert.equal(status.attemptedCount, 3);
  assert.equal(status.lastFailure.code, "handoff_reconcile_failed");
  assert.deepEqual(status.lastFailure.capabilities, ["handoffReconciliation"]);
  assert.equal(status.state, "degraded");
});

test("an unavailable dependency is attempted and not mounted", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: runWith({
      handoffReconciliation: { state: "mounted", lastResult: "ok", work: 1 },
      admissionSweep: { state: "unavailable", code: "admission_ledger_unavailable" },
      checkpointPersistence: { state: "mounted", store: null, code: "checkpoint_store_unavailable" }
    })
  }, { nowMs: NOW });

  assert.equal(status.capabilities.admissionSweep.state, "unavailable");
  assert.equal(status.capabilities.admissionSweep.mounted, false);
  assert.equal(status.capabilities.admissionSweep.available, false);
  assert.equal(status.capabilities.checkpointPersistence.state, "unavailable", "a mount without a store is not available");
  assert.equal(status.capabilities.checkpointPersistence.mounted, false);
  assert.equal(status.mountedCount, 1);
  assert.equal(status.state, "degraded");
});

test("not attempted, no work, unverified and observed each stay distinct", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: runWith({
      handoffReconciliation: { state: "not_attempted" },
      admissionSweep: { state: "mounted", lastResult: "ok", work: 0 },
      checkpointPersistence: { state: "mounted", store: "d1" }
    })
  }, { nowMs: NOW });

  assert.equal(status.capabilities.handoffReconciliation.state, "not_attempted");
  assert.equal(status.capabilities.handoffReconciliation.attempted, false);
  assert.equal(status.capabilities.admissionSweep.state, "invoked_no_work");
  assert.equal(status.capabilities.admissionSweep.mounted, true, "the mount happened");
  assert.equal(status.capabilities.admissionSweep.work, 0);
  assert.equal(status.capabilities.checkpointPersistence.state, "mounted_unverified");
  assert.equal(status.mountedCount, 2);
  assert.equal(status.observedCount, 0, "zero work is not an observed recovery result");
  assert.equal(status.invokedNoWorkCount, 1);
  assert.equal(status.workPerformed.admissionSweep, 0);
});

test("work that happened is observed, and the count follows it", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: runWith({
      handoffReconciliation: { state: "mounted", lastResult: "ok", work: 0 },
      admissionSweep: { state: "mounted", lastResult: "ok", work: 4 },
      checkpointPersistence: { state: "mounted", store: "d1", writes: "ok", work: 1 }
    })
  }, { nowMs: NOW });

  assert.equal(status.capabilities.admissionSweep.state, "observed");
  assert.equal(status.capabilities.checkpointPersistence.state, "observed");
  assert.equal(status.capabilities.handoffReconciliation.state, "invoked_no_work");
  assert.equal(status.observedCount, 2);
  assert.equal(status.mountedCount, 3);
  assert.equal(status.workPerformed.admissionSweep, 4);
  assert.equal(status.state, "observed");
});

test("missing, unavailable and malformed evidence never become a mount", () => {
  for (const [state, code] of [
    ["missing", "capability_evidence_missing"],
    ["unavailable", "capability_evidence_unavailable"],
    ["malformed", "capability_evidence_malformed"]
  ]) {
    const status = buildRecoveryStatus({
      ok: true,
      run: runWith(null, { capabilityEvidence: state })
    }, { nowMs: NOW });
    assert.equal(status.mountedCount, 0, state);
    assert.equal(status.state, "degraded", state);
    assert.equal(status.lastSuccessfulRunAt, null, state);
    assert.equal(status.capabilities.handoffReconciliation.state, "not_mounted", state);
    assert.equal(status.capabilities.handoffReconciliation.code, code, state);
    assert.equal(status.lastFailure.code, code, state);
  }
});

test("an interrupted run keeps its recorded mounts but is not health", () => {
  const status = buildRecoveryStatus({
    ok: true,
    run: runWith({
      handoffReconciliation: { state: "mounted", lastResult: "ok", work: 1 },
      admissionSweep: { state: "not_attempted" },
      checkpointPersistence: { state: "not_attempted" }
    }, { outcome: "interrupted", code: "tick_interrupted" })
  }, { nowMs: NOW });

  assert.equal(status.state, "degraded");
  assert.equal(status.mountedCount, 1);
  assert.equal(status.capabilities.admissionSweep.state, "not_attempted");
  assert.equal(status.lastSuccessfulRunAt, null);
});
