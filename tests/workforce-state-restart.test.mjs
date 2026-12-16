import test from "node:test";
import assert from "node:assert/strict";
import { runningControls } from "./helpers/running-controls.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const CREDENTIALS = {
  CLOUDFLARE_ACCOUNT_ID: "acct",
  HABITAT_D1_DATABASE_ID: "db",
  HABITAT_D1_API_TOKEN: "token"
};

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    if (/\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function clock(start = "2026-12-08T02:20:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => ms,
    iso: () => new Date(ms).toISOString(),
    advance: (delta) => { ms += delta; }
  };
}

async function preparedDatabase({ db = null, tick = clock() } = {}) {
  const database = db || new DatabaseSync(":memory:");
  const query = queryFrom(database);
  await createWorkforceRepository({ query, now: tick.iso }).initialize();
  await createMissionRepository({ query, now: tick.iso }).initialize();
  applyMissionTransitionMigration(database);
  await createWorkforceV1Repository({ query, now: tick.iso }).initialize();
  return { db: database, query };
}

async function harness({ db = null, tick = clock() } = {}) {
  const prepared = await preparedDatabase({ db, tick });
  const artifactsDir = await mkdtemp(path.join(os.tmpdir(), "habitat-state-"));
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query: prepared.query,
    now: tick.iso,
    workerHeartbeatIntervalMs: 60_000,
    artifactsDir,
    log: quiet
  });
  const status = await runtime.initialize();
  return {
    ...prepared,
    tick,
    runtime,
    status,
    async close({ keepDb = false } = {}) {
      runtime.shutdown();
      await rm(artifactsDir, { recursive: true, force: true });
      if (!keepDb) prepared.db.close();
    }
  };
}

async function setLeaseState(query, state, accepting) {
  const repository = createWorkforceV1Repository({ query, now: () => "2026-12-08T02:20:00.000Z" });
  const current = await repository.getWorker("worker-engineering");
  assert.ok(current, "the worker exists before its state is changed");
  await repository.saveWorker({ ...current, state, accepting });
}

async function restartWithState(state, accepting) {
  const tick = clock();
  const first = await harness({ tick });
  await setLeaseState(first.query, state, accepting);
  await first.close({ keepDb: true });
  const second = await harness({ tick, db: first.db });
  return { first, second, leases: second.runtime.workforceV1() };
}

test("an online worker survives restart as online and accepting", async () => {
  const { second, leases } = await restartWithState("online", true);
  try {
    const view = await leases.worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "online");
    assert.equal(stored.state, "online");
    assert.equal(view.worker.accepting, true);
    assert.equal(stored.accepting, true);
    assert.equal(view.worker.health.status, "healthy");
  } finally {
    await second.close();
  }
});

