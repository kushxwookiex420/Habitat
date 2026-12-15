/**
 * One process of the recovery proofs. Real SQLite file, real ledger, real checkpoint store.
 *   node ax-restart-child.mjs a <dbPath> <workerId>   claim, checkpoint, die
 *   node ax-restart-child.mjs b <dbPath> <workerId>   resume as the same owner
 *   node ax-restart-child.mjs r <dbPath> <workerId>   sweep, reclaim as a new owner, complete
 *   node ax-restart-child.mjs s <dbPath> <workerId>   stale owner tries to write
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent, claimNextTask, claimTask, completeTask, readTask, recordProgress, renewLease, startTask, sweepExpiredLeases } from "../../ax-task-deliveries.mjs";
import { createSqliteCheckpoints } from "../../ax-checkpoint-store.mjs";

const [phase, dbPath, workerId] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
db.exec(readFileSync(new URL("../../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
db.exec(readFileSync(new URL("../../migrations/0036_ax_lease_clock.sql", import.meta.url), "utf8"));

const query = async (sql, params = []) => {
  const statement = db.prepare(sql);
  if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
  return [{ changes: Number(statement.run(...params).changes || 0) }];
};
const checkpoints = createSqliteCheckpoints({ database: db });
const out = (value) => { process.stdout.write(JSON.stringify(value)); db.close(); };
const future = () => "2026-12-06T00:30:00.000Z";

if (phase === "a") {
  await intakeGithubEvent({
    query, event: "issue_comment", deliveryId: "reclaim-1",
    allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
    payload: { action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: 332042516, login: "owner" }, issue: { number: 149 }, comment: { body: "/habitat-task runtime durable" } }
  });
  const claim = await claimNextTask({ query, owner: workerId, leaseMs: 1000 });
  const started = await startTask({ query, taskId: claim.taskId, owner: workerId });
  await checkpoints.save({ threadId: claim.taskId, checkpointId: claim.taskId + ":start", owner: workerId, step: "load", state: { completed: [] } });
  await checkpoints.save({ threadId: claim.taskId, checkpointId: claim.taskId + ":obs:1", parentId: claim.taskId + ":start", owner: workerId, step: "observation", state: { completed: ["repo.read"], observation: { files: 3 } }, payload: { evidence: "repo.read done by worker-a" } });
  out({ phase: "a", taskId: claim.taskId, claimed: claim.ok && started.ok, lease: claim.leaseExpiresAt, steps: (await checkpoints.history(claim.taskId)).length });
} else if (phase === "r") {
  const taskId = (await query("SELECT delivery_id FROM habitat_ax_task_deliveries LIMIT 1"))[0].delivery_id;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const swept = await sweepExpiredLeases({ query });
  const claim = await claimTask({ query, taskId, owner: workerId });
  const previous = await checkpoints.load(taskId);
  // Ownership follows a verified lease, never a guess: transfer only after the claim succeeded.
  const transferred = claim.ok
    ? await checkpoints.transfer({ threadId: taskId, fromOwner: previous.owner, toOwner: workerId })
    : { ok: false };
  const checkpoint = await checkpoints.load(taskId);
  const completed = new Set(checkpoint.state.completed || []);
  const pending = ["repo.read", "ci.read"].filter((step) => !completed.has(step));
  await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":obs:2", parentId: checkpoint.checkpointId, owner: workerId, step: "observation", state: { completed: [...completed, "ci.read"], observation: { runs: 1 } }, payload: { evidence: "ci.read done by worker-b" } });
  const progress = await recordProgress({ query, taskId, owner: workerId, note: "reclaimed after expiry" });
  const renew = await renewLease({ query, taskId, owner: workerId });
  const done = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence: "runtime durable tool ci.read: reclaimed by worker-b" });
  const back = await readTask({ query, taskId });
  out({
    phase: "r", taskId, swept: swept.ok !== false, reclaimed: claim.ok, transfer: transferred.ok === true,
    transferOwner: (await checkpoints.load(taskId)).owner, ownerBefore: previous.owner,
    completedSteps: [...completed], pending, progress: progress.ok, renewed: renew.ok, completed: done.ok,
    stateAfter: back.task.state, evidenceStored: String(back.task.last_error || "").includes("reclaimed by worker-b"),
    history: (await checkpoints.history(taskId)).map((row) => row.step)
  });
} else if (phase === "s") {
  const taskId = (await query("SELECT delivery_id FROM habitat_ax_task_deliveries LIMIT 1"))[0].delivery_id;
  let checkpointWrite = "ok";
  try {
    await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":stale", owner: workerId, step: "observation", state: {} });
  } catch (error) { checkpointWrite = error.code || "error"; }
  const progress = await recordProgress({ query, taskId, owner: workerId, note: "stale write" });
  const renew = await renewLease({ query, taskId, owner: workerId });
  const done = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence: "stale completion" });
  const back = await readTask({ query, taskId });
  out({ phase: "s", checkpointWrite, progress: progress.ok, renewed: renew.ok, completed: done.ok, stateAfter: back.task.state });
} else {
  const taskId = (await query("SELECT delivery_id FROM habitat_ax_task_deliveries LIMIT 1"))[0].delivery_id;
  const before = await readTask({ query, taskId });
  const checkpoint = await checkpoints.load(taskId);
  const completed = new Set(checkpoint.state.completed || []);
  const pending = ["repo.read", "ci.read"].filter((step) => !completed.has(step));
  const duplicate = await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":obs:1", owner: checkpoint.owner, step: "observation", state: checkpoint.state });
  await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":obs:2", parentId: checkpoint.checkpointId, owner: checkpoint.owner, step: "observation", state: { completed: [...completed, "ci.read"], observation: { runs: 1 } } });
  const done = await completeTask({ query, taskId, owner: checkpoint.owner, state: "completed", evidence: "runtime restart tool ci.read: resumed after process restart" });
  const after = await readTask({ query, taskId });
  out({
    phase: "b", taskId, stateBeforeResume: before.task.state, owner: checkpoint.owner,
    completedSteps: [...completed], pending, duplicateWrite: duplicate.duplicate,
    completed: done.ok, stateAfter: after.task.state, evidenceStored: String(after.task.last_error || "").includes("resumed after process restart"),
    history: (await checkpoints.history(taskId)).map((row) => row.step)
  });
}
