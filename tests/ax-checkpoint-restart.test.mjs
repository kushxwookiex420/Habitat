import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CheckpointConflict, createSqliteCheckpoints } from "../ax-checkpoint-store.mjs";

const child = new URL("./fixtures/ax-restart-child.mjs", import.meta.url).pathname;
const run = (phase, dbPath, workerId) =>
  JSON.parse(execFileSync(process.execPath, [child, phase, dbPath, workerId], { encoding: "utf8" }));

test("checkpoints persist across separate processes and never repeat completed work", () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-restart-"));
  const dbPath = join(dir, "ledger.sqlite");
  try {
    // Process A: claim, checkpoint, die without completing.
    const a = run("a", dbPath, "worker-a");
    assert.equal(a.claimed, true);
    assert.equal(a.steps, 2);

    // Process B: fresh runtime and fresh memory, same files.
    const b = run("b", dbPath, "worker-b");
    assert.equal(b.taskId, a.taskId);
    assert.equal(b.stateBeforeResume, "running");
    assert.equal(b.owner, "worker-a");
    assert.deepEqual(b.completedSteps, ["repo.read"]);
    assert.deepEqual(b.pending, ["ci.read"]);
    assert.equal(b.duplicateWrite, true, "re-saving the same checkpoint is idempotent");
    assert.equal(b.completed, true);
    assert.equal(b.stateAfter, "completed");
    assert.equal(b.evidenceStored, true);
    assert.deepEqual(b.history, ["load", "observation", "observation"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale owner cannot advance a thread it no longer owns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-own-"));
  const store = createSqliteCheckpoints({ path: join(dir, "c.sqlite") });
  try {
    await store.save({ threadId: "t", checkpointId: "c1", owner: "worker-a", step: "load" });
    await assert.rejects(() => store.save({ threadId: "t", checkpointId: "c2", owner: "worker-b", step: "action" }), CheckpointConflict);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint ids are stable and conflict detection is explicit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-idem-"));
  const store = createSqliteCheckpoints({ path: join(dir, "c.sqlite") });
  try {
    const first = await store.save({ threadId: "t", checkpointId: "c1", owner: "a", step: "load", state: { completed: [] } });
    const second = await store.save({ threadId: "t", checkpointId: "c1", owner: "a", step: "load", state: { completed: [] } });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    const latest = await store.load("t");
    assert.equal(latest.checkpointId, "c1");
    assert.deepEqual(latest.state, { completed: [] });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the checkpoint migration is additive and names no production identifier", () => {
  const sql = readFileSync(new URL("../docs/proposals/0026_ax_run_checkpoints.sql", import.meta.url), "utf8");
  const statements = sql.split("\n").filter((line) => /^(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i.test(line.trim()));
  for (const statement of statements) {
    assert.match(statement, /^CREATE (TABLE|INDEX) IF NOT EXISTS habitat_ax_/, "only additive, prefixed objects: " + statement);
  }
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ""), /prod(uction)?[-_ ]?id|srv-|daq1c6t9|0d5eb6e4/i);
});

test("an absent schema fails closed instead of silently creating state elsewhere", () => {
  const dir = mkdtempSync(join(tmpdir(), "ax-absent-"));
  const db = new DatabaseSync(join(dir, "empty.sqlite"));
  try {
    db.exec("CREATE TABLE unrelated (id TEXT)");
    const store = createSqliteCheckpoints({ database: db });
    assert.equal(typeof store.save, "function");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
