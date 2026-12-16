import test from "node:test";
import assert from "node:assert/strict";
import { runningControls } from "./helpers/running-controls.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const env = {
  HABITAT_MISSIONS_ENABLED: "true",
  HABITAT_WORKFORCE_ENABLED: "true",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  HABITAT_D1_DATABASE_ID: "test-database",
  HABITAT_D1_API_TOKEN: "test-token"
};

function serviceHarness() {
  const calls = [];
  const service = {
    engine: {
      async intake(spec) { return { ok: true, mission: { id: "mission-1", spec } }; },
      async recover() { calls.push("legacy-recover"); return { ok: true }; },
      async advance({ limit }) { calls.push(["advance", limit]); return { ok: true, recovered: 0, results: [] }; },
      async status() { return { total: 0, byStatus: {} }; },
      async list() { return []; },
      async get() { return null; },
      async approve() { return { ok: true }; }
    },
    // Operations-coordinator wiring stub: the runtime must still see a store with schema
    // verification capability. This is not a schema proof; real schema tests use SQLite.
    store: { verifySchema: async () => ({ ok: true, missing: [], expected: 3, transitionReady: true, transitionTriggersReady: true, enforcementReady: true, transitionMissing: [] }) },
    workforce: {},
    async operationsStatus() { calls.push("status"); return { ok: true, workOrders: { total: 2 } }; },
    async intakeOperations(spec, options) { calls.push(["intake", spec, options]); return { ok: true, missionId: "mission-1" }; },
    async applyWorkOrderVerification(input) { calls.push(["verify", input]); return { ok: true, missionStatus: "completed" }; },
    async scanWorkOrders() { calls.push("scan"); return { ok: true, findings: [], decisions: [{ workOrderId: "wo-safe", action: "reassign" }, { workOrderId: "wo-ambiguous", action: "escalate" }] }; },
    async recoverWorkOrder(input) {
      calls.push(["recover", input]);
      return input.workOrderId === "wo-ambiguous"
        ? { ok: true, action: "escalate", durable: true, decision: { reason: "evidence may already exist" } }
        : { ok: true, action: "reassign" };
    }
  };
  return { service, calls };
}

test("mission runtime exposes the attached operations coordinator without creating a second engine", async () => {
  const { service, calls } = serviceHarness();
  const runtime = createMissionRuntime({
    controls: runningControls(), env, service, log: quiet });
  const initialized = await runtime.initialize();
  assert.equal(initialized.initialized, true);

  assert.deepEqual(await runtime.operationsStatus(), { ok: true, workOrders: { total: 2 } });
  assert.deepEqual(await runtime.intakeOperations({ objective: "test" }, { by: "owner" }), { ok: true, missionId: "mission-1" });
  assert.deepEqual(await runtime.applyWorkOrderVerification({ orderId: "wo-1" }), { ok: true, missionStatus: "completed" });
  assert.deepEqual(await runtime.scanWorkOrders(), { ok: true, findings: [], decisions: [{ workOrderId: "wo-safe", action: "reassign" }, { workOrderId: "wo-ambiguous", action: "escalate" }] });
  assert.deepEqual(await runtime.recoverWorkOrder({ workOrderId: "wo-1" }), { ok: true, action: "reassign" });
  const tick = await runtime.tick();
  assert.equal(tick.ok, true);
  assert.equal(tick.status, "HEALTHY", "both configured lanes completed; the graph is not attached");
  assert.equal(tick.workOrders.recoveries.length, 2);
  assert.ok(calls.includes("legacy-recover") === false, "scheduler tick does not call the legacy recovery entry point");
  assert.ok(calls.some(call => Array.isArray(call) && call[0] === "advance" && call[1] === 2), "scheduler tick uses the authoritative bounded advance contract");
  assert.deepEqual(tick.workOrders.recoveries[0], { ok: true, action: "reassign" });
  assert.deepEqual(tick.escalations, [{
    kind: "work_order",
    workOrderId: "wo-ambiguous",
    missionId: null,
    reason: "evidence may already exist",
    durable: true,
    replay: false
  }]);

  // initialize() returns the runtime status, then the explicit operationsStatus() call
  // asks the attached coordinator for its own status.
  assert.deepEqual(calls.slice(0, 2), ["status", "status"]);
  assert.deepEqual(calls[2], ["intake", { objective: "test" }, { by: "owner" }]);
  assert.deepEqual(calls[3], ["verify", { orderId: "wo-1" }]);
  assert.equal(calls[4], "scan");
  assert.deepEqual(calls[5], ["recover", { workOrderId: "wo-1" }]);
  assert.deepEqual(calls[6], ["advance", 2]);
  assert.equal(calls[7], "scan");
  assert.deepEqual(calls[8], ["recover", { workOrderId: "wo-safe" }]);
  assert.deepEqual(calls[9], ["recover", { workOrderId: "wo-ambiguous" }]);
});

test("mission runtime refuses operations while disabled", async () => {
  const runtime = createMissionRuntime({
    controls: runningControls(), env: { ...env, HABITAT_MISSIONS_ENABLED: "false" }, service: serviceHarness().service, log: quiet });
  const result = await runtime.operationsStatus();
  assert.equal(result.ok, false);
  assert.equal(result.code, "missions_disabled");
});
