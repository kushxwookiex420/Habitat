import test from "node:test";
import assert from "node:assert/strict";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration, forceMissionRecordJson } from "./helpers/mission-transition-fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import { cp, mkdtemp, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { auditDurableMission, auditFromDatabase } from "../scripts/durable-mission-evidence.mjs";

/**
 * Mission 058 — durable evidence is judged from storage, not from the record's own claim.
 *
 * Every fixture below is produced by the real runtime: createWorkforceRuntime registers its agents,
 * createMissionService mounts the mission adapters and the real worker kit executes a repository
 * analysis. The audit then opens a brand-new connection and recomputes the tree digest with the same
 * kit. The adversarial cases mutate the stored record or the stored event stream directly, exactly as
 * corruption or tampering would, and assert the audit refuses — before and after a replay.
 */

const NOW = Date.parse("2026-12-07T21:00:00.000Z");
const now = () => new Date(NOW).toISOString();
const quiet = { error() {}, warn() {}, log() {} };
const CREDENTIALS = { CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function completedMission() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-058-"));
  // A stable analysis root: the digest must not depend on other test files changing during the run.
  await mkdir(path.join(dir, "tests"), { recursive: true });
  await cp(path.join(process.cwd(), "tests", "ax-priority-policy.test.mjs"), path.join(dir, "tests", "ax-priority-policy.test.mjs"));
  await cp(path.join(process.cwd(), "tests", "staging-first-mission.test.mjs"), path.join(dir, "tests", "staging-first-mission.test.mjs"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const db = new DatabaseSync(dbPath);
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  await createMissionRepository({ query, now }).initialize();
  applyMissionTransitionMigration(db);
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", HABITAT_REPO_ROOT: dir, ...CREDENTIALS },
    query,
    rootDir: dir,
    artifactsDir: path.join(dir, "artifacts"),
    now,
    log: quiet
  });
  await runtime.initialize();
  const service = runtime.missionService();
  const submitted = await service.submit({
    objective: "Analyse the repository tests tree and report deterministic evidence",
    acceptanceCriteria: ["The repository tests tree is analysed and its evidence is independently recomputed"],
    tasks: [{ id: "t1", title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn: [], criteria: [0] }],
    idempotencyKey: "mission-058-durable"
  });
  assert.equal(submitted.ok, true, submitted.code);
  await service.engine.advance({ missionId: submitted.missionId, limit: 5 });
  const record = await service.get(submitted.missionId);
  assert.equal(record.status, "completed");
  return { dir, dbPath, db, service, missionId: submitted.missionId, record };
}

