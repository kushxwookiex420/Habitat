import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { intakeGithubEvent } from "../ax-task-deliveries.mjs";
import {
  ActionRejected, RuntimeAuthError, RuntimeTimeout, RuntimeUnavailable, createAdapter, createHttpAdapter,
  createLocalAdapter, createMemoryCheckpoints, createWakeCoordinator, executeOnce, executeTool, resume, verifyRun, TOOL_SCOPES
} from "../ax-runtime.mjs";

const ACTOR = 332042516;
const ALLOW = { allowActorIds: [ACTOR], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149] };
const at = "2026-12-06T00:00:00.000Z";
const now = () => at;

function ledger() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return { database, query };
}
const enqueue = (query, deliveryId) => intakeGithubEvent({
  query, event: "issue_comment", deliveryId, ...ALLOW,
  payload: { action: "created", repository: { full_name: "kushxwookiex420/Habitat" }, sender: { id: ACTOR, login: "owner" }, issue: { number: 149 }, comment: { body: "/habitat-task runtime run" } }
});
const workingAdapter = (tool = "repo.read") => createAdapter({
  name: "test",
  configured: true,
  capabilities: ["invoke"],
  invoke: async () => ({ action: { tool, args: { sha: "abc" } }, evidence: "adapter observed " + tool })
});
const base = (query, over = {}) => ({
  query, workerId: "worker-1", agentId: "agent-a", coordinator: createWakeCoordinator({ now }), checkpoints: createMemoryCheckpoints(), now,
  adapter: workingAdapter(), toolHandlers: { "repo.read": async () => ({ files: 3 }) }, ...over
});

test("every wake source coalesces on its idempotency key", () => {
  const coordinator = createWakeCoordinator({ now });
  const first = coordinator.admit({ source: "github", key: "delivery-1", agentId: "a" });
  const again = coordinator.admit({ source: "github", key: "delivery-1", agentId: "a" });
  const other = coordinator.admit({ source: "schedule", key: "tick-1", agentId: "a" });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  assert.equal(other.duplicate, false);
  assert.equal(coordinator.pending().length, 2);
});

test("one active run per agent is enforced", () => {
  const coordinator = createWakeCoordinator({ now });
  const wake = coordinator.admit({ source: "retry", key: "r1", agentId: "a" });
  assert.equal(coordinator.capacity("a"), true);
  coordinator.pending().find((item) => item.id === wake.id).state = "running";
  assert.equal(coordinator.capacity("a"), false);
  assert.equal(coordinator.capacity("a", { maxConcurrent: 2 }), true);
});

test("the happy path claims, observes, checkpoints and completes with evidence", async () => {
  const { query } = ledger();
  await enqueue(query, "d1");
  const ctx = base(query);
  const outcome = await executeOnce(ctx);
  assert.equal(outcome.status, "completed");
  const steps = await ctx.checkpoints.history(outcome.taskId);
  assert.deepEqual(steps.map((step) => step.step), ["load", "observation"]);
  assert.match(outcome.evidence, /tool repo\.read/);
});

test("an unconfigured adapter blocks instead of falling back", async () => {
  const { query } = ledger();
  await enqueue(query, "d2");
  const outcome = await executeOnce(base(query, { adapter: createLocalAdapter() }));
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.code, "runtime_unavailable");
  const row = (await query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [outcome.taskId]))[0];
  assert.equal(row.state, "blocked");
});

test("an authentication failure is reported, not retried against another runtime", async () => {
  const { query } = ledger();
  await enqueue(query, "d3");
  const adapter = createAdapter({ name: "http", configured: true, invoke: async () => { throw new RuntimeAuthError("401"); } });
  const outcome = await executeOnce(base(query, { adapter }));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "runtime_auth");
});

test("an invocation timeout leaves a timed-out task, never a success", async () => {
  const { query } = ledger();
  await enqueue(query, "d4");
  const adapter = createAdapter({ name: "slow", configured: true, invoke: () => new Promise(() => {}) });
  const outcome = await executeOnce(base(query, { adapter, timeoutMs: 20 }));
  assert.equal(outcome.status, "timed_out");
});

test("no action means approval is required, not completion", async () => {
  const { query } = ledger();
  await enqueue(query, "d5");
  const adapter = createAdapter({ name: "quiet", configured: true, invoke: async () => ({ evidence: "nothing to do" }) });
  const outcome = await executeOnce(base(query, { adapter }));
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.code, "approval_required");
});

test("tools are allowlisted and consequential tools need approval", async () => {
  assert.equal(TOOL_SCOPES.deploy, "consequential");
  await assert.rejects(() => executeTool({ tool: "shell", args: {} }), ActionRejected);
  await assert.rejects(() => executeTool({ tool: "deploy", args: {}, handlers: { deploy: async () => 1 } }), /approval/);
  const { query } = ledger();
  await enqueue(query, "d6");
  const outcome = await executeOnce(base(query, { adapter: workingAdapter("deploy"), toolHandlers: { deploy: async () => "deployed" } }));
  assert.equal(outcome.status, "approval_required");
  const row = (await query("SELECT state FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [outcome.taskId]))[0];
  assert.equal(row.state, "blocked");
});

test("checkpoints resume without repeating verified steps", async () => {
  const { query } = ledger();
  await enqueue(query, "d7");
  const ctx = base(query);
  const first = await executeOnce(ctx);
  const again = await resume({ checkpoints: ctx.checkpoints, threadId: first.taskId, steps: ["repo.read", "ci.read"] });
  assert.deepEqual(again.pending, ["ci.read"]);
});

test("a stale or expiring lease is recovered, not completed", async () => {
  const { query } = ledger();
  const queued = await enqueue(query, "d8");
  await query("UPDATE habitat_ax_task_deliveries SET state = 'running', lease_owner = 'gone', lease_expires_at = ? WHERE delivery_id = ?", ["2026-12-05T23:00:00.000Z", queued.taskId]);
  const lost = await verifyRun({ query, taskId: queued.taskId, now: () => at });
  assert.equal(lost.ok, false);
  assert.equal(lost.code, "lease_expired");
  const completed = await verifyRun({ query, taskId: queued.taskId, now: () => "2026-12-05T22:00:00.000Z" });
  assert.equal(completed.ok, true);
});

test("a second worker cannot run the same live task", async () => {
  const { query } = ledger();
  await enqueue(query, "d9");
  const first = await executeOnce(base(query, { workerId: "w-one" }));
  assert.equal(first.status, "completed");
  const second = await executeOnce(base(query, { workerId: "w-two" }));
  assert.equal(second.status, "idle");
});

test("an http adapter without a url is unavailable and never invoked", async () => {
  const adapter = createHttpAdapter({ name: "http" });
  assert.throws(() => adapter.validate(), RuntimeUnavailable);
  await assert.rejects(() => adapter.invoke({}), RuntimeUnavailable);
});

test("runtime errors carry typed codes for the ledger", () => {
  assert.equal(new RuntimeTimeout("x").code, "runtime_timeout");
  assert.equal(new RuntimeAuthError("x").code, "runtime_auth");
  assert.equal(new RuntimeUnavailable("x").code, "runtime_unavailable");
});
