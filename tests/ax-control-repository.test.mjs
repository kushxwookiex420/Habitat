import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  CONTROL_SCHEMA,
  createD1ControlRepository,
  createMemoryControlRepository,
  createQueryControlRepository,
  isMissingControlSchema
} from "../ax-control-repository.mjs";

function record(overrides = {}) {
  return {
    id: "global",
    state: "running",
    pausedAt: null,
    pausedBy: null,
    pauseReason: null,
    stoppedAt: null,
    stoppedBy: null,
    stopReason: null,
    limits: { maxConcurrentTasks: 1, maxQueueSize: 100 },
    scheduler: { enabled: false, intervalMs: 300000 },
    version: 1,
    updatedAt: "2026-12-06T00:00:00.000Z",
    ...overrides
  };
}

function event(key, at = "2026-12-06T00:00:01.000Z") {
  return {
    eventId: "ctl_" + key,
    event: "execution.paused",
    actor: "owner",
    subject: null,
    detail: "test",
    outcome: "paused",
    dedupeKey: key,
    createdAt: at
  };
}

test("memory repository round-trips the singleton and refuses a stale version", async () => {
  const repository = createMemoryControlRepository();
  assert.equal(await repository.loadSingleton(), null);

  assert.deepEqual(await repository.saveSingleton(record()), { ok: true, version: 1 });
  const loaded = await repository.loadSingleton();
  assert.equal(loaded.state, "running");
  assert.deepEqual(loaded.limits, { maxConcurrentTasks: 1, maxQueueSize: 100 });

  const conflict = await repository.saveSingleton(record({ state: "paused", version: 2 }), { expectVersion: 0 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "control_conflict");
  assert.equal((await repository.loadSingleton()).state, "running", "a failed write changed nothing");

  const ok = await repository.saveSingleton(record({ state: "paused", version: 2 }), { expectVersion: 1 });
  assert.equal(ok.ok, true);
  assert.equal((await repository.loadSingleton()).state, "paused");
});

test("memory repository dedupes events and lists newest first", async () => {
  const repository = createMemoryControlRepository();
  assert.deepEqual(await repository.appendEvent(event("a", "2026-12-06T00:00:01.000Z")), { ok: true, inserted: true, duplicate: false });
  assert.deepEqual(await repository.appendEvent(event("a")), { ok: true, inserted: false, duplicate: true });
  await repository.appendEvent(event("b", "2026-12-06T00:00:02.000Z"));

  const listed = await repository.listEvents({ limit: 10 });
  assert.equal(listed.length, 2);
  assert.equal(listed[0].dedupeKey, "b");
  assert.equal(await repository.countEvents(), 2);
  assert.equal(await repository.countEvents({ since: "2026-12-06T00:00:02.000Z" }), 1);
});

test("the query repository runs the real schema and SQL against SQLite", async () => {
  const db = new DatabaseSync(":memory:");
  const query = async (sql, params = []) => db.prepare(sql).all(...params);
  const repository = createQueryControlRepository({ query });

  assert.equal(CONTROL_SCHEMA.length, 3);
  await repository.initialize();
  await repository.initialize(); // idempotent

  assert.equal(await repository.loadSingleton(), null);
  assert.equal((await repository.saveSingleton(record())).ok, true);

  const loaded = await repository.loadSingleton();
  assert.equal(loaded.state, "running");
  assert.equal(loaded.version, 1);
  assert.deepEqual(loaded.limits, { maxConcurrentTasks: 1, maxQueueSize: 100 });

  // Unconditional upsert updates the same singleton row.
  await repository.saveSingleton(record({ state: "paused", version: 2 }));
  assert.equal((await repository.loadSingleton()).state, "paused");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_execution_control").get().n, 1);

  // Conditional write with the current version succeeds, a stale one is refused.
  const conditional = await repository.saveSingleton(record({ state: "stopped", version: 3 }), { expectVersion: 2 });
  assert.equal(conditional.ok, true);
  assert.equal((await repository.loadSingleton()).state, "stopped");
  const stale = await repository.saveSingleton(record({ state: "running", version: 9 }), { expectVersion: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "control_conflict");
  assert.equal((await repository.loadSingleton()).state, "stopped");

  const first = await repository.appendEvent(event("a", "2026-12-06T00:00:01.000Z"));
  assert.deepEqual(first, { ok: true, inserted: true, duplicate: false });
  const duplicate = await repository.appendEvent(event("a"));
  assert.deepEqual(duplicate, { ok: true, inserted: false, duplicate: true });
  await repository.appendEvent(event("b", "2026-12-06T00:00:03.000Z"));

  const listed = await repository.listEvents({ limit: 5 });
  assert.equal(listed.length, 2);
  assert.equal(listed[0].dedupe_key, "b");
  assert.equal(await repository.countEvents(), 2);
  assert.equal(await repository.countEvents({ since: "2026-12-06T00:00:02.000Z" }), 1);
});

test("a D1 repository refuses to build without credentials", () => {
  assert.throws(() => createD1ControlRepository({}), /requires Cloudflare D1 credentials/);
});

test("D1 over the HTTP API writes and reads through the documented shape", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    const { sql, params } = JSON.parse(init.body);
    if (/INSERT INTO habitat_ax_execution_control/.test(sql)) {
      return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
    }
    if (/^SELECT \* FROM habitat_ax_execution_control/.test(sql)) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: [{ results: [{ id: "global", state: params[0] === "global" ? "paused" : "running", paused_at: null, paused_by: null, pause_reason: null, stopped_at: null, stopped_by: null, stop_reason: null, limits_json: '{"maxConcurrentTasks":1}', scheduler_json: "{}", version: 2, updated_at: "2026-12-06T00:00:00.000Z" }] }]
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
  };
  const repository = createD1ControlRepository({
    accountId: "a".repeat(32),
    databaseId: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    apiToken: "t".repeat(20),
    fetchImpl
  });
  await repository.initialize();
  const loaded = await repository.loadSingleton();
  assert.equal(loaded.state, "paused");
  assert.equal(loaded.version, 2);
  assert.ok(calls.every(url => url.includes("/d1/database/")), "every call targets the D1 query endpoint");
  assert.equal(isMissingControlSchema(new Error("D1_ERROR: no such table: habitat_ax_execution_control")), true);
  assert.equal(isMissingControlSchema(new Error("network")), false);
});
