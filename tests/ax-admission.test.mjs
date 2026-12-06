import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { admitOnce, activeAdmissions, admissionKeyFor, markAdmission } from "../ax-admission.mjs";
import { createWakeCoordinator } from "../ax-runtime.mjs";

function db() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return { database, query };
}

test("the first admission is created and a duplicate resolves to the same row", async () => {
  const { query } = db();
  const first = await admitOnce({ query, agentId: "agent-a", admissionKey: "github:149:/habitat-task x", taskId: "tsk_1" });
  const again = await admitOnce({ query, agentId: "agent-a", admissionKey: "github:149:/habitat-task x", taskId: "tsk_2" });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.admission.admission_id, first.admission.admission_id);
  assert.equal(again.admission.task_id, "tsk_1", "the original task wins; a duplicate never creates work");
});

test("different keys and different agents admit independently", async () => {
  const { query } = db();
  const a = await admitOnce({ query, agentId: "agent-a", admissionKey: "k1", taskId: "tsk_a1" });
  const b = await admitOnce({ query, agentId: "agent-a", admissionKey: "k2", taskId: "tsk_a2" });
  const c = await admitOnce({ query, agentId: "agent-b", admissionKey: "k1", taskId: "tsk_b1" });
  assert.equal([a.created, b.created, c.created].every(Boolean), true);
});

test("concurrent duplicate admissions create exactly one row", async () => {
  const { query } = db();
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    admitOnce({ query, agentId: "agent-a", admissionKey: "race", taskId: "tsk_" + index })));
  assert.equal(results.filter((result) => result.created).length, 1);
  assert.equal(new Set(results.map((result) => result.admission.admission_id)).size, 1);
  const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions");
  assert.equal(Number(rows[0].n), 1);
});

test("one active execution per agent is visible from the durable rows", async () => {
  const { query } = db();
  const admission = await admitOnce({ query, agentId: "agent-a", admissionKey: "k", taskId: "tsk_1" });
  assert.equal(await activeAdmissions({ query, agentId: "agent-a" }), 1);
  await markAdmission({ query, admissionId: admission.admission.admission_id, state: "completed" });
  assert.equal(await activeAdmissions({ query, agentId: "agent-a" }), 0);
});

test("invalid admission state and missing arguments fail closed", async () => {
  const { query } = db();
  assert.equal((await admitOnce({ query })).code, "admission_arguments_required");
  const admission = await admitOnce({ query, agentId: "a", admissionKey: "k", taskId: "t" });
  assert.equal((await markAdmission({ query, admissionId: admission.admission.admission_id, state: "running" })).code, "admission_state_invalid");
});

test("admission keys are stable across runs of the same logical work", () => {
  const one = admissionKeyFor({ source: "github", issue: 149, directive: "/habitat-task  Queue.Inspect " });
  const two = admissionKeyFor({ source: "github", issue: 149, directive: "/habitat-task  queue.inspect " });
  assert.equal(one, two);
  assert.notEqual(one, admissionKeyFor({ source: "github", issue: 150, directive: "/habitat-task queue.inspect" }));
});

test("the admission proposal is additive and prefixed", () => {
  const sql = readFileSync(new URL("../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8");
  const statements = sql.split("\n").filter((line) => /^(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i.test(line.trim()));
  assert.ok(statements.length >= 3);
  for (const statement of statements) assert.match(statement, /^CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS habitat_ax_/);
  assert.match(sql, /WHERE state = 'claimed'/, "the execution limit is a partial unique index");
  assert.match(sql, /UNIQUE \(agent_id, admission_key\)/);
});

test("the runtime refuses to start a second run for a busy agent", () => {
  const coordinator = createWakeCoordinator();
  const wake = coordinator.admit({ source: "github", key: "k", agentId: "agent-a" });
  coordinator.pending().find((item) => item.id === wake.id).state = "running";
  assert.equal(coordinator.capacity("agent-a"), false);
});
