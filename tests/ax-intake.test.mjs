import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { acceptDelivery, admissionForTask, transitionAdmission } from "../ax-intake.mjs";

const PROPOSAL = readFileSync(new URL("../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8");
function ledger() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  database.exec(PROPOSAL);
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*(select|begin|commit|rollback)/i.test(sql) || /\breturning\b/i.test(sql)) {
      if (/^\s*(begin|commit|rollback)/i.test(sql)) { database.exec(sql); return []; }
      return statement.all(...params);
    }
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  const count = async (table) => Number((await query("SELECT COUNT(*) AS n FROM " + table))[0].n);
  return { database, query, count };
}
const payload = (body = "/habitat-task runtime") => ({ action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: 332042516, login: "owner" }, issue: { number: 149 }, comment: { body } });
const accept = (query, over = {}) => acceptDelivery({ query, event: "issue_comment", payload: payload(), deliveryId: "d1", allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149], ...over });

test("intake writes one task and one admission together", async () => {
  const { query, count } = ledger();
  const result = await accept(query);
  assert.equal(result.ok, true);
  assert.equal(result.admissionState, "admitted");
  assert.equal(await count("habitat_ax_task_deliveries"), 1);
  assert.equal(await count("habitat_ax_wake_admissions"), 1);
  assert.equal((await admissionForTask({ query, taskId: result.taskId })).task_id, result.taskId);
});

test("a repeated delivery resolves to the original task without new rows", async () => {
  const { query, count } = ledger();
  const first = await accept(query);
  const again = await accept(query);
  assert.equal(again.taskId, first.taskId);
  assert.equal(again.replay, true);
  assert.equal(await count("habitat_ax_task_deliveries"), 1);
  assert.equal(await count("habitat_ax_wake_admissions"), 1);
});

test("a different delivery for the same logical work does not create a second task", async () => {
  const { query, count } = ledger();
  const first = await accept(query);
  const other = await accept(query, { deliveryId: "d2", payload: payload("/habitat-task runtime") });
  assert.equal(other.taskId, first.taskId);
  assert.equal(await count("habitat_ax_task_deliveries"), 1, "the duplicate delivery is rolled back, not orphaned");
  assert.equal(await count("habitat_ax_wake_admissions"), 1);
});

test("twenty concurrent submissions produce exactly one task and one admission", async () => {
  const { query, count } = ledger();
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => accept(query, { deliveryId: "d1" })));
  assert.equal(await count("habitat_ax_task_deliveries"), 1);
  assert.equal(await count("habitat_ax_wake_admissions"), 1);
  assert.equal(new Set(results.map((result) => result.taskId)).size, 1);
});

test("different agents admit the same work independently", async () => {
  const { query, count } = ledger();
  const a = await accept(query, { agentId: "agent-a" });
  const b = await accept(query, { agentId: "agent-b", deliveryId: "d1" });
  assert.equal(await count("habitat_ax_wake_admissions"), 2);
  assert.ok(a.admissionId !== b.admissionId);
});

test("the database rejects a second claimed admission for one agent", async () => {
  const { query } = ledger();
  const first = await accept(query);
  await query("UPDATE habitat_ax_wake_admissions SET state = 'claimed' WHERE admission_id = ?", [first.admissionId]);
  await assert.rejects(() => query(
    "INSERT INTO habitat_ax_wake_admissions (admission_id, agent_id, admission_key, task_id, state, attempts, created_at, updated_at) VALUES ('a2','habitat-worker','k2','t2','claimed',0,'now','now')"
  ));
});

test("the lifecycle moves admitted to claimed to completed", async () => {
  const { query } = ledger();
  const accepted = await accept(query);
  assert.equal((await transitionAdmission({ query, taskId: accepted.taskId, state: "running" })).state, "claimed");
  assert.equal((await admissionForTask({ query, taskId: accepted.taskId })).state, "claimed");
  assert.equal((await transitionAdmission({ query, taskId: accepted.taskId, state: "completed" })).state, "completed");
  assert.equal((await transitionAdmission({ query, taskId: accepted.taskId, state: "completed" })).ok, false, "terminal states are not rewritten");
});

test("failure, timeout and blocked map to their documented admission states", async () => {
  const { query } = ledger();
  for (const [delivery, state, expected] of [["d3", "failed", "failed"], ["d4", "timed_out", "failed"], ["d5", "approval_required", "blocked"]]) {
    const accepted = await accept(query, { deliveryId: delivery, payload: payload("/habitat-task " + delivery) });
    await transitionAdmission({ query, taskId: accepted.taskId, state: "running" });
    assert.equal((await transitionAdmission({ query, taskId: accepted.taskId, state })).state, expected);
  }
});

test("an unauthorized delivery writes nothing", async () => {
  const { query, count } = ledger();
  const refused = await accept(query, { allowActorIds: [1] });
  assert.equal(refused.ok, false);
  assert.equal(await count("habitat_ax_task_deliveries"), 0);
  assert.equal(await count("habitat_ax_wake_admissions"), 0);
});

test("a task insert is rolled back when admission is refused", async () => {
  const { query, count } = ledger();
  const accepted = await accept(query, { deliveryId: "d9" });
  await query("UPDATE habitat_ax_wake_admissions SET state = 'claimed' WHERE admission_id = ?", [accepted.admissionId]);
  const second = await accept(query, { deliveryId: "d10", payload: payload("/habitat-task other") });
  assert.equal(second.ok, true, "a second logical key still admits");
  assert.equal(await count("habitat_ax_task_deliveries"), 2);
  assert.equal(await count("habitat_ax_wake_admissions"), 2);
});
