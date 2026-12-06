/**
 * Integrated A → B → C proof child. Uses the real runWorker() path over one shared SQLite file.
 *   node ax-integrated-child.mjs a <db> worker-a   claim, execute handler, stop before completing
 *   node ax-integrated-child.mjs b <db> worker-b   sweep, reclaim, transfer, execute remaining work, stay running
 *   node ax-integrated-child.mjs c <db> worker-a   stale owner tries all four writes
 *   node ax-integrated-child.mjs d <db> worker-b   finish the work it owns and read it back
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent, claimTask, completeTask, readTask, recordProgress, renewLease, sweepExpiredLeases } from "../../ax-task-deliveries.mjs";
import { createSqliteCheckpoints } from "../../ax-checkpoint-store.mjs";
import { runWorker } from "../../ax-task-worker.mjs";

const [phase, dbPath, workerId] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
db.exec(readFileSync(new URL("../../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
db.exec("CREATE TABLE IF NOT EXISTS habitat_ax_run_checkpoints (checkpoint_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, parent_id TEXT, owner TEXT NOT NULL, thread_state TEXT NOT NULL, step TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL)");

const query = async (sql, params = []) => {
  const statement = db.prepare(sql);
  if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
  return [{ changes: Number(statement.run(...params).changes || 0) }];
};
const checkpoints = createSqliteCheckpoints({ database: db });
const out = (value) => { process.stdout.write(JSON.stringify(value)); db.close(); };
const taskIdOf = async () => (await query("SELECT delivery_id FROM habitat_ax_task_deliveries LIMIT 1"))[0].delivery_id;
const env = { HABITAT_GITHUB_REPO: "kushxwookiex420/Habitat" };
const fetchImpl = async () => ({ ok: true, json: async () => ({ workflow_runs: [{ name: "Habitat CI", head_sha: "74ae98013b3587e4761fa10cb026769fec0f11d6", status: "completed", conclusion: "success", html_url: "https://example.invalid/run/1" }] }) });

if (phase === "a") {
  await intakeGithubEvent({
    query, event: "issue_comment", deliveryId: "integrated-1",
    allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
    payload: { action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: 332042516, login: "owner" }, issue: { number: 149 }, comment: { body: "/habitat-task ci.status 74ae9801" } }
  });
  const first = await runWorker({ query, workerId, env, fetchImpl, checkpoints, leaseMs: 1000, stopAfterObserve: true });
  out({ phase: "a", taskId: first.taskId, status: first.status, evidence: first.evidence, history: (await checkpoints.history(first.taskId)).map((r) => r.step) });
} else if (phase === "b") {
  const taskId = await taskIdOf();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const swept = await sweepExpiredLeases({ query });
  const claim = await claimTask({ query, taskId, owner: workerId, leaseMs: 60000 });
  const before = await checkpoints.load(taskId);
  const transfer = await checkpoints.transfer({ threadId: taskId, fromOwner: before.owner, toOwner: workerId });
  const resumed = await runWorker({ query, workerId, env, fetchImpl, checkpoints, claimTaskId: taskId, resumeOwned: true, stopAfterObserve: true });
  const after = await checkpoints.load(taskId);
  const task = await readTask({ query, taskId });
  out({ phase: "b", swept: swept.requeued.length > 0, reclaimed: claim.ok, transfer: transfer.ok, skipped: resumed.evidence, status: resumed.status, owner: after.owner, leaseOwner: task.task.lease_owner, taskState: task.task.state, history: (await checkpoints.history(taskId)).map((r) => r.step) });
} else if (phase === "c") {
  const taskId = await taskIdOf();
  let checkpointWrite = "ok";
  try {
    await checkpoints.save({ threadId: taskId, checkpointId: taskId + ":stale", owner: workerId, step: "observation", state: {} });
  } catch (error) { checkpointWrite = error.code || "error"; }
  const progress = await recordProgress({ query, taskId, owner: workerId, note: "stale progress" });
  const renew = await renewLease({ query, taskId, owner: workerId });
  const done = await completeTask({ query, taskId, owner: workerId, state: "completed", evidence: "stale completion" });
  const task = await readTask({ query, taskId });
  out({ phase: "c", checkpointWrite, progress: progress.ok, renewed: renew.ok, completed: done.ok, taskState: task.task.state, leaseOwner: task.task.lease_owner });
} else {
  const taskId = await taskIdOf();
  const owner = await readTask({ query, taskId });
  const finished = await runWorker({ query, workerId, env, fetchImpl, checkpoints, claimTaskId: taskId, finishOwned: true });
  const back = await readTask({ query, taskId });
  out({ phase: "d", ownerBeforeFinish: owner.task.lease_owner, completed: finished.status === "completed", confirmed: Boolean(finished.confirmed), taskState: back.task.state, evidence: String(back.task.last_error || ""), history: (await checkpoints.history(taskId)).map((r) => r.step) });
}