test("an unavailable worker remains unavailable after restart", async () => {
  const { second, leases } = await restartWithState("unavailable", true);
  try {
    const view = await leases.worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "unavailable");
    assert.equal(stored.state, "unavailable");
    assert.equal(view.worker.health.status, "unavailable");
    const refused = await leases.acquire({
      missionId: "msn_state.t1",
      taskId: "msn_state.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "worker_unavailable");
  } finally {
    await second.close();
  }
});

test("a draining worker remains draining after restart", async () => {
  const { second, leases } = await restartWithState("draining", true);
  try {
    const view = await leases.worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "draining");
    assert.equal(stored.state, "draining");
    assert.equal(view.worker.health.status, "draining");
    const refused = await leases.acquire({
      missionId: "msn_state.t1",
      taskId: "msn_state.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.code, "worker_draining");
  } finally {
    await second.close();
  }
});

test("a busy worker is not silently made online by restart", async () => {
  const { second, leases } = await restartWithState("busy", true);
  try {
    const view = await leases.worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "busy");
    assert.equal(stored.state, "busy");
    assert.equal(view.worker.health.status, "busy");
  } finally {
    await second.close();
  }
});

test("a non-accepting worker remains non-accepting after restart", async () => {
  const { second, leases } = await restartWithState("online", false);
  try {
    const view = await leases.worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "online");
    assert.equal(view.worker.accepting, false);
    assert.equal(stored.accepting, false);
    const refused = await leases.acquire({
      missionId: "msn_state.t1",
      taskId: "msn_state.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.code, "worker_not_accepting");
  } finally {
    await second.close();
  }
});

test("a durable non-accepting agent is not made accepting by restart", async () => {
  const tick = clock();
  const first = await harness({ tick });
  const replaced = await first.runtime.workforce().replaceAgent("worker-engineering", {
    availability: { accepting: false }
  });
  assert.equal(replaced.ok, true, JSON.stringify(replaced));
  await first.close({ keepDb: true });

  const second = await harness({ tick, db: first.db });
  try {
    const agent = second.runtime.workforce().agent("worker-engineering");
    assert.equal(agent.availability.accepting, false);
    const assigned = await second.runtime.workforce().assign({
      taskId: "msn_state-durable.t1",
      agentId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(assigned.ok, false);
    assert.equal(assigned.code, "agent_not_accepting");
  } finally {
    await second.close();
  }
});

test("a deregistered worker is not revived by restart", async () => {
  const tick = clock();
  const first = await harness({ tick });
  const retired = await first.runtime.workforceV1().deregisterWorker({
    id: "worker-engineering",
    reason: "state test",
    force: true,
    trusted: true
  });
  assert.equal(retired.ok, true, JSON.stringify(retired));
  await first.close({ keepDb: true });

  const second = await harness({ tick, db: first.db });
  try {
    const view = await second.runtime.workforceV1().worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "deregistered");
    assert.equal(stored.state, "deregistered");
    assert.equal(view.worker.accepting, false);
    assert.equal(stored.accepting, false);
  } finally {
    await second.close();
  }
});

test("heartbeat refresh preserves unavailable state and acceptance", async () => {
  const { second, leases } = await restartWithState("unavailable", false);
  try {
    const beat = await second.runtime.heartbeatWorkers();
    assert.equal(beat.ok, true, JSON.stringify(beat));
    const view = await leases.worker("worker-engineering");
    const persisted = createWorkforceV1Repository({ query: second.query, now: second.tick.iso });
    const stored = await persisted.getWorker("worker-engineering");
    assert.equal(view.worker.state, "unavailable");
    assert.equal(stored.state, "unavailable");
    assert.equal(view.worker.accepting, false);
    assert.equal(stored.accepting, false);
    assert.equal(view.worker.health.status, "unavailable");
  } finally {
    await second.close();
  }
});

test("an explicit readiness transition is required before an unavailable worker can lease", async () => {
  const { second, leases } = await restartWithState("unavailable", true);
  try {
    const identity = await leases.worker("worker-engineering");
    assert.equal(identity.worker.state, "unavailable");
    assert.ok(identity.worker.capabilities.includes("engineering"));

    const refused = await leases.acquire({
      missionId: "msn_ready.t1",
      taskId: "msn_ready.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.code, "worker_unavailable");

    const ready = await leases.heartbeat({ id: "worker-engineering", state: "online" });
    assert.equal(ready.ok, true, JSON.stringify(ready));
    assert.equal(ready.worker.state, "online");
    assert.equal(ready.health.status, "healthy");

    const acquired = await leases.acquire({
      missionId: "msn_ready.t1",
      taskId: "msn_ready.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(acquired.ok, true, JSON.stringify(acquired));
  } finally {
    await second.close();
  }
});

test("a failed restart registration fails closed and does not overwrite a persisted unavailable state", async () => {
  const tick = clock();
  const first = await harness({ tick });
  const repository = createWorkforceV1Repository({ query: first.query, now: first.tick.iso });
  const current = await repository.getWorker("worker-engineering");
  await repository.saveWorker({ ...current, state: "unavailable", accepting: false });
  await first.close({ keepDb: true });

  // The runtime's writes fail during restart, so it cannot prove a new healthy state.
  const prepared = { db: first.db, query: first.query };
  const artifactsDir = await mkdtemp(path.join(os.tmpdir(), "habitat-state-fail-"));
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query: async (sql, params = []) => {
      if (/INSERT INTO habitat_ax_workforce_workers/i.test(sql)) throw new Error("D1 write unavailable");
      return prepared.query(sql, params);
    },
    now: tick.iso,
    artifactsDir,
    log: quiet
  });
  const status = await runtime.initialize();
  try {
    // A failed lease write is a required-stage failure. The runtime must not report initialized, and
    // the persisted unavailable identity must remain unchanged.
    assert.equal(status.state, "initialization_failed", JSON.stringify(status));
    assert.equal(status.initialized, false);
    assert.match(status.lastError, /worker_lease_registration_failed:.*:workforce_storage_unavailable/);
    assert.equal(runtime.missionService(), null);
    const stored = await repository.getWorker("worker-engineering");
    assert.equal(stored.state, "unavailable");
    assert.equal(stored.accepting, false);
    assert.equal((await runtime.workforceV1().worker("worker-engineering")).worker.health.status, "unavailable");
  } finally {
    runtime.shutdown();
    await rm(artifactsDir, { recursive: true, force: true });
    prepared.db.close();
  }
});
