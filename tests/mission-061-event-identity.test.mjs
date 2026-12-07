import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { auditDurableMission } from "../scripts/durable-mission-evidence.mjs";

/**
 * Mission 061 — durable event identity.
 *
 * Missions are produced by the real runtime and worker kit, then the stored bytes are mutated. `seq`
 * is globally AUTOINCREMENT, so gaps inside one mission's stream are legal and are proven legal by
 * interleaving two real missions. Only ordering, uniqueness and identity are asserted.
 */

const NOW = Date.parse("2026-12-08T01:00:00.000Z");
const quiet = { error() {}, warn() {}, log() {} };
const CREDENTIALS = { CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function task(id, title, requires, extra = {}) {
  return { id, title, requires, dependsOn: [], criteria: [0], ...extra };
}

async function missionHarness() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-061-events-"));
  const file = path.join(dir, "runtime.sqlite");
  const db = new DatabaseSync(file);
  const query = queryFrom(db);
  const now = () => new Date(NOW).toISOString();
  await createWorkforceRepository({ query, now }).initialize();
  await createMissionRepository({ query, now }).initialize();
  const runtime = createWorkforceRuntime({
    env: { HABITAT_WORKFORCE_ENABLED: "true", HABITAT_REPO_ROOT: process.cwd(), ...CREDENTIALS },
    query,
    rootDir: process.cwd(),
    artifactsDir: path.join(dir, "artifacts"),
    now,
    log: quiet
  });
  await runtime.initialize();
  return { dir, file, db, runtime, service: runtime.missionService() };
}

async function completedMission(h, key) {
  const submitted = await h.service.submit({
    objective: "Analyse the repository tests tree and report deterministic evidence",
    acceptanceCriteria: ["Both tasks are executed and independently verified"],
    tasks: [
      task("t1", "Analyse the repository tests tree", ["engineering"]),
      task("t2", "Analyse the repository tests tree again", ["engineering"], { dependsOn: ["t1"] })
    ],
    idempotencyKey: key
  });
  assert.equal(submitted.ok, true, submitted.code);
  await h.service.engine.advance({ missionId: submitted.missionId, limit: 6 });
  const mission = await h.service.get(submitted.missionId);
  assert.equal(mission.status, "completed", JSON.stringify(mission.tasks));
  const events = h.db.prepare("SELECT seq, type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq")
    .all(submitted.missionId)
    .map((row) => ({ seq: Number(row.seq), type: row.type, payload: JSON.parse(row.payload_json || "{}") }));
  return { missionId: submitted.missionId, mission, events };
}

async function audit(h, fixture, events = fixture.events) {
  return auditDurableMission({ mission: fixture.mission, events, recompute: null });
}

function payloadOf(events, type, taskId) {
  const event = events.find((item) => item.type === type && (!taskId || item.payload?.taskId === taskId));
  return event;
}

