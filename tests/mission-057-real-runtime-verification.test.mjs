import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { createWorkerExecutors, EXECUTOR_ADAPTERS } from "../worker-executors.mjs";
import { createMissionExecutors } from "../mission-pipeline.mjs";
import { createMissionEngine, selectVerifier } from "../ax-mission-engine.mjs";
import { PRODUCTION_HOSTS, resolveOrigin } from "../scripts/staging-first-mission.mjs";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";

/**
 * Mission 057 — the real runtime composition, not a fixture.
 *
 * Every runtime object here is the production constructor: `createWorkforceRuntime` builds the durable
 * workforce, registers its default agents, then creates the mission service with
 * `createMissionService`, which registers the mission adapters and worker agents and mounts
 * `createMissionExecutors`. The repository work is done by the real worker kit reading this checkout.
 * No executor, verifier or adapter is stubbed; the only test-supplied pieces are the SQLite query shim
 * (the same shape the D1 repository expects) and the clock.
 */

const NOW = Date.parse("2026-12-07T20:00:00.000Z");
const now = () => new Date(NOW).toISOString();
const quiet = { error() {}, warn() {}, log() {} };
const CREDENTIALS = { CLOUDFLARE_ACCOUNT_ID: "acct", HABITAT_D1_DATABASE_ID: "db", HABITAT_D1_API_TOKEN: "token" };
const ROOT = process.cwd();

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

async function preparedDatabase(file) {
  const db = new DatabaseSync(file);
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  // Migration 0011 is the operator-applied prerequisite for the mission service.
  await createMissionRepository({ query, now }).initialize();
  applyMissionTransitionMigration(db);
  return { db, query };
}

async function realRuntime() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mission-057-"));
  const file = path.join(dir, "runtime.sqlite");
  const { db, query } = await preparedDatabase(file);
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", HABITAT_REPO_ROOT: ROOT, ...CREDENTIALS },
    query,
    rootDir: ROOT,
    artifactsDir: path.join(dir, "artifacts"),
    now,
    log: quiet
  });
  const status = await runtime.initialize();
  return { dir, file, db, query, runtime, status, service: runtime.missionService(), workforce: runtime.workforce() };
}

function task(id, title, requires, extra = {}) {
  return { id, title, requires, dependsOn: [], criteria: [0], ...extra };
}

