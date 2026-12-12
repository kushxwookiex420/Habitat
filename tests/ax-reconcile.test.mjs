import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent } from "../ax-task-deliveries.mjs";
import { reconcileAdmissions } from "../ax-reconcile.mjs";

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
  const count = async (table) => Number((await query("SELECT COUNT(*) AS n FROM " + table))[0].n);
  return { query, count };
}
const payload = () => ({ action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: 332042516, login: "owner" }, issue: { number: 149 }, comment: { body: "/habitat-task runtime" } });
const seed = (query) => intakeGithubEvent({ query, event: "issue_comment", payload: payload(), deliveryId: "d1", allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149] });
const payloadOf = () => ({});

test("reconciliation repairs a task orphaned by an interrupted intake", async () => {
  const { query, count } = ledger();
  // Simulates the crash window: the task exists, the admission insert never happened.
  const task = await seed(query);
  assert.equal(await count("habitat_ax_wake_admissions"), 0);
  const repaired = await reconcileAdmissions({ query });
  assert.equal(repaired.scanned, 1);
  assert.deepEqual(repaired.repaired, [task.taskId]);
  assert.equal(await count("habitat_ax_wake_admissions"), 1);
  const rows = await query("SELECT task_id FROM habitat_ax_wake_admissions");
  assert.equal(rows[0].task_id, task.taskId);
});

test("reconciliation is idempotent and does nothing when there is nothing to repair", async () => {
  const { query, count } = ledger();
  await seed(query);
  await reconcileAdmissions({ query });
  const again = await reconcileAdmissions({ query });
  assert.equal(again.scanned, 0);
  assert.equal(await count("habitat_ax_wake_admissions"), 1);
});

test("reconciliation leaves no admission behind when the table is missing", async () => {
  const { query } = ledger({ admissions: false });
  await seed(query);
  const result = await reconcileAdmissions({ query }).catch((error) => ({ ok: false, error: String(error && error.message) }));
  assert.equal(result.ok, false, "a missing table is reported, not swallowed");
});

test("intake reports an unavailable admissions table instead of claiming success", async () => {
  const { query } = ledger({ admissions: false });
  const accepted = await intakeGithubEvent({
    query, event: "issue_comment", payload: payload(), deliveryId: "d2",
    allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
    admit: async () => ({ ok: true, admitted: false, unavailable: true })
  });
  assert.equal(accepted.admissionUnavailable, true);
});
