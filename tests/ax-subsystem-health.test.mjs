import test from "node:test";
import assert from "node:assert/strict";

import {
  HEALTH_STATES,
  SUBSYSTEMS,
  evaluateSubsystemHealth,
  worstState
} from "../ax-subsystem-health.mjs";

const NOW = Date.parse("2026-12-06T20:00:00.000Z");

function pick(result, id) {
  const found = result.subsystems.find(item => item.id === id);
  assert.ok(found, "missing subsystem " + id);
  return found;
}

/** A baseline where every subsystem has been observed and is healthy. Individual tests break one. */
function healthySignals(overrides = {}) {
  return {
    api: { checked: true, reachable: true, httpStatus: 200, latencyMs: 120 },
    database: { configured: true, ready: true },
    schema: { checked: true, required: 72, missing: [] },
    gateway: { enabled: true, repository: true },
    nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 1, lastHeartbeatAt: "2026-12-06T19:59:30.000Z" },
    queue: { total: 3, queued: 1, stalled: 0, oldestQueuedAt: "2026-12-06T19:59:00.000Z" },
    heartbeat: { configured: true, lastBeatAt: "2026-12-06T19:59:45.000Z", ageMs: 15000 },
    leases: { checked: true, expired: 0, uncertain: 0, executionQueryAvailable: true, inventoryComplete: true, executionInventoryComplete: true },
    missions: { enabled: true, active: 0, failed: 0 },
    scheduler: { enabled: true, fresh: true, lastRunAt: "2026-12-06T19:59:00.000Z" },
    android: { paired: 1, recentlySeen: true, lastSeenAt: "2026-12-06T19:59:50.000Z" },
    integration: { mcpEventsEnabled: true, channels: [{ name: "mcp", state: "ready" }] },
    approvals: { pending: 0, oldestAt: null },
    controls: { state: "running" },
    ...overrides
  };
}

test("the state vocabulary and subsystem order are fixed", () => {
  assert.deepEqual([...HEALTH_STATES], ["HEALTHY", "DEGRADED", "UNAVAILABLE", "UNKNOWN", "REQUIRES_OWNER_ACTION"]);
  assert.deepEqual([...SUBSYSTEMS], [
    "api", "database", "schema", "gateway", "nexus_worker", "task_queue", "heartbeat",
    "leases", "missions", "scheduler", "android_bridge", "integration", "approvals"
  ]);
  assert.ok(Object.isFrozen(HEALTH_STATES));
  assert.ok(Object.isFrozen(SUBSYSTEMS));
});

test("no observation is UNKNOWN, never HEALTHY", () => {
  const result = evaluateSubsystemHealth({}, { now: NOW });
  assert.equal(result.subsystems.length, 13);
  for (const item of result.subsystems) {
    assert.equal(item.state, "UNKNOWN", item.id + " must not be reported healthy without an observation");
    assert.ok(typeof item.reason === "string" && item.reason.length > 0);
  }
  assert.equal(result.overall, "UNKNOWN");
  assert.equal(result.ownerActionRequired, false);
});

test("a fully observed baseline is HEALTHY", () => {
  const result = evaluateSubsystemHealth(healthySignals(), { now: NOW });
  assert.equal(result.overall, "HEALTHY");
  assert.equal(result.ownerActionRequired, false);
  for (const item of result.subsystems) {
    assert.equal(item.state, "HEALTHY", item.id + " should be healthy: " + item.reason);
  }
});

test("an unreachable API is UNAVAILABLE and dominates the overall state", () => {
  const result = evaluateSubsystemHealth(healthySignals({
    api: { checked: true, reachable: false, httpStatus: 502 }
  }), { now: NOW });
  assert.equal(pick(result, "api").state, "UNAVAILABLE");
  assert.equal(pick(result, "api").reason, "unreachable");
  assert.equal(result.overall, "UNAVAILABLE");
});

