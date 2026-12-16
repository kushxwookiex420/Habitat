import test from "node:test";
import assert from "node:assert/strict";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { auditFromDatabase } from "../scripts/durable-mission-evidence.mjs";

/**
 * Mission 061-S — multi-task completion ordering.
 *
 * Missions come from the real runtime and worker kit. Mutations are applied to the durable SQLite
 * rows and every verdict is read through a new read-only connection with fresh evidence
 * recomputation, so a passing helper cannot hide a broken durable stream.
 */

const NOW = Date.parse("2026-12-08T03:00:00.000Z");
const quiet = { error() {}, warn() {}, log() {} };
const CREDENTIALS = { CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function task(id, dependsOn = []) {
  return { id, title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn, criteria: [0] };
}

async function harness() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-061s-"));
  const root = path.join(dir, "repo");
  // The worker and the verifier both hash tests/. Reading the live checkout makes a valid mission
  // fail whenever another test file changes that tree between the two runs (the full suite runs files
  // concurrently). A copy keeps the digest stable without weakening the evidence check.
  await cp(path.join(process.cwd(), "tests"), path.join(root, "tests"), { recursive: true });
  const file = path.join(dir, "runtime.sqlite");
  const db = new DatabaseSync(file);
  const query = queryFrom(db);
  const now = () => new Date(NOW).toISOString();
  await createWorkforceRepository({ query, now }).initialize();
  await createMissionRepository({ query, now }).initialize();
  applyMissionTransitionMigration(db);
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", HABITAT_REPO_ROOT: root, ...CREDENTIALS },
    query,
    rootDir: root,
    artifactsDir: path.join(dir, "artifacts"),
    now,
    log: quiet
  });
  await runtime.initialize();
  return { dir, root, file, db, service: runtime.missionService() };
}

async function submit(h, key, taskSpecs) {
  const result = await h.service.submit({
    objective: "Analyse the repository tests tree and report deterministic evidence",
    acceptanceCriteria: ["Every task is executed and independently verified before completion"],
    tasks: taskSpecs,
    idempotencyKey: key
  });
  assert.equal(result.ok, true, result.code);
  return result.missionId;
}

async function completed(h, key, taskSpecs = [task("t1"), task("t2", ["t1"])]) {
  const missionId = await submit(h, key, taskSpecs);
  await h.service.engine.advance({ missionId, limit: 6 });
  const mission = await h.service.get(missionId);
  assert.equal(mission.status, "completed", JSON.stringify(mission.tasks));
  return { missionId, mission };
}

