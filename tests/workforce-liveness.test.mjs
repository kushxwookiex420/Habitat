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
import {
  createWorkforceV1Repository,
  WORKFORCE_V1_MIGRATION
} from "../d1-workforce-v1-repository.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const CREDENTIALS = {
  CLOUDFLARE_ACCOUNT_ID: "acct",
  HABITAT_D1_DATABASE_ID: "db",
  HABITAT_D1_API_TOKEN: "token"
};

function queryFrom(db, failure = null) {
  return async (sql, params = []) => {
    if (failure?.workerWrites && /INSERT INTO habitat_ax_workforce_workers/i.test(sql)) {
      throw new Error("D1 worker heartbeat write unavailable");
    }
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    if (/\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
}

function clock(start = "2026-12-08T02:10:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => ms,
    iso: () => new Date(ms).toISOString(),
    advance: (delta) => { ms += delta; }
  };
}

function realClock() {
  return {
    now: () => Date.now(),
    iso: () => new Date().toISOString(),
    advance: () => {}
  };
}

async function waitFor(predicate, timeoutMs = 2_500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

async function preparedDatabase({ tick = clock(), failure = null, db = null } = {}) {
  const database = db || new DatabaseSync(":memory:");
  const query = queryFrom(database, failure);
  await createWorkforceRepository({ query, now: tick.iso }).initialize();
  await createMissionRepository({ query, now: tick.iso }).initialize();
  applyMissionTransitionMigration(database);
  await createWorkforceV1Repository({ query, now: tick.iso }).initialize();
  return { db: database, query };
}

async function harness({ tick = clock(), intervalMs = 60_000, db = null, failure = null } = {}) {
  const prepared = await preparedDatabase({ tick, db, failure });
  const artifactsDir = await mkdtemp(path.join(os.tmpdir(), "habitat-liveness-"));
  const runtime = createWorkforceRuntime({
    controls: runningControls(),
    env: { HABITAT_WORKFORCE_ENABLED: "true", ...CREDENTIALS },
    query: prepared.query,
    now: tick.iso,
    workerHeartbeatIntervalMs: intervalMs,
    artifactsDir,
    log: quiet
  });
  const status = await runtime.initialize();
  return {
    ...prepared,
    tick,
    runtime,
    status,
    failure: failure || { workerWrites: false },
    async close({ keepDb = false } = {}) {
      runtime.shutdown();
      await rm(artifactsDir, { recursive: true, force: true });
      if (!keepDb) prepared.db.close();
    }
  };
}

test("Mission 067: a boot-time heartbeat becomes stale, and the runtime refresh restores lease eligibility", async () => {
  const h = await harness();
  try {
    const leases = h.runtime.workforceV1();
    assert.equal(h.status.state, "initialized", JSON.stringify(h.status));
    assert.equal(WORKFORCE_V1_MIGRATION, "0018_ax_workforce_v1");

    const identity = await leases.worker("worker-engineering");
    assert.equal(identity.ok, true, JSON.stringify(identity));
    assert.equal(identity.worker.specialty, "engineering");
    assert.ok(identity.worker.capabilities.includes("engineering"));
    assert.equal(identity.worker.heartbeatAt, h.tick.iso(), "registration persisted the real boot heartbeat");
    assert.equal(identity.worker.health.status, "healthy");

    // This is the Mission 067 timing: the process booted, then sat idle for longer than stalledAfterMs.
    h.tick.advance(121_000);
    const stale = await leases.worker("worker-engineering");
    assert.equal(stale.worker.health.status, "stalled");

    const refused = await leases.acquire({
      missionId: "msn_068.t1",
      taskId: "msn_068.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "worker_stalled");

    const beat = await h.runtime.heartbeatWorkers();
    assert.equal(beat.ok, true, JSON.stringify(beat));
    assert.ok(beat.beaten >= 9, "every registered worker receives a durable heartbeat");
    assert.equal((await leases.worker("worker-engineering")).worker.health.status, "healthy");

    const acquired = await leases.acquire({
      missionId: "msn_068.t1",
      taskId: "msn_068.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(acquired.ok, true, JSON.stringify(acquired));
    const renewed = await leases.renew({ leaseId: acquired.leaseId, workerId: "worker-engineering" });
    assert.equal(renewed.ok, true, JSON.stringify(renewed));
    assert.equal(h.runtime.workforce().assignments().length, 0, "liveness does not create or move an assignment");
  } finally {
    await h.close();
  }
});

test("the runtime heartbeat loop refreshes persisted liveness without a caller", async () => {
  const h = await harness({ tick: realClock(), intervalMs: 1_000 });
  try {
    const leases = h.runtime.workforceV1();
    assert.equal(h.status.leases.liveness.timerRunning, true);
    const first = await leases.worker("worker-engineering");
    const firstBeatAt = first.worker.heartbeatAt;

    const beat = await waitFor(() => h.runtime.status().leases.liveness.beats >= 18, 2_500);
    assert.equal(beat, true, "the timer must produce another durable beat");

    const second = await leases.worker("worker-engineering");
    assert.notEqual(second.worker.heartbeatAt, firstBeatAt, "the persisted heartbeat was refreshed");
    assert.equal(second.worker.health.status, "healthy");
  } finally {
    await h.close();
  }
});

test("shutdown stops future heartbeat writes and is idempotent", async () => {
  const h = await harness({ tick: realClock(), intervalMs: 1_000 });
  try {
    const before = h.runtime.status().leases.liveness.beats;
    h.runtime.shutdown();
    h.runtime.shutdown();
    assert.equal(h.runtime.status().leases.liveness.timerRunning, false);
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.equal(h.runtime.status().leases.liveness.beats, before, "no beat runs after shutdown");
  } finally {
    await h.close();
  }
});

test("a missing heartbeat is ineligible until the runtime persists one", async () => {
  const h = await harness();
  try {
    const repository = createWorkforceV1Repository({ query: h.query, now: h.tick.iso });
    const current = await repository.getWorker("worker-engineering");
    await repository.saveWorker({ ...current, heartbeatAt: null });

    const leases = h.runtime.workforceV1();
    assert.equal((await leases.worker("worker-engineering")).worker.health.status, "never_heartbeat");
    const refused = await leases.acquire({
      missionId: "msn_missing.t1",
      taskId: "msn_missing.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.code, "worker_stalled");

    const repaired = await h.runtime.heartbeatWorkers();
    assert.equal(repaired.ok, true, JSON.stringify(repaired));
    assert.equal((await repository.getWorker("worker-engineering")).heartbeatAt, h.tick.iso());
    const acquired = await leases.acquire({
      missionId: "msn_missing.t1",
      taskId: "msn_missing.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(acquired.ok, true, JSON.stringify(acquired));
  } finally {
    await h.close();
  }
});

test("failed heartbeat persistence is reported, leaves health stale, and is retried", async () => {
  const failure = { workerWrites: false };
  const h = await harness({ failure });
  try {
    const leases = h.runtime.workforceV1();
    const before = await leases.worker("worker-engineering");
    h.tick.advance(121_000);
    failure.workerWrites = true;

    const failed = await h.runtime.heartbeatWorkers();
    assert.equal(failed.ok, false);
    assert.ok(failed.failed.length >= 9);
    const unchanged = await leases.worker("worker-engineering");
    assert.equal(unchanged.worker.heartbeatAt, before.worker.heartbeatAt, "a failed write never becomes a heartbeat");
    assert.equal(unchanged.worker.health.status, "stalled");
    assert.match(h.runtime.status().leases.liveness.lastError, /worker_heartbeat_failed/);

    const refused = await leases.acquire({
      missionId: "msn_persist.t1",
      taskId: "msn_persist.t1",
      workerId: "worker-engineering",
      requires: ["engineering"]
    });
    assert.equal(refused.code, "worker_stalled");

    failure.workerWrites = false;
    const recovered = await h.runtime.heartbeatWorkers();
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal((await leases.worker("worker-engineering")).worker.health.status, "healthy");
  } finally {
    await h.close();
  }
});

test("restart re-registers a durable worker and restores eligibility without editing a health field", async () => {
  const tick = clock();
  const first = await harness({ tick });
  try {
    const leases = first.runtime.workforceV1();
    tick.advance(600_000);
    assert.equal((await leases.worker("worker-engineering")).worker.health.status, "stalled");
    await first.close({ keepDb: true });

    const second = await harness({ tick, db: first.db });
    try {
      const restarted = second.runtime.workforceV1();
      const identity = await restarted.worker("worker-engineering");
      assert.equal(identity.worker.heartbeatAt, tick.iso(), "the restarted runtime registered itself at the current time");
      assert.equal(identity.worker.health.status, "healthy");
      const acquired = await restarted.acquire({
        missionId: "msn_restart.t1",
        taskId: "msn_restart.t1",
        workerId: "worker-engineering",
        requires: ["engineering"]
      });
      assert.equal(acquired.ok, true, JSON.stringify(acquired));
      assert.equal(second.runtime.workforce().assignments().length, 0);
    } finally {
      await second.close({ keepDb: true });
    }
  } finally {
    await first.close().catch(() => {});
  }
});