test("a slow API is DEGRADED, and the threshold is configurable", () => {
  const slow = { api: { checked: true, reachable: true, httpStatus: 200, latencyMs: 6000 } };
  assert.equal(pick(evaluateSubsystemHealth(healthySignals(slow), { now: NOW }), "api").state, "DEGRADED");
  const relaxed = evaluateSubsystemHealth(healthySignals(slow), { now: NOW, apiSlowMs: 10000 });
  assert.equal(pick(relaxed, "api").state, "HEALTHY");
});

test("an API that was not checked is UNKNOWN", () => {
  const result = evaluateSubsystemHealth(healthySignals({ api: { checked: false } }), { now: NOW });
  assert.equal(pick(result, "api").state, "UNKNOWN");
  assert.equal(pick(result, "api").reason, "not_checked");
});

test("an unconfigured or unready database is UNAVAILABLE", () => {
  const notConfigured = evaluateSubsystemHealth(healthySignals({ database: { configured: false } }), { now: NOW });
  assert.equal(pick(notConfigured, "database").state, "UNAVAILABLE");
  assert.equal(pick(notConfigured, "database").reason, "not_configured");

  const notReady = evaluateSubsystemHealth(healthySignals({
    database: { configured: true, ready: false, error: "d1_timeout" }
  }), { now: NOW });
  assert.equal(pick(notReady, "database").state, "UNAVAILABLE");
  assert.equal(pick(notReady, "database").evidence.error, "d1_timeout");
});

test("missing schema is UNAVAILABLE even though the database answered", () => {
  const result = evaluateSubsystemHealth(healthySignals({
    schema: { checked: true, required: 72, missing: ["habitat_ax_tick_runs"] }
  }), { now: NOW });
  const schema = pick(result, "schema");
  assert.equal(schema.state, "UNAVAILABLE");
  assert.equal(schema.reason, "schema_incomplete");
  assert.deepEqual(schema.evidence.missing, ["habitat_ax_tick_runs"]);
  assert.equal(result.overall, "UNAVAILABLE");
});

test("a complete schema is HEALTHY and an unchecked one is UNKNOWN", () => {
  assert.equal(pick(evaluateSubsystemHealth(healthySignals(), { now: NOW }), "schema").state, "HEALTHY");
  const unchecked = evaluateSubsystemHealth(healthySignals({ schema: { checked: false } }), { now: NOW });
  assert.equal(pick(unchecked, "schema").state, "UNKNOWN");
});

test("gateway states distinguish disabled, no repository and healthy", () => {
  const disabled = evaluateSubsystemHealth(healthySignals({ gateway: { enabled: false } }), { now: NOW });
  assert.equal(pick(disabled, "gateway").state, "DEGRADED");
  assert.equal(pick(disabled, "gateway").reason, "disabled");

  const noRepo = evaluateSubsystemHealth(healthySignals({ gateway: { enabled: true, repository: false } }), { now: NOW });
  assert.equal(pick(noRepo, "gateway").state, "UNAVAILABLE");
  assert.equal(pick(noRepo, "gateway").reason, "repository_unavailable");

  assert.equal(pick(evaluateSubsystemHealth(healthySignals(), { now: NOW }), "gateway").state, "HEALTHY");
});

test("the Nexus worker is DEGRADED when the runtime is off and UNAVAILABLE when no worker is live", () => {
  const off = evaluateSubsystemHealth(healthySignals({
    nexus: { runtimeEnabled: false, workerMounted: false }
  }), { now: NOW });
  assert.equal(pick(off, "nexus_worker").state, "DEGRADED");
  assert.equal(pick(off, "nexus_worker").reason, "runtime_disabled");

  const none = evaluateSubsystemHealth(healthySignals({
    nexus: { runtimeEnabled: true, workerMounted: true, liveWorkers: 0 }
  }), { now: NOW });
  assert.equal(pick(none, "nexus_worker").state, "UNAVAILABLE");
  assert.equal(pick(none, "nexus_worker").reason, "no_live_worker");
});

test("a stale worker heartbeat is DEGRADED and a fresh one is HEALTHY", () => {
  const stale = evaluateSubsystemHealth(healthySignals({
    nexus: { runtimeEnabled: true, liveWorkers: 1, lastHeartbeatAt: "2026-12-06T19:55:00.000Z" }
  }), { now: NOW });
  assert.equal(pick(stale, "nexus_worker").state, "DEGRADED");
  assert.equal(pick(stale, "nexus_worker").reason, "heartbeat_stale");
  assert.ok(pick(stale, "nexus_worker").evidence.ageMs >= 300000);
});

