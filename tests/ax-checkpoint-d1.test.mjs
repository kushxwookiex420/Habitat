import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CheckpointConflict, assertNonProductionTarget, createD1Checkpoints } from "../ax-checkpoint-d1.mjs";

/**
 * A D1-shaped binding over local SQLite: prepare/bind/all/run with { results }. This proves the
 * adapter speaks the documented D1 surface. It is a compatibility fake, NOT a live Cloudflare test.
 */
function fakeD1() {
  const dir = mkdtempSync(join(tmpdir(), "ax-d1-"));
  const db = new DatabaseSync(join(dir, "d1.sqlite"));
  return {
    dir,
    prepare(sql) {
      const runner = (params) => {
        const statement = db.prepare(sql);
        const normalized = sql.trim().toLowerCase();
        if (normalized.startsWith("select") || normalized.startsWith("pragma")) return { results: statement.all(...params) };
        statement.run(...params);
        return { results: [], success: true };
      };
      return { bind: (...params) => ({ all: async () => runner(params), first: async () => runner(params).results[0] || null, run: async () => runner(params) }), all: async () => runner([]), run: async () => runner([]) };
    },
    close() { db.close(); rmSync(dir, { recursive: true, force: true }); }
  };
}

test("the D1 adapter writes, reads and orders checkpoints through the binding", async () => {
  const d1 = fakeD1();
  try {
    d1.prepare("CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (checkpoint_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, parent_id TEXT, owner TEXT NOT NULL, thread_state TEXT NOT NULL, step TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL)").run();
    const store = createD1Checkpoints({ d1, now: () => "2026-12-06T00:00:00.000Z" });
    const first = await store.save({ threadId: "t", checkpointId: "c1", owner: "worker-a", step: "load", state: { completed: [] } });
    const second = await store.save({ threadId: "t", checkpointId: "c2", parentId: "c1", owner: "worker-a", step: "observation", state: { completed: ["repo.read"] } });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, false);
    const latest = await store.load("t");
    assert.equal(latest.checkpointId, "c2");
    assert.equal(latest.parentId, "c1");
    assert.deepEqual(latest.state.completed, ["repo.read"]);
    const history = await store.history("t");
    assert.deepEqual(history.map((row) => row.step), ["load", "observation"]);
  } finally {
    d1.close();
  }
});

test("the D1 adapter is idempotent and rejects a stale owner", async () => {
  const d1 = fakeD1();
  try {
    d1.prepare("CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (checkpoint_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, parent_id TEXT, owner TEXT NOT NULL, thread_state TEXT NOT NULL, step TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL)").run();
    const store = createD1Checkpoints({ d1 });
    await store.save({ threadId: "t", checkpointId: "c1", owner: "a", step: "load" });
    assert.equal((await store.save({ threadId: "t", checkpointId: "c1", owner: "a", step: "load" })).duplicate, true);
    await assert.rejects(() => store.save({ threadId: "t", checkpointId: "c2", owner: "b", step: "action" }), CheckpointConflict);
  } finally {
    d1.close();
  }
});

test("ownership transfers only from the recorded owner", async () => {
  const d1 = fakeD1();
  try {
    d1.prepare("CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (checkpoint_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, parent_id TEXT, owner TEXT NOT NULL, thread_state TEXT NOT NULL, step TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL)").run();
    const store = createD1Checkpoints({ d1 });
    await store.save({ threadId: "t", checkpointId: "c1", owner: "worker-a", step: "load" });
    await assert.rejects(() => store.transfer({ threadId: "t", fromOwner: "worker-x", toOwner: "worker-b" }), CheckpointConflict);
    const moved = await store.transfer({ threadId: "t", fromOwner: "worker-a", toOwner: "worker-b" });
    assert.equal(moved.owner, "worker-b");
    const saved = await store.save({ threadId: "t", checkpointId: "c2", owner: "worker-b", step: "observation" });
    assert.equal(saved.ok, true);
  } finally {
    d1.close();
  }
});

test("a D1 binding is required, and a bare object is refused", () => {
  assert.throws(() => createD1Checkpoints({}), CheckpointConflict);
  assert.throws(() => createD1Checkpoints({ d1: {} }), CheckpointConflict);
});

test("the migration guard refuses production and unknown identities", () => {
  assert.throws(() => assertNonProductionTarget(""), /identity is required/);
  assert.throws(() => assertNonProductionTarget("habitat-production"), /production/);
  assert.throws(() => assertNonProductionTarget("prod-db"), /production/);
  assert.throws(() => assertNonProductionTarget("abc-123"), /unknown/);
  assert.throws(() => assertNonProductionTarget("abc-123", { expected: "other-456" }), /does not match/);
  assert.equal(assertNonProductionTarget("staging-123", { expected: "staging-123" }), true);
});

test("the D1 adapter module does not depend on node:sqlite", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../ax-checkpoint-d1.mjs", import.meta.url), "utf8"));
  assert.doesNotMatch(source, /from "node:sqlite"|require\("node:sqlite"\)/);
  assert.match(source, /d1\.prepare\(/);
});


test("initialize creates the proposal schema with two separate D1 prepare calls", async () => {
  const d1 = fakeD1();
  try {
    const prepared = [];
    const originalPrepare = d1.prepare.bind(d1);
    d1.prepare = (sql) => {
      prepared.push(String(sql).trim());
      return originalPrepare(sql);
    };
    const store = createD1Checkpoints({ d1 });
    const initialized = await store.initialize();
    assert.deepEqual(initialized, { ok: true, statements: 2 });
    assert.equal(prepared.length, 2, "D1 table and index must be separate prepared statements");
    assert.match(prepared[0], /^CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints/i);
    assert.match(prepared[1], /^CREATE INDEX IF NOT EXISTS habitat_ax_run_checkpoints_thread/i);

    const columns = await d1.prepare("PRAGMA table_info(habitat_ax_run_checkpoints)").all();
    assert.deepEqual(columns.results.map((column) => [column.name, column.type, Number(column.notnull), Number(column.pk)]), [
      ["checkpoint_id", "TEXT", 0, 1],
      ["thread_id", "TEXT", 1, 0],
      ["parent_id", "TEXT", 0, 0],
      ["owner", "TEXT", 1, 0],
      ["thread_state", "TEXT", 1, 0],
      ["step", "TEXT", 1, 0],
      ["payload", "TEXT", 0, 0],
      ["created_at", "TEXT", 1, 0]
    ]);
    const indexes = await d1.prepare("PRAGMA index_list(habitat_ax_run_checkpoints)").all();
    assert.ok(indexes.results.some((index) => index.name === "habitat_ax_run_checkpoints_thread"));
    const repeated = await store.initialize();
    assert.deepEqual(repeated, { ok: true, statements: 2 });
  } finally {
    d1.close();
  }
});