async function withMission(run) {
  const h = await missionHarness();
  try {
    const fixture = await completedMission(h, "mission-061-" + Math.random().toString(16).slice(2));
    await run(h, fixture);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
}

test("two real missions interleave in the global sequence and each audit accepts its own gaps", async () => {
  const h = await missionHarness();
  try {
    // Submit both before either advances: the second mission's first event lands before the first
    // mission finishes, leaving a genuine global gap inside the first mission's sequence.
    const a = await h.service.submit({
      objective: "Analyse the repository tests tree and report deterministic evidence",
      acceptanceCriteria: ["The tree is analysed and independently verified"],
      tasks: [task("t1", "Analyse the repository tests tree", ["engineering"])],
      idempotencyKey: "mission-061-gap-a"
    });
    const b = await h.service.submit({
      objective: "Analyse the repository tests tree again for evidence",
      acceptanceCriteria: ["The tree is analysed and independently verified"],
      tasks: [task("t1", "Analyse the repository tests tree", ["engineering"])],
      idempotencyKey: "mission-061-gap-b"
    });
    assert.equal(a.ok && b.ok, true);
    await h.service.engine.advance({ missionId: a.missionId, limit: 3 });
    await h.service.engine.advance({ missionId: b.missionId, limit: 3 });

    const read = async (missionId) => {
      const mission = await h.service.get(missionId);
      assert.equal(mission.status, "completed");
      const events = h.db.prepare("SELECT seq, type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq")
        .all(missionId)
        .map((row) => ({ seq: Number(row.seq), type: row.type, payload: JSON.parse(row.payload_json || "{}") }));
      return { mission, events };
    };
    const first = await read(a.missionId);
    const second = await read(b.missionId);
    const gaps = (events) => events.some((event, index) => index > 0 && event.seq - events[index - 1].seq > 1);
    assert.ok(gaps(first.events) || gaps(second.events), "the fixture must contain a global gap");
    assert.equal((await auditDurableMission({ mission: first.mission, events: first.events, recompute: null })).ok, true);
    assert.equal((await auditDurableMission({ mission: second.mission, events: second.events, recompute: null })).ok, true);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("two verification events for one task are refused", async () => {
  await withMission(async (h, fixture) => {
    const verified = payloadOf(fixture.events, "task.verified", "t1");
    const duplicate = { ...verified, seq: fixture.events[fixture.events.length - 1].seq + 1, payload: { ...verified.payload, verifier: "worker-qa" } };
    const verdict = await audit(h, fixture, [...fixture.events, duplicate]);
    assert.equal(verdict.code, "verification_duplicate");
  });
});

test("duplicate assignment events with different payloads are refused", async () => {
  await withMission(async (h, fixture) => {
    const assigned = payloadOf(fixture.events, "task.assigned", "t1");
    const duplicate = { ...assigned, seq: fixture.events[fixture.events.length - 1].seq + 1, payload: { ...assigned.payload, assignmentId: "asg_other" } };
    const verdict = await audit(h, fixture, [...fixture.events, duplicate]);
    assert.equal(verdict.code, "assignment_duplicate");
  });
});

test("assignment id and implementer identity must match the durable task", async () => {
  await withMission(async (h, fixture) => {
    const assigned = payloadOf(fixture.events, "task.assigned", "t1");
    const idMismatch = fixture.events.map((event) => event === assigned ? { ...event, payload: { ...event.payload, assignmentId: "asg_wrong" } } : event);
    assert.equal((await audit(h, fixture, idMismatch)).code, "assignment_id_mismatch");

    const agentMismatch = fixture.events.map((event) => event === assigned ? { ...event, payload: { ...event.payload, agentId: "worker-content" } } : event);
    assert.equal((await audit(h, fixture, agentMismatch)).code, "implementer_identity_mismatch");
  });
});

test("verifier identity must match the durable task's verifierAgentId", async () => {
  await withMission(async (h, fixture) => {
    const verified = payloadOf(fixture.events, "task.verified", "t1");
    const swapped = fixture.events.map((event) => event === verified ? { ...event, payload: { ...event.payload, verifier: "worker-qa" } } : event);
    assert.equal((await audit(h, fixture, swapped)).code, "verifier_identity_mismatch");
  });
});

test("an event for an unknown task is refused", async () => {
  await withMission(async (h, fixture) => {
    const verified = payloadOf(fixture.events, "task.verified", "t1");
    const ghost = { ...verified, seq: fixture.events[fixture.events.length - 1].seq + 1, payload: { ...verified.payload, taskId: "ghost" } };
    assert.equal((await audit(h, fixture, [...fixture.events, ghost])).code, "event_unknown_task");
  });
});

test("cross-task-swapped verification events are refused", async () => {
  await withMission(async (h, fixture) => {
    const first = payloadOf(fixture.events, "task.verified", "t1");
    const second = payloadOf(fixture.events, "task.verified", "t2");
    const swapped = fixture.events.map((event) => {
      if (event === first) return { ...event, payload: { ...event.payload, taskId: "t2" } };
      if (event === second) return { ...event, payload: { ...event.payload, taskId: "t1" } };
      return event;
    });
    const verdict = await audit(h, fixture, swapped);
    assert.ok(["verification_duplicate", "verifier_identity_mismatch", "assignment_missing", "task_event_order_invalid"].includes(verdict.code), JSON.stringify(verdict));
  });
});

test("missing assignment or verification is refused, not inferred", async () => {
  await withMission(async (h, fixture) => {
    const assigned = payloadOf(fixture.events, "task.assigned", "t1");
    const verified = payloadOf(fixture.events, "task.verified", "t1");
    const noAssignment = await audit(h, fixture, fixture.events.filter((event) => event !== assigned));
    assert.match(String(noAssignment.code), /assignment_missing|event_missing/);
    const noVerification = await audit(h, fixture, fixture.events.filter((event) => event !== verified));
    assert.match(String(noVerification.code), /verification_missing|event_missing/);
  });
});

test("verification before assignment and completion before verification are refused", async () => {
  await withMission(async (h, fixture) => {
    const assigned = payloadOf(fixture.events, "task.assigned", "t1");
    const verified = payloadOf(fixture.events, "task.verified", "t1");
    const swapped = fixture.events.map((event) => {
      if (event === assigned) return { ...event, type: "task.verified", payload: verified.payload };
      if (event === verified) return { ...event, type: "task.assigned", payload: assigned.payload };
      return event;
    });
    const verdict = await audit(h, fixture, swapped);
    assert.ok(["task_event_order_invalid", "event_duplicate", "assignment_duplicate", "verification_duplicate"].includes(verdict.code), JSON.stringify(verdict));

    const completion = fixture.events.find((event) => event.type === "mission.completed");
    const completionFirst = fixture.events.map((event) => {
      if (event === completion) return { ...event, type: "task.verified", payload: verified.payload };
      if (event === verified) return { ...event, type: "mission.completed", payload: completion.payload };
      return event;
    });
    const order = await audit(h, fixture, completionFirst);
    assert.equal(order.ok, false, JSON.stringify(order));
    assert.match(String(order.code), /^(event_|task_|verification_|assignment_)/, JSON.stringify(order));
  });
});

test("a failed verification cannot be represented as a completed mission", async () => {
  await withMission(async (h, fixture) => {
    const verified = payloadOf(fixture.events, "task.verified", "t1");
    const failed = fixture.events.map((event) => event === verified ? { ...event, payload: { ...event.payload, tests: { ran: 1, passed: 0, failed: 1 } } } : event);
    assert.equal((await audit(h, fixture, failed)).code, "verification_result_failed");

    const taskFailed = { ...verified, type: "task.failed", seq: fixture.events[fixture.events.length - 1].seq + 1, payload: { taskId: "t1", code: "verifier_failed" } };
    const conflict = await audit(h, fixture, [...fixture.events, taskFailed]);
    assert.equal(conflict.code, "event_state_conflict");
  });
});