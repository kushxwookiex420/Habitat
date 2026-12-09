import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createDurableWorkforce } from "../ax-durable-workforce.mjs";
import { createMissionEngine } from "../ax-mission-engine.mjs";
import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createQueryControlRepository } from "../ax-control-repository.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const NOW = "2026-12-08T12:00:00.000Z";
const now = () => NOW;

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\\s*select/i.test(sql)) return statement.all(...params);
    const result = statement.run(...params);
    return [{ changes: Number(result.changes || 0) }];
  };
}

function makeControls(query) {
  return createExecutionControls({ repository: createQueryControlRepository({ query }), now });
}

async function makeWorkforce(query) {
  const repository = createWorkforceRepository({ query, now });
  await repository.initialize();
  const workforce = createDurableWorkforce({
    repository,
    adapters: [
      { id: "coder-adapter", kind: "coding", execute: async () => ({ ok: true }), health: async () => ({ status: "healthy" }) },
      { id: "verifier-adapter", kind: "verification", execute: async () => ({ ok: true }) }
    ],
    now,
    log: quiet
  });
  await workforce.hydrate();
  await workforce.registerAgent({
    id: "coder.one", name: "Coder", specialty: "coding", adapterId: "coder-adapter",
    capabilities: ["coding", "tests"], permissions: { allowed: ["coding", "tests"], denied: ["deploy"] },
    availability: { maxConcurrent: 2 }
  });
  await workforce.registerAgent({
    id: "verifier.one", name: "Verifier", specialty: "verification", adapterId: "verifier-adapter",
    capabilities: ["verification"], permissions: { allowed: ["verification"], denied: [] },
    availability: { maxConcurrent: 2 }
  });
  return workforce;
}

const EXECUTORS = {
  "coder-adapter": async ({ task }) => ({
    result: {
      status: "completed",
      evidence: ["evidence for " + task.id],
      changedFiles: ["src/" + task.id + ".mjs"],
      tests: { ran: 1, passed: 1, failed: 0 },
      costCents: null
    }
  }),
  "verifier-adapter": async () => ({ ok: true, evidence: ["independent verification"], tests: { ran: 1, passed: 1, failed: 0 } })
};

test("missing, throwing and malformed controls fail closed before any durable mission work", async () => {
  const hostile = [
    { controls: null, code: "control_unavailable" },
    { controls: { async snapshot() { throw new Error("database unavailable"); } }, code: "control_unavailable" },
    { controls: { async snapshot() { return { ok: false, code: "control_uninitialized" }; } }, code: "control_uninitialized" },
    { controls: { async snapshot() { return { state: "running" }; } }, code: "control_unavailable" },
    { controls: { async snapshot() { return { ok: true, state: "maintenance" }; } }, code: "control_state_unknown" }
  ];
  for (const item of hostile) {
    const db = new DatabaseSync(":memory:");
    const query = queryFrom(db);
    const repository = createMissionRepository({ query, now });
    await repository.initialize();
    const calls = { get: 0, list: 0, save: 0, events: 0, recover: 0, assign: 0 };
    const store = {
      async get(...args) { calls.get += 1; return repository.get(...args); },
      async list(...args) { calls.list += 1; return repository.list(...args); },
      async save(...args) { calls.save += 1; return repository.save(...args); },
      async appendEvent(...args) { calls.events += 1; return repository.appendEvent(...args); }
    };
    const workforce = { async assign() { calls.assign += 1; return { ok: false }; } };
    const leases = { async recover() { calls.recover += 1; return { ok: true }; } };
    const engine = createMissionEngine({ store, workforce, controls: item.controls, leases, now, log: quiet });
    const advanced = await engine.advance();
    assert.equal(advanced.code, item.code);
    const executed = await engine.execute("must-not-be-read");
    assert.equal(executed.code, item.code);
    assert.deepEqual(calls, { get: 0, list: 0, save: 0, events: 0, recover: 0, assign: 0 });
    db.close();
  }
});

test("advance and execute refuse before mission reads, lease recovery, events or writes when controls are uninitialized", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const controls = makeControls(query);
  await controls.initialize();
  const calls = { get: 0, list: 0, save: 0, events: 0, recover: 0, assign: 0 };
  const store = {
    async get() { calls.get += 1; return null; },
    async list() { calls.list += 1; return []; },
    async save() { calls.save += 1; return { ok: true }; },
    async appendEvent() { calls.events += 1; return { ok: true, durable: true }; }
  };
  const workforce = { async assign() { calls.assign += 1; return { ok: false }; } };
  const leases = { async recover() { calls.recover += 1; return { ok: true }; } };
  const engine = createMissionEngine({ store, workforce, controls, leases, now, log: quiet });

  const advance = await engine.advance();
  assert.equal(advance.ok, false);
  assert.equal(advance.code, "control_uninitialized");
  const execute = await engine.execute("mission-never-read");
  assert.equal(execute.ok, false);
  assert.equal(execute.code, "control_uninitialized");
  assert.deepEqual(calls, { get: 0, list: 0, save: 0, events: 0, recover: 0, assign: 0 });
  db.close();
});

