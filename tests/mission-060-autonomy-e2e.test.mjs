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
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { auditFromDatabase } from "../scripts/durable-mission-evidence.mjs";

/**
 * Mission 060 — end-to-end autonomy readiness.
 *
 * The only test-supplied pieces are the SQLite query shim, the clock, and the copied repository tree
 * (so the evidence digest is stable when the suite runs concurrently). The runtime, workforce, lease
 * layer, mission engine, worker adapters, verifier and artifact store are the production constructors.
 */

const NOW = Date.parse("2026-12-07T21:00:00.000Z");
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

async function harness({ withLeases = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-060-"));
  const root = path.join(dir, "repo");
  // The engineering and verifier adapters read the repository. Copying tests/ keeps the digest stable
  // while the full suite runs other test files that add fixtures concurrently.
  await cp(path.join(process.cwd(), "tests"), path.join(root, "tests"), { recursive: true });
  const file = path.join(dir, "runtime.sqlite");
  const db = new DatabaseSync(file);
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now: () => new Date(NOW).toISOString() }).initialize();
  await createMissionRepository({ query, now: () => new Date(NOW).toISOString() }).initialize();
  applyMissionTransitionMigration(db);
  if (withLeases) await createWorkforceV1Repository({ query, now: () => new Date(NOW).toISOString() }).initialize();

  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", HABITAT_REPO_ROOT: root, ...CREDENTIALS },
    query,
    rootDir: root,
    artifactsDir: path.join(dir, "artifacts"),
    now: () => new Date(NOW).toISOString(),
    log: quiet
  });
  const status = await runtime.initialize();
  return { dir, root, file, db, query, runtime, status, service: runtime.missionService(), workforce: runtime.workforce(), leases: runtime.workforceV1() };
}

