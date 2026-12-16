import test from "node:test";
import assert from "node:assert/strict";

import { createMissionEngine } from "../ax-mission-engine.mjs";

const NOW = "2026-12-11T12:00:00.000Z";
const quiet = { log() {}, warn() {}, error() {} };

function missionRecord() {
  return {
    id: "msn_reliability",
    project: "habitat",
    objective: "Prove the delivery outcome boundaries",
    status: "running",
    acceptanceCriteria: [{ statement: "the delivery is verified" }],
    approvals: [],
    version: 1,
    updatedAt: NOW,
    tasks: [{
      id: "delivery",
      title: "Complete the verified delivery",
      external: true,
      status: "pending",
      criteria: [0],
      dependsOn: [],
      approvalRequired: false,
      evidence: [],
      verificationEvidence: [],
      tests: { ran: 0, passed: 0, failed: 0 },
      attempts: 0
    }]
  };
}

function fakeStore({ saveCode = null, eventFails = false } = {}) {
  const state = { record: missionRecord(), events: [], saves: 0, appends: 0 };
  const current = () => ({ record: JSON.parse(JSON.stringify(state.record)), version: state.record.version });
  const persistMetadata = async (record, expectedVersion) => {
    state.saves += 1;
    if (expectedVersion !== state.record.version) return { ok: false, code: "mission_conflict", current: current(), currentStatus: state.record.status };
    if (record.status !== state.record.status) return { ok: false, code: "mission_transition_required", current: current(), currentStatus: state.record.status };
    if (saveCode) return { ok: false, code: saveCode, current: current(), currentStatus: state.record.status };
    state.record = { ...JSON.parse(JSON.stringify(record)), version: state.record.version + 1, updatedAt: NOW };
    return { ok: true, version: state.record.version, record: state.record };
  };
  return {
    state,
    async get() {
      return current();
    },
    async save(record, expectedVersion) {
      return persistMetadata(record, expectedVersion);
    },
    // Simulates migration 0042's atomic transition + event commit: a completion event failure
    // rolls back the status change and leaves the mission byte-for-byte unchanged.
    async transition(record, expectedVersion, options = {}) {
      state.saves += 1;
      if (expectedVersion !== state.record.version) return { ok: false, code: "mission_conflict", current: current(), currentStatus: state.record.status };
      if (saveCode) return { ok: false, code: saveCode, current: current(), currentStatus: state.record.status };
      if (record.status !== state.record.status) {
        if (record.status === "completed" && eventFails) return { ok: false, code: "mission_completion_event_not_durable", error: "mission_event_store_unavailable", current: current(), currentStatus: state.record.status };
        state.record = { ...JSON.parse(JSON.stringify(record)), version: state.record.version + 1, updatedAt: NOW };
        const events = [];
        if (options.event?.type) events.push(options.event);
        if (options.extraEvent?.type) events.push(options.extraEvent);
        if (events.length === 0) events.push({ type: "mission.transition", payload: { transitionType: options.type || null, from: current().record.status, to: state.record.status } });
        for (const item of events) state.events.push({ missionId: state.record.id, type: item.type, ...(item.payload || {}) });
      }
      return { ok: true, version: state.record.version, record: JSON.parse(JSON.stringify(state.record)) };
    },
    async appendEvent(missionId, type, payload = {}) {
      state.appends += 1;
      if (eventFails) return { ok: false, code: "mission_event_store_unavailable" };
      state.events.push({ missionId, type, ...payload });
      return { ok: true };
    }
  };
}

function engineFor(store) {
  // These tests reach the external-outcome boundary only: no task is ever assigned or executed.
  const workforce = { assign: async () => ({ ok: false, code: "workforce_not_used" }), agents: () => [], agent: () => null };
  return createMissionEngine({ store, workforce, now: () => NOW, log: quiet });
}

const proof = [{ repository: "kushxwookiex420/Habitat", commitSha: "a".repeat(40), conclusion: "success" }];

test("an optimistic version conflict fails the advancement without an event", async () => {
  const store = fakeStore({ saveCode: "mission_conflict" });
  const engine = engineFor(store);
  const result = await engine.attachExternalOutcome({ missionId: "msn_reliability", taskId: "delivery", evidence: proof });
  assert.equal(result.ok, false);
  assert.equal(result.code, "mission_state_persist_failed");
  assert.equal(result.persistenceCode, "mission_conflict");
  assert.equal(result.statePersisted, false);
  assert.equal(store.state.events.length, 0, "no event claims an advancement that did not persist");
  assert.equal(store.state.record.status, "running", "the stored mission is unchanged");
});

test("a failed completion event rolls back the transition instead of reporting a clean success", async () => {
  const store = fakeStore({ eventFails: true });
  const engine = engineFor(store);
  const result = await engine.attachExternalOutcome({ missionId: "msn_reliability", taskId: "delivery", evidence: proof });
  assert.equal(result.ok, false);
  assert.equal(result.code, "mission_completion_event_not_durable");
  assert.equal(result.statePersisted, false);
  assert.equal(store.state.record.status, "running", "status change rolled back with the event");
  assert.equal(store.state.record.tasks[0].status, "pending", "task mutation rolled back with the event");
  assert.equal(store.state.record.completionEventPending, undefined);
  assert.equal(store.state.events.length, 0);
});

test("a replayed external outcome persists once and emits one completion event", async () => {
  const store = fakeStore();
  const engine = engineFor(store);
  const first = await engine.attachExternalOutcome({ missionId: "msn_reliability", taskId: "delivery", evidence: proof });
  assert.equal(first.ok, true);
  assert.equal(first.replay, false);
  const second = await engine.attachExternalOutcome({ missionId: "msn_reliability", taskId: "delivery", evidence: proof });
  assert.equal(second.ok, true);
  assert.equal(second.replay, true);
  assert.equal(store.state.saves, 1, "the replay writes nothing");
  assert.equal(store.state.record.tasks[0].evidence.length, 1, "the proof is recorded once");
  assert.equal(store.state.events.filter((event) => event.type === "mission.completed").length, 1);
});

test("a failed external outcome is terminal and a later success cannot replace it", async () => {
  const store = fakeStore();
  const engine = engineFor(store);
  const failed = await engine.attachExternalOutcome({
    missionId: "msn_reliability",
    taskId: "delivery",
    status: "failed",
    evidence: [{ error: "ci_not_successful" }],
    code: "ci_not_successful"
  });
  assert.equal(failed.ok, true);
  assert.equal(failed.missionStatus, "failed");
  assert.equal(store.state.record.tasks[0].status, "failed");
  assert.equal(store.state.record.tasks[0].error, "ci_not_successful");

  const upgrade = await engine.attachExternalOutcome({ missionId: "msn_reliability", taskId: "delivery", evidence: proof });
  assert.equal(upgrade.ok, false);
  assert.equal(upgrade.code, "external_outcome_failed_terminal");
  assert.equal(store.state.record.status, "failed");
  assert.equal(store.state.events.filter((event) => event.type === "mission.completed").length, 0);
});

test("a terminal mission refuses an external outcome without writing", async () => {
  const store = fakeStore();
  store.state.record.status = "completed";
  store.state.record.tasks[0].status = "completed";
  store.state.record.tasks[0].evidence = ["already proven"];
  const engine = engineFor(store);
  const result = await engine.attachExternalOutcome({ missionId: "msn_reliability", taskId: "delivery", evidence: proof });
  assert.equal(result.ok, true);
  assert.equal(result.replay, true, "the same terminal state is a replay, not a second write");
  assert.equal(store.state.saves, 0);
});