test("advance and execute refuse before downstream work while owner controls are paused or stopped", async () => {
  for (const terminal of ["paused", "stopped"]) {
    const db = new DatabaseSync(":memory:");
    const query = queryFrom(db);
    const controls = makeControls(query);
    await controls.initialize();
    await controls.resume({ by: "test-owner" });
    if (terminal === "paused") await controls.pause({ by: "test-owner", reason: "test" });
    else await controls.emergencyStop({ by: "test-owner", reason: "test" });

    const calls = { get: 0, list: 0, save: 0, events: 0, recover: 0, assign: 0 };
    const store = {
      async get() { calls.get += 1; return null; },
      async list() { calls.list += 1; return []; },
      async save() { calls.save += 1; return { ok: true }; },
      async appendEvent() { calls.events += 1; return { ok: true, durable: true }; }
    };
    const workforce = { async assign() { calls.assign += 1; return { ok: false }; } };
    const leases = { async recover() { calls.recover += 1; return { ok: true }; } };
    const engine = createMissionEngine({ store, workforce, controls, leases, now, log: quiet });

    const advance = await engine.advance();
    assert.equal(advance.ok, false);
    assert.equal(advance.code, terminal);
    const execute = await engine.execute("mission-never-read");
    assert.equal(execute.ok, false);
    assert.equal(execute.code, terminal);
    assert.deepEqual(calls, { get: 0, list: 0, save: 0, events: 0, recover: 0, assign: 0 });
    db.close();
  }
});

test("workforce runtime passes the exact shared controls object into its mission service engine", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now }).initialize();
  await createMissionRepository({ query, now }).initialize();
  await createWorkforceV1Repository({ query, now }).initialize();
  let snapshots = 0;
  const controls = { async snapshot() { snapshots += 1; return { ok: true, state: "paused" }; } };
  const runtime = createWorkforceRuntime({
    controls,
    env: {
      HABITAT_WORKFORCE_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "test-account",
      HABITAT_D1_DATABASE_ID: "test-database",
      HABITAT_D1_API_TOKEN: "test-token"
    },
    query,
    now,
    log: quiet
  });
  const initialized = await runtime.initialize();
  assert.equal(initialized.state, "initialized");
  const service = runtime.missionService();
  assert.ok(service?.engine, "the shared mission service is mounted");
  const result = await service.engine.advance();
  assert.equal(result.code, "paused");
  assert.equal(snapshots, 1, "the mission engine called the injected controls instance");
  runtime.shutdown();
  db.close();
});

test("fallback mission runtime passes its injected controls object into its engine", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const store = createMissionRepository({ query, now });
  await store.initialize();
  let snapshots = 0;
  const controls = { async snapshot() { snapshots += 1; return { ok: true, state: "paused" }; } };
  const runtime = createMissionRuntime({
    controls,
    env: {
      HABITAT_MISSIONS_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "test-account",
      HABITAT_D1_DATABASE_ID: "test-database",
      HABITAT_D1_API_TOKEN: "test-token"
    },
    repository: store,
    workforce: { async assign() { throw new Error("assignment must not be reached"); } },
    query,
    now,
    log: quiet
  });
  const initialized = await runtime.initialize();
  assert.equal(initialized.state, "initialized");
  const result = await runtime.advance();
  assert.equal(result.code, "paused");
  assert.equal(snapshots, 1, "the fallback engine called the injected controls instance");
  db.close();
});

test("a pause during task one allows its result to settle but blocks task two admission", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  const controls = makeControls(query);
  await controls.initialize();
  await controls.resume({ by: "test-owner" });
  const store = createMissionRepository({ query, now });
  await store.initialize();
  const workforce = await makeWorkforce(query);
  const coderCalls = [];
  const executors = {
    ...EXECUTORS,
    "coder-adapter": async ({ task }) => {
      coderCalls.push(task.id);
      if (task.id === "t1") await controls.pause({ by: "test-owner", reason: "pause between tasks" });
      return EXECUTORS["coder-adapter"]({ task });
    }
  };
  const engine = createMissionEngine({
    store, workforce, controls, executors, verifierAgentId: "verifier.one", now, log: quiet, maxTasksPerRun: 5
  });
  const intake = await engine.intake({
    project: "habitat",
    objective: "Prove pause blocks the next task",
    acceptanceCriteria: ["Task one is verified", "Task two is verified"],
    tasks: [
      { id: "t1", title: "First task", requires: ["coding", "tests"], criteria: [0] },
      { id: "t2", title: "Second task", requires: ["coding", "tests"], dependsOn: ["t1"], criteria: [1] }
    ]
  });
  assert.equal(intake.ok, true, intake.code);

  const result = await engine.execute(intake.missionId, { maxTasks: 5, runId: "mission-079-pause-boundary" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "paused");
  assert.deepEqual(coderCalls, ["t1"]);
  const saved = (await store.get(intake.missionId)).record;
  assert.equal(saved.tasks.find(task => task.id === "t1").status, "completed");
  assert.equal(saved.tasks.find(task => task.id === "t2").status, "pending");
  assert.notEqual(saved.status, "completed");
  db.close();
});
