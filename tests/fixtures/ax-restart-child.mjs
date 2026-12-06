/**
 * One process of the restart proof. Uses a real SQLite file so state survives process death.
 *   node ax-restart-child.mjs a <dbPath> <workerId>
 *   node ax-restart-child.mjs b <dbPath> <workerId>
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent, claimNextTask, completeTask, readTask } from "../../ax-task-deliveries.mjs";
import { createSqliteCheckpoints } from "../../ax-checkpoint-store.mjs";

const [phase, dbPath, workerId] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
db.exec(readFileSync(new URL("../../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));

const query = async (sql, params = []) => {
  const statement = db.prepare(sql);
  if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
  return [{ changes: Number(statement.run(...params).changes || 0) }];
};
const checkpoints = createSqliteCheckpoints({ database: db });
const out = (value) => { process.stdout.write(JSON.stringify(value)); db.close(); };

if (phase === "a") {
  const created = await intakeGithubEvent({
    query, event: "issue_comment", deliveryId: "restart-1",
    allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
    payload: {
      action: "created", repository: { full_name: "kushxwookiex420/Habitat" },
      sender: { id: 332042516, login: "owner" }, issue: { number: 149 },
      comment: { body: "/habitat-task runtime restart proof" }
    }
  });
  const claim = await claimNextTask({ query, owner: workerId, leaseMs: 600000 });
  await checkpoints.save({ threadId: claim.taskId, checkpointId: claim.taskId + ":start", owner: workerId, step: "load", state: { completed: [] } });
  await checkpoints.save({ threadId: claim.taskId, checkpointId: claim.taskId + ":obs:1", parentId: claim.taskId + ":start", owner: workerId, step: "observation", state: { completed: ["repo.read"], observation: { files: 3 } } });
  // Deliberate abrupt stop: no completion, no cleanup.
  out({ phase: "a", taskId: claim.taskId, claimed: claim.ok, steps: (await checkpoints.history(claim.taskId)).length });
} else {
  const taskId = (await query("SELECT delivery_id FROM habitat_ax_task_deliveries LIMIT 1"))[0].delivery_id;
  const before = await readTask({ query, taskId });
  const checkpoint = await checkpoints.load(taskId);
  const completed = new Set(checkpoint.state.completed || []);
  const pending = ["repo.read", "ci.read"].filter((step) => !completed.has(step));
  const duplicate = await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":obs:1", owner: checkpoint.owner, step: "observation", state: checkpoint.state });
  await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":obs:2", parentId: checkpoint.checkpointId, owner: checkpoint.owner, step: "observation", state: { completed: [...completed, "ci.read"], observation: { runs: 1 } } });
  const evidence = "runtime restart tool ci.read: resumed after process restart";
  const done = await completeTask({ query, taskId, owner: checkpoint.owner, state: "completed", evidence });
  const after = await readTask({ query, taskId });
  out({
    phase: "b", taskId, stateBeforeResume: before.task.state, owner: checkpoint.owner,
    completedSteps: [...completed], pending, duplicateWrite: duplicate.duplicate,
    completed: done.ok, stateAfter: after.task.state, evidenceStored: String(after.task.last_error || "").includes("resumed after process restart"),
    history: (await checkpoints.history(taskId)).map((row) => row.step)
  });
}
