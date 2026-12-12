import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent } from "../ax-task-deliveries.mjs";
import { admitOnce, admissionKeyFor } from "../ax-admission.mjs";

const PROPOSAL = readFileSync(new URL("../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8");
function ledger({ admissions = true } = {}) {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  if (admissions) database.exec(PROPOSAL);
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  const tasks = async () => Number((await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries"))[0].n);
  const admitted = async () => admissions ? Number((await query("SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions"))[0].n) : 0;
  return { query, tasks, admitted };
}
const payload = (body = "/habitat-task runtime") => ({ action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: 332042516, login: "owner" }, issue: { number: 149 }, comment: { body } });
const admitWith = (query, client = {}) => async ({ taskId, directive, issueNumber }) =>
  client.admit ? client.admit({ taskId })
    : admitOnce({ query, agentId: "habitat-worker", taskId, admissionKey: admissionKeyFor({ source: "github", issue: issueNumber, directive }) });
const intake = (query, over = {}) => intakeGithubEvent({ query, event: "issue_comment", payload: payload(), deliveryId: "d1", allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149], ...over });

test("the real intake path creates one task and one admission", async () => {
  const { query, tasks, admitted } = ledger();
  const result = await intake(query, { admit: admitWith(query) });
  assert.equal(result.ok, true);
  assert.equal(await tasks(), 1);
  assert.equal(await admitted(), 1);
  const rows = await query("SELECT task_id FROM habitat_ax_wake_admissions");
  assert.equal(rows[0].task_id, result.taskId, "the admission points at the task just created");
});

test("a replayed delivery admits the same task and creates nothing new", async () => {
  const { query, tasks, admitted } = ledger();
  const first = await intake(query, { admit: admitWith(query) });
  const again = await intake(query, { admit: admitWith(query) });
  assert.equal(again.replay, true);
  assert.equal(again.taskId, first.taskId);
  assert.equal(await tasks(), 1);
  assert.equal(await admitted(), 1);
});

test("a refused admission removes the task it would have owned", async () => {
  const { query, tasks, admitted } = ledger();
  const refused = await intake(query, { admit: async () => ({ ok: false, code: "adm_active_limit" }) });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "adm_active_limit");
  assert.equal(await tasks(), 0, "no orphan task survives");
  assert.equal(await admitted(), 0);
});

test("a throwing admission removes the task and rethrows", async () => {
  const { query, tasks } = ledger();
  await assert.rejects(() => intake(query, { admit: async () => { throw new Error("admission exploded"); } }), /admission exploded/);
  assert.equal(await tasks(), 0, "the task is compensated away");
});

test("intake without an admission hook keeps its old behaviour", async () => {
  const { query, tasks, admitted } = ledger();
  const result = await intake(query);
  assert.equal(result.ok, true);
  assert.equal(await tasks(), 1);
  assert.equal(await admitted(), 0);
});