test("queue health covers stalled, saturated and aged work", () => {
  const stalled = evaluateSubsystemHealth(healthySignals({ queue: { total: 4, queued: 4, stalled: 2 } }), { now: NOW });
  assert.equal(pick(stalled, "task_queue").state, "DEGRADED");
  assert.equal(pick(stalled, "task_queue").reason, "stalled_tasks");

  const saturated = evaluateSubsystemHealth(healthySignals({ queue: { total: 60, queued: 51, stalled: 0 } }), { now: NOW });
  assert.equal(pick(saturated, "task_queue").state, "DEGRADED");
  assert.equal(pick(saturated, "task_queue").reason, "queue_saturated");

  const aged = evaluateSubsystemHealth(healthySignals({
    queue: { total: 1, queued: 1, stalled: 0, oldestQueuedAt: "2026-12-06T18:00:00.000Z" }
  }), { now: NOW });
  assert.equal(pick(aged, "task_queue").state, "DEGRADED");
  assert.equal(pick(aged, "task_queue").reason, "queue_aged");
});

test("heartbeat is UNKNOWN when unconfigured and DEGRADED when stale", () => {
  const off = evaluateSubsystemHealth(healthySignals({ heartbeat: { configured: false } }), { now: NOW });
  assert.equal(pick(off, "heartbeat").state, "UNKNOWN");
  assert.equal(pick(off, "heartbeat").reason, "not_configured");

  const stale = evaluateSubsystemHealth(healthySignals({ heartbeat: { configured: true, ageMs: 200000 } }), { now: NOW });
  assert.equal(pick(stale, "heartbeat").state, "DEGRADED");
  assert.equal(pick(stale, "heartbeat").reason, "stale");
});

test("leases are UNKNOWN until checked and DEGRADED when any have expired", () => {
  const unchecked = evaluateSubsystemHealth(healthySignals({ leases: { checked: false } }), { now: NOW });
  assert.equal(pick(unchecked, "leases").state, "UNKNOWN");

  const expired = evaluateSubsystemHealth(healthySignals({ leases: { checked: true, expired: 3, uncertain: 0, executionQueryAvailable: true, inventoryComplete: true, executionInventoryComplete: true } }), { now: NOW });
  assert.equal(pick(expired, "leases").state, "DEGRADED");
  assert.equal(pick(expired, "leases").evidence.expired, 3);
});

test("lease health requires every affirmative observation and never guesses health", () => {
  const baseline = { checked: true, expired: 0, uncertain: 0, executionQueryAvailable: true, inventoryComplete: true, executionInventoryComplete: true };
  assert.equal(pick(evaluateSubsystemHealth(healthySignals({ leases: baseline }), { now: NOW }), "leases").state, "HEALTHY");

  const incomplete = [
    ["checked missing", { expired: 0, uncertain: 0, executionQueryAvailable: true }],
    ["checked false", { ...baseline, checked: false }],
    ["expired missing", { checked: true, uncertain: 0, executionQueryAvailable: true }],
    ["expired null", { ...baseline, expired: null }],
    ["expired negative", { ...baseline, expired: -1 }],
    ["expired malformed", { ...baseline, expired: "0" }],
    ["uncertain missing", { checked: true, expired: 0, executionQueryAvailable: true }],
    ["uncertain null", { ...baseline, uncertain: null }],
    ["uncertain negative", { ...baseline, uncertain: -1 }],
    ["execution query missing", { checked: true, expired: 0, uncertain: 0 }],
    ["execution query null", { ...baseline, executionQueryAvailable: null }],
    ["execution query false", { ...baseline, executionQueryAvailable: false }],
    ["observation unavailable", { ...baseline, state: "unavailable" }],
    ["lease inventory truncated", { ...baseline, truncated: true }],
    ["lease inventory completeness missing", { ...baseline, inventoryComplete: undefined }],
    ["lease inventory completeness null", { ...baseline, inventoryComplete: null }],
    ["lease inventory incomplete", { ...baseline, inventoryComplete: false }],
    ["execution inventory truncated", { ...baseline, executionTruncated: true }],
    ["execution inventory completeness missing", { ...baseline, executionInventoryComplete: undefined }],
    ["execution inventory completeness null", { ...baseline, executionInventoryComplete: null }],
    ["execution inventory incomplete", { ...baseline, executionInventoryComplete: false }]
  ];
  for (const [label, leases] of incomplete) {
    const state = pick(evaluateSubsystemHealth(healthySignals({ leases }), { now: NOW }), "leases").state;
    assert.notEqual(state, "HEALTHY", label + " must not be healthy");
  }

  const uncertain = evaluateSubsystemHealth(healthySignals({ leases: { ...baseline, uncertain: 2 } }), { now: NOW });
  assert.equal(pick(uncertain, "leases").state, "REQUIRES_OWNER_ACTION");
  assert.equal(pick(uncertain, "leases").reason, "uncertain_outcome_requires_owner");
});

