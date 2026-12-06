import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent, readTask } from "../ax-task-deliveries.mjs";
import { createAdapter, createMemoryCheckpoints, createWakeCoordinator, executeOnce } from "../ax-runtime.mjs";

function ledger() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return { query };
}
const seed = (query, id) => intakeGithubEvent({
  query, event: "issue_comment", deliveryId: id,
  allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
  payload: { action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: 332042516, login: "owner" }, issue: { number: 149 }, comment: { body: "/habitat-task runtime renew" } }
});
const slowAdapter = (ms) => createAdapter({
  name: "slow", configured: true,
  invoke: async () => { await new Promise((resolve) => setTimeout(resolve, ms)); return { action: { tool: "repo.read", args: {} }, evidence: "adapter finished" }; }
});
const base = (query, over = {}) => ({
  query, workerId: "worker-r", agentId: "agent-r", coordinator: createWakeCoordinator(),
  checkpoints: createMemoryCheckpoints(), adapter: slowAdapter(300),
  toolHandlers: { "repo.read": async () => ({ files: 3 }) }, ...over
});

test("the lease is renewed while a handler is running", async () => {
  const { query } = ledger();
  await seed(query, "d-renew");
  let renewals = 0;
  const outcome = await executeOnce(base(query, { renewEveryMs: 10, renewLeaseFn: async () => { renewals += 1; return { ok: true }; } }));
  assert.equal(outcome.status, "completed");
  assert.ok(renewals >= 1, "renewal ran at least once during the handler");
});

test("a failed renewal aborts the run and never completes the task", async () => {
  const { query } = ledger();
  await seed(query, "d-lost");
  const outcome = await executeOnce(base(query, { renewEveryMs: 10, renewLeaseFn: async () => ({ ok: false, code: "lease_lost" }) }));
  assert.equal(outcome.status, "recovering");
  assert.equal(outcome.code, "lease_lost");
  const row = (await readTask({ query, taskId: outcome.taskId })).task;
  assert.equal(row.state, "running", "an aborted run leaves the task for recovery, not completed");
});

test("renewal stops after the run finishes", async () => {
  const { query } = ledger();
  await seed(query, "d-cleanup");
  let renewals = 0;
  const outcome = await executeOnce(base(query, { renewEveryMs: 10, renewLeaseFn: async () => { renewals += 1; return { ok: true }; } }));
  assert.equal(outcome.status, "completed");
  const settled = renewals;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(renewals, settled, "no timer keeps renewing after completion");
});

test("the handler timeout is cleared so a finished run does not wait for it", async () => {
  const { query } = ledger();
  await seed(query, "d-timer");
  const started = Date.now();
  const outcome = await executeOnce(base(query, { timeoutMs: 5000 }));
  assert.equal(outcome.status, "completed");
  assert.ok(Date.now() - started < 2000, "the run does not block on the timeout timer");
});

test("the renewal timer stops on the blocked path too", async () => {
  const { query } = ledger();
  await seed(query, "d-blocked");
  let renewals = 0;
  const quiet = createAdapter({ name: "quiet", configured: true, invoke: async () => { await new Promise((r) => setTimeout(r, 300)); return { evidence: "nothing to do" }; } });
  const outcome = await executeOnce(base(query, { adapter: quiet, renewEveryMs: 10, renewLeaseFn: async () => { renewals += 1; return { ok: true }; } }));
  assert.equal(outcome.status, "blocked");
  const settled = renewals;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(renewals, settled, "no renewal after a blocked return");
});

test("an unavailable adapter fails closed before any renewal", async () => {
  const { query } = ledger();
  await seed(query, "d-unavailable");
  let renewals = 0;
  const outcome = await executeOnce(base(query, {
    adapter: createAdapter({ name: "off", configured: false, invoke: async () => ({}) }),
    renewEveryMs: 10, renewLeaseFn: async () => { renewals += 1; return { ok: true }; }
  }));
  assert.equal(outcome.status, "blocked");
  assert.equal(renewals, 0);
});

test("a handler error after lease loss is recorded as recovery, not failure", async () => {
  const { query } = ledger();
  await seed(query, "d-error");
  const failing = createAdapter({ name: "bad", configured: true, invoke: async () => { await new Promise((r) => setTimeout(r, 200)); throw new Error("provider exploded"); } });
  const outcome = await executeOnce(base(query, { adapter: failing, renewEveryMs: 10, renewLeaseFn: async () => ({ ok: false }) }));
  assert.equal(outcome.code, "lease_lost");
  const row = (await readTask({ query, taskId: outcome.taskId })).task;
  assert.equal(row.state, "running", "a stale owner must not write a terminal state");
});
