/**
 * Child process for the interruption proof.
 *   barrier <db>   insert the task, then die before the admission insert
 *   reconcile <db> repair whatever the barrier left behind
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent } from "../../ax-task-deliveries.mjs";
import { reconcileAdmissions } from "../../ax-reconcile.mjs";

const [phase, dbPath] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
db.exec(readFileSync(new URL("../../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
db.exec(readFileSync(new URL("../../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8"));
const query = async (sql, params = []) => {
  const statement = db.prepare(sql);
  if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
  return [{ changes: Number(statement.run(...params).changes || 0) }];
};

if (phase === "barrier") {
  await intakeGithubEvent({
    query, event: "issue_comment", deliveryId: "barrier-1",
    allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
    payload: {
      action: "created", repository: { full_name: "kushxwookiex420/Habitat" },
      sender: { id: 332042516, login: "kushxwookiex420" }, issue: { number: 149 },
      comment: { body: "/habitat-task interrupted intake" }
    },
    // Synchronisation barrier: the task has been inserted, the admission has not.
    admit: async () => { process.exit(9); }
  });
  process.exit(10);
} else {
  const result = await reconcileAdmissions({ query });
  const admissions = (await query("SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions"))[0].n;
  const tasks = (await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries"))[0].n;
  process.stdout.write(JSON.stringify({ scanned: result.scanned, repaired: result.repaired.length, admissions: Number(admissions), tasks: Number(tasks) }));
  db.close();
}