function eventsFor(db, missionId) {
  return db.prepare("SELECT seq, type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(missionId)
    .map((row) => ({ seq: Number(row.seq), type: row.type, payload: JSON.parse(row.payload_json || "{}") }));
}

async function submit(h, key, tasks = [task("t1", "Analyse the repository tests tree", ["engineering"])]) {
  return h.service.submit({
    objective: "Analyse the repository tests tree and report deterministic evidence",
    acceptanceCriteria: ["The repository tests tree is analysed and its evidence is independently recomputed"],
    tasks,
    idempotencyKey: key
  });
}

test("real runtime: durable admission, leases, independent verification and fresh readback", async () => {
  const h = await harness();
  try {
    assert.equal(h.status.leases.ready, true, "the runtime must mount the durable lease layer");
    assert.equal(h.leases !== null, true);
    const leaseWorkers = h.db.prepare("SELECT worker_id FROM habitat_ax_workforce_workers").all().map((row) => row.worker_id);
    assert.ok(leaseWorkers.includes("worker-engineering"), "mission workers must also be lease identities: " + leaseWorkers.join(","));
    assert.ok(leaseWorkers.includes("worker-verifier"));

    const first = await submit(h, "mission-060-e2e");
    assert.equal(first.ok, true, first.code);
    const duplicate = await submit(h, "mission-060-e2e");
    assert.equal(duplicate.missionId, first.missionId, "duplicate submission must not create a second mission");

    const queued = h.db.prepare("SELECT id FROM habitat_ax_missions WHERE status = ?").all("planned");
    assert.equal(queued.some((mission) => mission.id === first.missionId), true, "the mission is discoverable in the durable queue");

    const advanced = await h.service.engine.advance({ missionId: first.missionId, limit: 5 });
    assert.equal(advanced.ok, true, JSON.stringify(advanced));
    assert.equal(advanced.leaseRecovery?.ok, true);

    const mission = await h.service.get(first.missionId);
    assert.equal(mission.status, "completed");
    const [t1] = mission.tasks;
    assert.equal(t1.agentId, "worker-engineering");
    assert.equal(t1.verifierAgentId, "worker-verifier");
    assert.notEqual(t1.verifierAgentId, t1.agentId);
    assert.ok(t1.evidence.some((item) => /^eng\.tree_sha256=/.test(item)), "implementer evidence carries the tree digest");
    assert.ok(t1.verificationEvidence.includes("verifier:recomputed=true"));
    assert.ok(t1.verificationEvidence.includes("verifier:evidence_match=true"));
    assert.equal(Number(t1.tests.failed), 0);

    const leases = h.db.prepare("SELECT task_id, worker_id, state FROM habitat_ax_workforce_leases WHERE mission_id = ?").all(first.missionId);
    assert.ok(leases.length >= 1, "execution must be guarded by a durable lease");
    assert.ok(leases.every((lease) => lease.worker_id === "worker-engineering"));
    assert.ok(leases.every((lease) => lease.state === "completed"));

    const events = eventsFor(h.db, first.missionId);
    assert.deepEqual(events.map((event) => event.type), [
      "mission.planned", "mission.resumed", "mission.run", "task.assigned", "task.lease_acquired",
      "task.verified", "mission.completed"
    ]);
    assert.equal(new Set(events.map((event) => event.seq)).size, events.length);

    // A genuinely new connection re-reads the mission, task, evidence and events.
    const fresh = new DatabaseSync(h.file);
    const store2 = createMissionRepository({ query: queryFrom(fresh), now: () => new Date(NOW).toISOString() });
    const readback = (await store2.get(first.missionId)).record;
    const freshEvents = fresh.prepare("SELECT type FROM habitat_ax_mission_events WHERE mission_id = ? ORDER BY seq").all(first.missionId);
    fresh.close();
    assert.equal(readback.status, "completed");
    assert.deepEqual(readback.tasks[0].evidence, t1.evidence);
    assert.deepEqual(readback.tasks[0].verificationEvidence, t1.verificationEvidence);
    assert.equal(freshEvents.length, events.length);

    const audit = await auditFromDatabase({ dbPath: h.file, missionId: first.missionId, rootDir: h.root, now: () => new Date(NOW).toISOString() });
    assert.equal(audit.ok, true, audit.reason + " " + (audit.code || ""));
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("replay and concurrent advancement do not duplicate work or completion", async () => {
  const h = await harness();
  try {
    const submitted = await submit(h, "mission-060-replay");
    assert.equal(submitted.ok, true, submitted.code);
    const missionId = submitted.missionId;

    const [a, b] = await Promise.allSettled([
      h.service.engine.advance({ missionId, limit: 5 }),
      h.service.engine.advance({ missionId, limit: 5 })
    ]);
    assert.ok([a, b].some((result) => result.status === "fulfilled" && result.value.ok), JSON.stringify([a, b]));
    // A contender that loses the race may leave the mission blocked (CAS/lease refusal) rather than
    // corrupting it. A later advance is allowed to settle it; it may not duplicate the work.
    if ((await h.service.get(missionId)).status !== "completed") {
      await h.service.engine.advance({ missionId, limit: 5 });
    }
    assert.equal((await h.service.get(missionId)).status, "completed");

    const eventsBefore = eventsFor(h.db, missionId);
    const completions = eventsBefore.filter((event) => event.type === "mission.completed");
    assert.equal(completions.length, 1, "completion is durable and single");
    const assignments = h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_leases WHERE mission_id = ?").get(missionId).total;
    assert.equal(Number(assignments), 1, "concurrent advancement cannot lease the task twice");

    await h.service.engine.advance({ missionId, limit: 5 });
    await h.service.engine.advance({ missionId, limit: 5 });
    const eventsAfter = eventsFor(h.db, missionId);
    assert.equal(eventsAfter.filter((event) => event.type === "mission.completed").length, 1);
    assert.equal(eventsAfter.filter((event) => event.type === "task.verified").length, 1);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_workforce_leases WHERE mission_id = ?").get(missionId).total, assignments);
    assert.deepEqual(eventsAfter.map((event) => event.seq), eventsBefore.map((event) => event.seq).slice(0, eventsAfter.length));
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("an expired lease is recovered, then the task executes once and is verified", async () => {
  const h = await harness();
  try {
    const submitted = await submit(h, "mission-060-expired-lease");
    assert.equal(submitted.ok, true, submitted.code);
    const missionId = submitted.missionId;
    const taskKey = missionId + ".t1";

    // A process that died after acquiring a lease leaves this exact durable shape behind.
    const acquired = await h.leases.acquire({
      taskId: taskKey,
      missionId,
      workerId: "worker-engineering",
      requires: ["engineering"],
      attempt: 1
    });
    assert.equal(acquired.ok, true, acquired.code);
    h.db.prepare("UPDATE habitat_ax_workforce_leases SET expires_at = ? WHERE lease_id = ?")
      .run(new Date(NOW - 120_000).toISOString(), acquired.leaseId);

    const advanced = await h.service.engine.advance({ missionId, limit: 5 });
    assert.equal(advanced.ok, true, JSON.stringify(advanced));
    assert.ok(Number(advanced.leaseRecovery.expired) >= 1, JSON.stringify(advanced.leaseRecovery));

    const mission = await h.service.get(missionId);
    assert.equal(mission.status, "completed", "recovery must finish the work, not strand it");
    assert.equal(mission.tasks[0].verifierAgentId, "worker-verifier");

    const states = h.db.prepare("SELECT state FROM habitat_ax_workforce_leases WHERE mission_id = ? ORDER BY acquired_at, lease_id").all(missionId).map((row) => row.state);
    assert.ok(states.includes("expired"), states.join(","));
    assert.ok(states.includes("completed"), states.join(","));
    const verified = eventsFor(h.db, missionId).filter((event) => event.type === "task.verified");
    assert.equal(verified.length, 1, "recovered work is verified exactly once");
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("duplicate event delivery is detected instead of being trusted", async () => {
  const h = await harness();
  try {
    const submitted = await submit(h, "mission-060-duplicate-event");
    assert.equal(submitted.ok, true, submitted.code);
    await h.service.engine.advance({ missionId: submitted.missionId, limit: 5 });
    assert.equal((await h.service.get(submitted.missionId)).status, "completed");

    const event = h.db.prepare("SELECT type, payload_json FROM habitat_ax_mission_events WHERE mission_id = ? AND type = 'task.verified'").get(submitted.missionId);
    h.db.prepare("INSERT INTO habitat_ax_mission_events (mission_id, type, payload_json, at) VALUES (?, ?, ?, ?)")
      .run(submitted.missionId, event.type, event.payload_json, new Date(NOW).toISOString());

    const audit = await auditFromDatabase({ dbPath: h.file, missionId: submitted.missionId, rootDir: h.root, now: () => new Date(NOW).toISOString() });
    assert.equal(audit.ok, false);
    assert.equal(audit.code, "event_duplicate");
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a capability no mounted adapter can serve blocks admission instead of inventing a plan", async () => {
  const h = await harness();
  try {
    const refused = await h.service.submit({
      objective: "Prove an unavailable capability fails closed",
      acceptanceCriteria: ["No worker claims the capability and no adapter mounts it"],
      tasks: [task("t1", "Do work no worker can do", ["teleportation"])],
      idempotencyKey: "mission-060-missing-capability"
    });
    if (refused.ok) {
      await h.service.engine.advance({ missionId: refused.missionId, limit: 5 });
      const mission = await h.service.get(refused.missionId);
      assert.notEqual(mission.status, "completed");
      assert.notEqual(mission.tasks[0].status, "completed");
      const detail = JSON.stringify(mission.tasks[0]);
      assert.match(detail, /capability|worker_unavailable|no_worker|teleportation/);
      const events = eventsFor(h.db, refused.missionId).map((event) => event.type);
      assert.equal(events.includes("task.verified"), false);
      assert.equal(events.includes("mission.completed"), false);
    } else {
      assert.match(String(refused.code), /capability|plan|worker/);
      assert.equal(h.db.prepare("SELECT COUNT(*) AS total FROM habitat_ax_missions").get().total, 0);
    }
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("without the lease schema the runtime reports the gap rather than claiming enforcement", async () => {
  const h = await harness({ withLeases: false });
  try {
    assert.equal(h.status.leases.ready, false);
    assert.ok(h.status.leases.missing.length > 0);
    assert.equal(h.leases, null);
    assert.equal(h.service.status().leases, false);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});