test("missions distinguish disabled, failing and clear", () => {
  const disabled = evaluateSubsystemHealth(healthySignals({ missions: { enabled: false } }), { now: NOW });
  assert.equal(pick(disabled, "missions").state, "DEGRADED");
  assert.equal(pick(disabled, "missions").reason, "disabled");

  const failing = evaluateSubsystemHealth(healthySignals({ missions: { enabled: true, active: 2, failed: 1 } }), { now: NOW });
  assert.equal(pick(failing, "missions").state, "DEGRADED");
  assert.equal(pick(failing, "missions").reason, "failed_missions");
});

test("the scheduler is DEGRADED when disabled or stale", () => {
  const disabled = evaluateSubsystemHealth(healthySignals({ scheduler: { enabled: false } }), { now: NOW });
  assert.equal(pick(disabled, "scheduler").reason, "disabled");

  const stale = evaluateSubsystemHealth(healthySignals({
    scheduler: { enabled: true, fresh: false, lastRunAt: "2026-12-05T02:58:00.000Z", missedTicks: 2501 }
  }), { now: NOW });
  assert.equal(pick(stale, "scheduler").state, "DEGRADED");
  assert.equal(pick(stale, "scheduler").reason, "stale");
  assert.equal(pick(stale, "scheduler").evidence.missedTicks, 2501);
});

test("the Android bridge is DEGRADED when unpaired or offline, and owner action only on request", () => {
  const unpaired = evaluateSubsystemHealth(healthySignals({ android: { paired: 0 } }), { now: NOW });
  assert.equal(pick(unpaired, "android_bridge").state, "DEGRADED");
  assert.equal(pick(unpaired, "android_bridge").reason, "not_paired");

  const offline = healthySignals({ android: { paired: 1, recentlySeen: false, lastSeenAt: "2026-12-06T05:29:00.000Z" } });
  const defaultOffline = evaluateSubsystemHealth(offline, { now: NOW });
  assert.equal(pick(defaultOffline, "android_bridge").state, "DEGRADED");
  assert.equal(pick(defaultOffline, "android_bridge").reason, "offline");

  const ownerAction = evaluateSubsystemHealth(offline, { now: NOW, androidOwnerAction: true });
  assert.equal(pick(ownerAction, "android_bridge").state, "REQUIRES_OWNER_ACTION");
  assert.equal(ownerAction.ownerActionRequired, true);
});

test("integration is UNKNOWN when nothing is configured and DEGRADED when a channel is down", () => {
  const nothing = evaluateSubsystemHealth(healthySignals({ integration: { mcpEventsEnabled: false } }), { now: NOW });
  assert.equal(pick(nothing, "integration").state, "UNKNOWN");
  assert.equal(pick(nothing, "integration").reason, "not_configured");

  const down = evaluateSubsystemHealth(healthySignals({
    integration: { mcpEventsEnabled: true, channels: [{ name: "mcp", state: "unavailable" }] }
  }), { now: NOW });
  assert.equal(pick(down, "integration").state, "DEGRADED");
  assert.deepEqual(pick(down, "integration").evidence.unavailable, ["mcp"]);
});