function rows(db, missionId) {
  return db.prepare("SELECT seq, type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(missionId)
    .map((row) => ({ seq: Number(row.seq), type: row.type, payload: JSON.parse(row.payload_json || "{}") }));
}

function nextSeq(db, missionId) {
  const row = db.prepare("SELECT MAX(seq) AS max FROM habitat_ax_mission_events WHERE mission_id = ?").get(missionId);
  return Number(row.max) + 100;
}

async function verdict(h, missionId) {
  return auditFromDatabase({ dbPath: h.file, missionId, rootDir: h.root, now: () => new Date(NOW).toISOString() });
}

test("a valid two-task mission with both verifications before completion audits clean", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-valid");
    const events = rows(h.db, missionId);
    const completion = events.find((event) => event.type === "mission.completed");
    const verifications = events.filter((event) => event.type === "task.verified");
    assert.equal(verifications.length, 2);
    assert.equal(verifications.every((event) => event.seq < completion.seq), true);
    assert.equal((await verdict(h, missionId)).ok, true);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("the first task's verification moved after completion is rejected", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-first");
    const moved = rows(h.db, missionId).find((event) => event.type === "task.verified" && event.payload.taskId === "t1");
    h.db.prepare("UPDATE habitat_ax_mission_events SET seq = ? WHERE mission_id = ? AND seq = ?").run(nextSeq(h.db, missionId), missionId, moved.seq);
    const result = await verdict(h, missionId);
    assert.equal(result.ok, false);
    assert.equal(result.code, "event_order_invalid");
    assert.equal(result.detail.task, "t1");
    assert.equal(result.detail.event, "mission.completed");
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("the final task's verification moved after completion is rejected", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-last");
    const moved = rows(h.db, missionId).find((event) => event.type === "task.verified" && event.payload.taskId === "t2");
    h.db.prepare("UPDATE habitat_ax_mission_events SET seq = ? WHERE mission_id = ? AND seq = ?").run(nextSeq(h.db, missionId), missionId, moved.seq);
    const result = await verdict(h, missionId);
    assert.equal(result.ok, false);
    assert.equal(result.code, "event_order_invalid");
    assert.equal(result.detail.task, "t2");
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a verification swapped onto the other task is rejected by identity, not just order", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-swap");
    const first = rows(h.db, missionId).find((event) => event.type === "task.verified" && event.payload.taskId === "t1");
    const second = rows(h.db, missionId).find((event) => event.type === "task.verified" && event.payload.taskId === "t2");
    h.db.prepare("UPDATE habitat_ax_mission_events SET payload_json = ? WHERE mission_id = ? AND seq = ?")
      .run(JSON.stringify(second.payload), missionId, first.seq);
    h.db.prepare("UPDATE habitat_ax_mission_events SET payload_json = ? WHERE mission_id = ? AND seq = ?")
      .run(JSON.stringify(first.payload), missionId, second.seq);
    const result = await verdict(h, missionId);
    assert.equal(result.ok, false);
    // Either binding is enough to refuse: identity (the payload no longer matches its task) or order
    // (the swapped event now precedes the assignment it names).
    assert.ok(["verification_event_identity_invalid", "event_order_invalid"].includes(result.code), JSON.stringify(result));
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a missing completion event is rejected", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-missing-completion");
    const completion = rows(h.db, missionId).find((event) => event.type === "mission.completed");
    h.db.prepare("DELETE FROM habitat_ax_mission_events WHERE mission_id = ? AND seq = ?").run(missionId, completion.seq);
    const result = await verdict(h, missionId);
    assert.equal(result.ok, false);
    assert.equal(result.code, "event_missing");
    assert.equal(result.detail.event, "mission.completed");
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("duplicate completion events are rejected", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-duplicate-completion");
    const completion = rows(h.db, missionId).find((event) => event.type === "mission.completed");
    h.db.prepare("INSERT INTO habitat_ax_mission_events (mission_id, type, payload_json, at) VALUES (?, ?, ?, ?)")
      .run(missionId, "mission.completed", JSON.stringify(completion.payload), new Date(NOW).toISOString());
    const result = await verdict(h, missionId);
    assert.equal(result.ok, false);
    assert.equal(result.code, "event_duplicate");
    assert.equal(result.detail.event, "mission.completed");
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("interleaved global sequence gaps remain legal for two real missions", async () => {
  const h = await harness();
  try {
    // Both missions are submitted before either runs, so the second mission's events interleave and
    // leave gaps inside the first mission's global sequence.
    const a = await submit(h, "mission-061s-gap-a", [task("t1")]);
    const b = await submit(h, "mission-061s-gap-b", [task("t1")]);
    await h.service.engine.advance({ missionId: a, limit: 3 });
    await h.service.engine.advance({ missionId: b, limit: 3 });

    const gaps = (missionId) => {
      const seqs = rows(h.db, missionId).map((event) => event.seq);
      return seqs.some((seq, index) => index > 0 && seq - seqs[index - 1] > 1);
    };
    assert.ok(gaps(a) || gaps(b), "the fixture must contain a global gap");
    assert.equal((await verdict(h, a)).ok, true);
    assert.equal((await verdict(h, b)).ok, true);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("advancing a corrupted mission cannot repair or upgrade its verdict", async () => {
  const h = await harness();
  try {
    const { missionId } = await completed(h, "mission-061s-replay");
    const moved = rows(h.db, missionId).find((event) => event.type === "task.verified" && event.payload.taskId === "t1");
    h.db.prepare("UPDATE habitat_ax_mission_events SET seq = ? WHERE mission_id = ? AND seq = ?").run(nextSeq(h.db, missionId), missionId, moved.seq);
    const before = await verdict(h, missionId);
    assert.equal(before.ok, false);

    const countBefore = rows(h.db, missionId).length;
    await h.service.engine.advance({ missionId, limit: 6 });
    await h.service.engine.advance({ missionId, limit: 6 });
    const after = await verdict(h, missionId);

    assert.equal(rows(h.db, missionId).length, countBefore, "replay must not append laundering events");
    assert.equal(after.ok, false);
    assert.equal(after.code, before.code);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});