function mutate(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function storedRecord(db, missionId) {
  return JSON.parse(db.prepare("SELECT record_json FROM habitat_ax_missions WHERE id = ?").get(missionId).record_json);
}

function storedEvents(db, missionId) {
  return db.prepare("SELECT seq, type, at, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(missionId);
}

function writeRecord(db, missionId, record) {
  // Tamper directly as a legacy/corrupt writer would; migration 0042 guards are restored immediately.
  forceMissionRecordJson(db, missionId, JSON.stringify(record));
}

async function audit(fixture) {
  return auditFromDatabase({ dbPath: fixture.dbPath, missionId: fixture.missionId, rootDir: fixture.dir });
}

async function expectRefusal(fixture, code) {
  const verdict = await audit(fixture);
  assert.equal(verdict.ok, false, "expected a refusal, got " + JSON.stringify(verdict));
  assert.equal(verdict.code, code, JSON.stringify(verdict));
}

/** Replay after tampering must not repair the record, add events, or upgrade the verdict. */
async function expectNoRepair(fixture, before) {
  const eventsBefore = storedEvents(fixture.db, fixture.missionId).length;
  const recordBefore = JSON.stringify(storedRecord(fixture.db, fixture.missionId));
  await fixture.service.engine.advance({ missionId: fixture.missionId, limit: 5 });
  assert.equal(storedEvents(fixture.db, fixture.missionId).length, eventsBefore, "a replay must not append events that launder the record");
  assert.equal(JSON.stringify(storedRecord(fixture.db, fixture.missionId)), recordBefore, "a replay must not rewrite evidence");
  const verdict = await audit(fixture);
  assert.equal(verdict.ok, false, "a replay upgraded an invalid mission");
  assert.equal(verdict.code, before);
}

test("durable readback matches the canonical event sequence, identities and digest", async () => {
  const fixture = await completedMission();
  try {
    const db2 = new DatabaseSync(fixture.dbPath, { readOnly: true });
    const store = createMissionRepository({ query: queryFrom(db2), now });
    const mission = await store.get(fixture.missionId);
    const events = await store.events(fixture.missionId);
    db2.close();

    assert.deepEqual(events.map((event) => event.type), ["mission.planned", "mission.resumed", "mission.run", "task.assigned", "task.verified", "mission.completed"]);
    assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
    const record = mission.record || mission;
    assert.equal(record.status, "completed");
    assert.equal(record.tasks[0].agentId, "worker-engineering");
    assert.equal(record.tasks[0].verifierAgentId, "worker-verifier");

    const verdict = await audit(fixture);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.equal(verdict.tasks[0].agentId, "worker-engineering");
    assert.equal(verdict.tasks[0].verifierAgentId, "worker-verifier");
    assert.match(verdict.tasks[0].digest, /^eng\.tree_sha256=[0-9a-f]{64}$/);
    assert.equal(verdict.events.count, events.length);
    assert.equal(verdict.events.last, "mission.completed");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("missing or altered worker evidence is refused, and replay does not repair it", async () => {
  const fixture = await completedMission();
  try {
    const original = JSON.stringify(storedRecord(fixture.db, fixture.missionId));
    mutate(fixture.dbPath, (db) => {
      const record = storedRecord(db, fixture.missionId);
      record.tasks[0].evidence = [];
      writeRecord(db, fixture.missionId, record);
    });
    await expectRefusal(fixture, "worker_evidence_missing");
    await expectNoRepair(fixture, "worker_evidence_missing");

    mutate(fixture.dbPath, (db) => {
      const record = JSON.parse(original);
      record.tasks[0].evidence = record.tasks[0].evidence.map((line) => line.startsWith("eng.tree_sha256=") ? "eng.tree_sha256=" + "0".repeat(64) : line);
      writeRecord(db, fixture.missionId, record);
    });
    await expectRefusal(fixture, "worker_evidence_digest_mismatch");
    await expectNoRepair(fixture, "worker_evidence_digest_mismatch");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("missing or altered verifier evidence is refused, and replay does not repair it", async () => {
  const fixture = await completedMission();
  try {
    const original = JSON.stringify(storedRecord(fixture.db, fixture.missionId));
    mutate(fixture.dbPath, (db) => {
      const record = storedRecord(db, fixture.missionId);
      record.tasks[0].verificationEvidence = [];
      writeRecord(db, fixture.missionId, record);
    });
    await expectRefusal(fixture, "verifier_evidence_missing");
    await expectNoRepair(fixture, "verifier_evidence_missing");

    mutate(fixture.dbPath, (db) => {
      const record = JSON.parse(original);
      record.tasks[0].verificationEvidence = record.tasks[0].verificationEvidence.map((line) =>
        line === "verifier:recomputed=true" ? "verifier:recomputed=false" : line);
      writeRecord(db, fixture.missionId, record);
    });
    await expectRefusal(fixture, "verifier_did_not_recompute");
    await expectNoRepair(fixture, "verifier_did_not_recompute");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("a changed verification result is refused, and the verifier cannot be the implementer", async () => {
  const fixture = await completedMission();
  try {
    const original = JSON.stringify(storedRecord(fixture.db, fixture.missionId));
    mutate(fixture.dbPath, (db) => {
      const record = storedRecord(db, fixture.missionId);
      record.tasks[0].tests = { ran: 1, passed: 0, failed: 1 };
      writeRecord(db, fixture.missionId, record);
    });
    await expectRefusal(fixture, "verification_result_failed");
    await expectNoRepair(fixture, "verification_result_failed");

    mutate(fixture.dbPath, (db) => {
      const record = JSON.parse(original);
      record.tasks[0].verifierAgentId = record.tasks[0].agentId;
      writeRecord(db, fixture.missionId, record);
    });
    await expectRefusal(fixture, "verifier_not_independent");
    await expectNoRepair(fixture, "verifier_not_independent");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("a missing durable event is refused", async () => {
  const fixture = await completedMission();
  try {
    mutate(fixture.dbPath, (db) => {
      db.prepare("DELETE FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'mission.completed'").run(fixture.missionId);
    });
    await expectRefusal(fixture, "event_missing");
    await expectNoRepair(fixture, "event_missing");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("reordered durable events are refused", async () => {
  const fixture = await completedMission();
  try {
    // The verification event must not precede the assignment that produced its work.
    mutate(fixture.dbPath, (db) => {
      // Free 5, move the assignment to 5, then put verification at 4: verification now precedes it.
      db.prepare("UPDATE habitat_ax_mission_events SET seq = -1 WHERE mission_id = ? AND type = 'task.verified'").run(fixture.missionId);
      db.prepare("UPDATE habitat_ax_mission_events SET seq = 5 WHERE mission_id = ? AND type = 'task.assigned'").run(fixture.missionId);
      db.prepare("UPDATE habitat_ax_mission_events SET seq = 4 WHERE mission_id = ? AND seq = -1").run(fixture.missionId);
    });
    const swapped = await audit(fixture);
    assert.equal(swapped.ok, false, JSON.stringify(swapped));
    assert.match(String(swapped.code), /^event_/);

    // The store reads events ordered by sequence, so a moved sequence is caught as a broken anchor
    // order, never silently re-sorted into a plausible stream.
    mutate(fixture.dbPath, (db) => {
      db.prepare("UPDATE habitat_ax_mission_events SET seq = 90 WHERE mission_id = ? AND type = 'task.verified'").run(fixture.missionId);
    });
    const moved = await audit(fixture);
    assert.equal(moved.ok, false, JSON.stringify(moved));
    assert.match(String(moved.code), /^event_/);
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("the auditor itself never writes: an audit leaves the stored bytes unchanged", async () => {
  const fixture = await completedMission();
  try {
    const before = JSON.stringify(storedRecord(fixture.db, fixture.missionId)) + JSON.stringify(storedEvents(fixture.db, fixture.missionId));
    const verdict = await auditDurableMission({
      mission: await fixture.service.get(fixture.missionId),
      events: await fixture.service.events(fixture.missionId),
      recompute: async () => null
    });
    assert.equal(verdict.code, "recompute_failed");
    const after = JSON.stringify(storedRecord(fixture.db, fixture.missionId)) + JSON.stringify(storedEvents(fixture.db, fixture.missionId));
    assert.equal(after, before);
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});


test("the exported auditor refuses certification when independent recomputation is omitted", async () => {
  const fixture = await completedMission();
  try {
    const verdict = await auditDurableMission({
      mission: await fixture.service.get(fixture.missionId),
      events: await fixture.service.events(fixture.missionId)
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, "recompute_missing");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("verification event identity must match the durable task and final assignment", async () => {
  for (const [field, value] of [["agentId", "worker-qa"], ["assignmentId", "asg_swapped"], ["verifier", "worker-engineering"]]) {
    const fixture = await completedMission();
    try {
      mutate(fixture.dbPath, (db) => {
        const row = db.prepare("SELECT seq, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'task.verified'").get(fixture.missionId);
        const payload = JSON.parse(row.payload_json);
        payload[field] = value;
        db.prepare("UPDATE habitat_ax_mission_events SET payload_json = ? WHERE seq = ?").run(JSON.stringify(payload), row.seq);
      });
      const verdict = await audit(fixture);
      assert.equal(verdict.ok, false, field + ": " + JSON.stringify(verdict));
      assert.equal(verdict.code, "verification_event_identity_invalid");
    } finally {
      fixture.db.close();
      await rm(fixture.dir, { recursive: true, force: true });
    }
  }
});

test("a second verification event with a different payload is still a duplicate", async () => {
  const fixture = await completedMission();
  try {
    mutate(fixture.dbPath, (db) => {
      const row = db.prepare("SELECT seq, at, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'task.verified'").get(fixture.missionId);
      const payload = JSON.parse(row.payload_json);
      payload.verifier = "different-verifier";
      db.prepare("INSERT INTO habitat_ax_mission_events (mission_id, type, at, payload_json) VALUES (?, 'task.verified', ?, ?)").run(fixture.missionId, row.at, JSON.stringify(payload));
    });
    const verdict = await audit(fixture);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, "event_duplicate");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("strictly increasing global event sequence accepts valid gaps", async () => {
  const fixture = await completedMission();
  try {
    mutate(fixture.dbPath, (db) => {
      db.prepare("UPDATE habitat_ax_mission_events SET seq = seq + 100 WHERE mission_id = ?").run(fixture.missionId);
    });
    const verdict = await audit(fixture);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("missing or malformed test counters are not treated as zero failures", async () => {
  const fixture = await completedMission();
  try {
    mutate(fixture.dbPath, (db) => {
      const record = storedRecord(db, fixture.missionId);
      delete record.tasks[0].tests;
      writeRecord(db, fixture.missionId, record);
    });
    const verdict = await audit(fixture);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, "verification_test_evidence_invalid");
  } finally {
    fixture.db.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});