test("pending approvals require the owner and raise the overall state", () => {
  const result = evaluateSubsystemHealth(healthySignals({
    approvals: { pending: 2, oldestAt: "2026-12-06T19:00:00.000Z" }
  }), { now: NOW });
  assert.equal(pick(result, "approvals").state, "REQUIRES_OWNER_ACTION");
  assert.equal(pick(result, "approvals").reason, "approval_pending");
  assert.equal(result.ownerActionRequired, true);
  assert.equal(result.overall, "REQUIRES_OWNER_ACTION");
});

test("precedence puts UNAVAILABLE above owner action above degraded above unknown", () => {
  const result = evaluateSubsystemHealth(healthySignals({
    api: { checked: true, reachable: false },
    approvals: { pending: 1 },
    queue: { total: 2, queued: 0, stalled: 1 },
    schema: { checked: false }
  }), { now: NOW });
  assert.equal(result.overall, "UNAVAILABLE");

  const withoutApi = evaluateSubsystemHealth(healthySignals({
    approvals: { pending: 1 },
    queue: { total: 2, queued: 0, stalled: 1 },
    schema: { checked: false }
  }), { now: NOW });
  assert.equal(withoutApi.overall, "REQUIRES_OWNER_ACTION");
});

test("an emergency stop raises working subsystems without hiding an outage", () => {
  const stopped = evaluateSubsystemHealth(healthySignals({ controls: { state: "stopped" } }), { now: NOW });
  for (const id of ["nexus_worker", "task_queue", "leases", "missions", "scheduler"]) {
    assert.equal(pick(stopped, id).state, "REQUIRES_OWNER_ACTION", id + " must not look healthy while stopped");
    assert.equal(pick(stopped, id).reason, "emergency_stop");
  }
  assert.equal(stopped.overall, "REQUIRES_OWNER_ACTION");
  assert.equal(pick(stopped, "api").state, "HEALTHY", "a stopped system is still reachable");

  const outage = evaluateSubsystemHealth(healthySignals({
    controls: { state: "stopped" },
    nexus: { runtimeEnabled: true, liveWorkers: 0 }
  }), { now: NOW });
  assert.equal(pick(outage, "nexus_worker").state, "UNAVAILABLE", "the worse fact must survive the cap");
  assert.equal(outage.overall, "UNAVAILABLE");
});

test("evaluation is pure for identical inputs", () => {
  const signals = healthySignals();
  const first = evaluateSubsystemHealth(signals, { now: NOW });
  const second = evaluateSubsystemHealth(signals, { now: NOW });
  assert.deepEqual(first, second);
  assert.equal(first.at, "2026-12-06T20:00:00.000Z");
  assert.equal(evaluateSubsystemHealth(signals, { now: "2026-12-06T20:00:00.000Z" }).at, "2026-12-06T20:00:00.000Z");
});

test("every entry carries a reason, evidence and a threshold slot", () => {
  const result = evaluateSubsystemHealth(healthySignals(), { now: NOW });
  for (const item of result.subsystems) {
    assert.ok(typeof item.label === "string" && item.label.length > 0, item.id + " needs a label");
    assert.ok(typeof item.reason === "string" && item.reason.length > 0, item.id + " needs a reason");
    assert.ok(item.evidence && typeof item.evidence === "object" && !Array.isArray(item.evidence), item.id + " needs evidence");
    assert.ok(Object.prototype.hasOwnProperty.call(item, "threshold"), item.id + " needs a threshold slot");
  }
});

test("worstState picks the most severe of a set", () => {
  assert.equal(worstState(["HEALTHY", "UNKNOWN", "DEGRADED"]), "DEGRADED");
  assert.equal(worstState(["HEALTHY", "REQUIRES_OWNER_ACTION", "DEGRADED"]), "REQUIRES_OWNER_ACTION");
  assert.equal(worstState([]), "HEALTHY");
  assert.equal(worstState(["nonsense", "UNKNOWN"]), "UNKNOWN");
});