test("the real runtime registers a mounted, independent verifier next to the implementer", async () => {
  const h = await realRuntime();
  try {
    assert.equal(h.status.enabled, true, JSON.stringify(h.status));
    assert.equal(h.status.initialized, true, JSON.stringify(h.status));
    assert.equal(h.runtime.missionStatus().ready, true, h.runtime.missionStatus().error || "");
    assert.equal(h.status.counts.agents, 9, "two default agents plus the seven mission workers");
    const agents = h.workforce.agents();
    const byId = new Map(agents.map((agent) => [agent.id, agent]));

    const implementer = byId.get("worker-engineering");
    const verifier = byId.get("worker-verifier");
    assert.ok(implementer, "the runtime must register the read-only engineering worker");
    assert.ok(verifier, "the runtime must register a verifier agent, not only the plan-only pair");
    assert.equal(implementer.adapterId, "eng.repo");
    assert.equal(verifier.adapterId, "verifier.recompute");
    assert.ok(verifier.capabilities.includes("verification"));
    assert.notEqual(verifier.id, implementer.id);

    // The mounted map is the one the mission engine actually receives. Both adapters must be in it,
    // otherwise the agent is registered but unexecutable and verification fails closed.
    const kit = createWorkerExecutors({ rootDir: ROOT, artifactsDir: path.join(ROOT, ".scratch", "mission-057-probe") });
    const mounted = createMissionExecutors({ kit });
    assert.equal(typeof mounted["eng.repo"], "function");
    assert.equal(typeof mounted["verifier.recompute"], "function");

    // The plan-only pair is registered too, and its verification adapter is deliberately unmounted.
    const planOnlyVerifier = byId.get("verifier.workforce");
    assert.ok(planOnlyVerifier, "the default workforce verifier is still registered");
    assert.equal(planOnlyVerifier.adapterId, "habitat-verifier");
    assert.equal(mounted["habitat-verifier"], undefined);
    assert.equal(
      selectVerifier({ workforce: h.workforce, executors: mounted, verifierAgentId: "verifier.workforce", exclude: "worker-engineering" }),
      "worker-verifier",
      "selection must skip the unmounted preference and use the mounted verifier"
    );
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a mission executes, is independently verified and is durably readable", async () => {
  const h = await realRuntime();
  try {
    const submitted = await h.service.submit({
      objective: "Analyse the repository tests tree and report deterministic evidence",
      acceptanceCriteria: ["The repository tests tree is analysed and its evidence is independently recomputed"],
      tasks: [task("t1", "Analyse the repository tests tree", ["engineering"])],
      idempotencyKey: "mission-057-runtime"
    });
    assert.equal(submitted.ok, true, submitted.code);
    const missionId = submitted.missionId;

    const advanced = await h.service.engine.advance({ missionId, limit: 5 });
    assert.equal(advanced.ok, true, advanced.code);

    const mission = await h.service.get(missionId);
    assert.equal(mission.status, "completed");
    const [t1] = mission.tasks;
    assert.equal(t1.status, "completed");
    assert.equal(t1.agentId, "worker-engineering");
    assert.equal(t1.verifierAgentId, "worker-verifier");
    assert.notEqual(t1.verifierAgentId, t1.agentId);
    assert.ok(Array.isArray(t1.evidence) && t1.evidence.length > 0, "the implementer's evidence is persisted");
    assert.match(t1.evidence[0], /^eng\./);
    assert.ok(Array.isArray(t1.verificationEvidence));
    assert.ok(t1.verificationEvidence.includes("verifier:recomputed=true"));
    assert.ok(t1.verificationEvidence.includes("verifier:evidence_match=true"));
    assert.notEqual(t1.tests?.failed, undefined);
    assert.equal(Number(t1.tests.failed), 0);

    const events = await h.service.events(missionId);
    const types = events.map((event) => event.type);
    assert.ok(types.includes("task.assigned"));
    assert.ok(types.includes("task.verified"), "verification must be a durable event: " + types.join(","));
    assert.equal(types.includes("task.failed"), false);

    // Replaying advancement must not repeat completed work.
    const assignmentsBefore = h.workforce.assignments().filter((item) => item.taskId === missionId + ".t1").length;
    await h.service.engine.advance({ missionId, limit: 5 });
    const assignmentsAfter = h.workforce.assignments().filter((item) => item.taskId === missionId + ".t1").length;
    assert.equal(assignmentsAfter, assignmentsBefore);
    assert.equal((await h.service.get(missionId)).status, "completed");

    // Durable readback from a fresh connection to the same database.
    const db2 = new DatabaseSync(h.file);
    const store2 = createMissionRepository({ query: queryFrom(db2), now });
    const readback = await store2.get(missionId);
    db2.close();
    const record = readback.record || readback;
    assert.equal(record.status, "completed");
    assert.equal(record.tasks[0].verifierAgentId, "worker-verifier");
    assert.deepEqual(record.tasks[0].evidence, t1.evidence);
    assert.deepEqual(record.tasks[0].verificationEvidence, t1.verificationEvidence);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a contradiction from the real verifier cannot produce a completed mission", async () => {
  const h = await realRuntime();
  const failing = path.join(ROOT, "tests", "fixtures", "mission-057-failing-probe.test.mjs");
  await writeFile(failing, "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\ntest(\"mission 057 deliberate failure\", () => { assert.equal(1 + 1, 3); });\n", "utf8");
  try {
    const submitted = await h.service.submit({
      objective: "Prove a failing suite is reproduced by verification and never reported complete",
      acceptanceCriteria: ["The failing suite is executed and independently reproduced"],
      tasks: [
        task("t1", "Analyse the repository tests tree", ["engineering"]),
        task("t2", "Run tests/fixtures/mission-057-failing-probe.test.mjs", ["testing"], { dependsOn: ["t1"] })
      ],
      idempotencyKey: "mission-057-contradiction"
    });
    assert.equal(submitted.ok, true, submitted.code);
    await h.service.engine.advance({ missionId: submitted.missionId, limit: 5 });
    const mission = await h.service.get(submitted.missionId);
    const [first, second] = mission.tasks;

    assert.equal(first.status, "completed");
    assert.equal(second.status, "failed");
    assert.notEqual(mission.status, "completed");
    assert.notEqual(mission.status, "verified");
    const detail = JSON.stringify(second.verificationEvidence || []) + JSON.stringify(second.evidence || []);
    assert.match(detail, /verifier:(implementation_status=failed|reproduced=true)/, detail);
    assert.equal((await h.service.events(submitted.missionId)).some((event) => event.type === "task.failed"), true);
  } finally {
    await rm(failing, { force: true });
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a timeout leaves the task incomplete and recoverable, and capacity is refused then released", async () => {
  const h = await realRuntime();
  try {
    const submitted = await h.service.submit({
      objective: "Analyse the repository tests tree after a deadline",
      acceptanceCriteria: ["The repository tests tree is analysed"],
      tasks: [task("t1", "Analyse the repository tests tree", ["engineering"])],
      idempotencyKey: "mission-057-timeout"
    });
    const stopped = await h.service.engine.advance({ missionId: submitted.missionId, deadlineMs: 1 });
    assert.equal(stopped.ok, false);
    assert.equal(stopped.code, "deadline_exceeded");
    const paused = await h.service.get(submitted.missionId);
    assert.notEqual(paused.status, "completed");
    assert.notEqual(paused.tasks[0].status, "completed");

    await h.service.engine.advance({ missionId: submitted.missionId, limit: 5 });
    const recovered = await h.service.get(submitted.missionId);
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.tasks[0].verifierAgentId, "worker-verifier");

    // Capacity: one slot, two tasks.
    const adapter = await h.workforce.registerAdapter({ id: "capacity.probe", kind: "coding", execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" }) });
    assert.equal(adapter.ok, true, JSON.stringify(adapter));
    const registered = await h.workforce.registerAgent({
      id: "capacity.probe",
      specialty: "capacity",
      adapterId: "capacity.probe",
      capabilities: ["engineering"],
      permissions: { allowed: ["engineering"], denied: [] },
      availability: { maxConcurrent: 1 }
    });
    assert.equal(registered.ok, true, JSON.stringify(registered));
    const first = await h.workforce.assign({ taskId: "cap-1", agentId: "capacity.probe" });
    const second = await h.workforce.assign({ taskId: "cap-2", agentId: "capacity.probe" });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.code, "agent_at_capacity");
    await h.workforce.release({ assignmentId: first.assignmentId, state: "released", reason: "capacity probe" });
    assert.equal((await h.workforce.assign({ taskId: "cap-2", agentId: "capacity.probe" })).ok, true);
  } finally {
    h.db.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a workforce with no mounted verifier fails the task instead of completing it", async () => {
  // Same production constructors, one difference: this durable workforce only registers the read-only
  // worker, so no verification agent exists at all. The engine's executor map is still the real one.
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const missionStore = createMissionRepository({ query, now });
  await missionStore.initialize();
  applyMissionTransitionMigration(db);
  const workforceRepo = createWorkforceRepository({ query, now });
  await workforceRepo.initialize();
  const workforce = createDurableWorkforce({ repository: workforceRepo, adapters: EXECUTOR_ADAPTERS, now, log: quiet });
  await workforce.hydrate();
  const registeredAdapter = await workforce.registerAdapter({ id: "eng.repo", kind: "coding", execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" }) });
  assert.equal(registeredAdapter.ok, true, JSON.stringify(registeredAdapter));
  const registeredAgent = await workforce.registerAgent({
    id: "worker-engineering",
    specialty: "engineering",
    adapterId: "eng.repo",
    capabilities: ["engineering"],
    permissions: { allowed: ["engineering"], denied: [] },
    availability: { maxConcurrent: 2 }
  });
  assert.equal(registeredAgent.ok, true, JSON.stringify(registeredAgent));
  assert.equal(workforce.agents().length, 1, JSON.stringify(workforce.agents()));
  const kit = createWorkerExecutors({ rootDir: ROOT, artifactsDir: path.join(ROOT, ".scratch", "mission-057-no-verifier") });
  const engine = createMissionEngine({
    controls: runningControls(), store: missionStore, workforce, executors: createMissionExecutors({ kit }), now, log: quiet });
  try {
    const intake = await engine.intake({
      objective: "Analyse the repository tests tree without a verifier",
      acceptanceCriteria: ["The tree is analysed"],
      tasks: [task("t1", "Analyse the repository tests tree", ["engineering"])]
    });
    assert.equal(intake.ok, true, intake.code);
    await engine.advance({ missionId: intake.missionId, limit: 5 });
    const mission = (await engine.get(intake.missionId)).record;
    assert.ok(["failed", "blocked"].includes(mission.status), mission.status);
    assert.equal(mission.tasks[0].status, "failed", JSON.stringify({ status: mission.status, task: mission.tasks[0] }));
    assert.equal(mission.tasks[0].error, "no_independent_verifier");
    const events = await engine.events(intake.missionId);
    assert.ok(events.some((event) => event.type === "task.failed" && event.code === "no_independent_verifier"));
    // A failed task must not hold its worker slot for every later mission.
    const leaked = workforce.assignments().filter((item) => item.state === "active" && item.taskId.endsWith(".t1"));
    assert.deepEqual(leaked, []);
  } finally {
    db.close();
  }
});

test("the staging driver still refuses every production host", () => {
  for (const host of PRODUCTION_HOSTS) {
    assert.deepEqual(resolveOrigin("https://" + host), { ok: false, code: "refuses_production" });
  }
  assert.equal(resolveOrigin("https://habitat-staging-e3ie.onrender.com").ok, true);
});
