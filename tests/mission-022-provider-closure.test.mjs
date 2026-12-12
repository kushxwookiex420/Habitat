import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { createProviderExecutionStore, PROVIDER_EXECUTION_TABLE } from "../d1-provider-execution-repository.mjs";
import { runAgentTaskWorker } from "../ax-agent-task-worker.mjs";

const MIGRATION = new URL("../migrations/0031_ax_provider_executions.sql", import.meta.url);
const quiet = { log() {}, warn() {}, error() {} };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(select|with)/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION, "utf8"));
  return { db, store: createProviderExecutionStore({ query: queryFrom(db) }) };
}

function provider({ state = "running" } = {}) {
  const calls = { submit: 0, status: 0, result: 0 };
  const executions = new Map();
  return {
    calls,
    executions,
    service: {
      id: "fixture.agent",
      description: "closure fixture",
      configured: true,
      states: ["queued", "running", "succeeded", "failed", "cancelled"],
      capabilities: () => ["research"],
      async submit({ task, executionId }) {
        calls.submit += 1;
        const providerExecutionId = "ext_" + calls.submit;
        const record = { state, summary: "done " + task.id, artifacts: ["out.txt"] };
        executions.set(providerExecutionId, record);
        executions.set(executionId, record);
        return { ok: true, providerExecutionId, state };
      },
      async status(executionId) {
        calls.status += 1;
        const row = executions.get(executionId);
        return row ? { ok: true, state: row.state } : { ok: false, code: "execution_not_found" };
      },
      async result(executionId) {
        calls.result += 1;
        const row = executions.get(executionId);
        return row ? { ok: true, summary: row.summary, artifacts: [...row.artifacts] } : { ok: false, code: "execution_not_found" };
      },
      async cancel() { return { ok: true }; },
      async health() { return { ok: true, configured: true }; }
    }
  };
}

function verifier() {
  return { verify: async ({ task, executionId }) => ({ verified: true, durable: true, taskId: task?.id, executionId, verifierId: "verifier:independent" }) };
}

const REQUEST = Object.freeze({
  provider: "fixture.agent",
  taskId: "task_closure_1",
  idempotencyKey: "delivery:task_closure_1",
  scope: ["research"],
  task: { prompt: "Run one bounded inference" }
});

function gatewayFor({ store, service = provider() }) {
  return {
    service,
    gateway: createAgentProviderGateway({
      providers: [service.service],
      verifier: verifier(),
      executionStore: store,
      maxRetries: 0,
      maxConcurrent: 4,
      audit: []
    })
  };
}

function row(db, executionId) {
  return db.prepare("SELECT state, task_id, failure_code FROM " + PROVIDER_EXECUTION_TABLE + " WHERE execution_id = ?").get(executionId);
}

test("close is idempotent and never rewrites a terminal row", async () => {
  const { db, store } = database();
  const claimed = await store.claim({ executionId: "exec_1", providerId: "fixture.agent", taskId: "task_1", idempotencyKey: "k", intent: "i" });
  assert.equal(claimed.created, true);
  await store.bind({ executionId: "exec_1", providerExecutionId: "ext_1", state: "running" });

  const first = await store.close({ executionId: "exec_1", taskId: "task_1", state: "succeeded" });
  assert.equal(first.ok, true);
  assert.equal(first.closed, true);
  assert.equal(row(db, "exec_1").state, "succeeded");

  const second = await store.close({ executionId: "exec_1", taskId: "task_1", state: "failed" });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyTerminal, true);
  assert.equal(row(db, "exec_1").state, "succeeded");
});

test("close refuses a task that does not own the execution", async () => {
  const { db, store } = database();
  await store.claim({ executionId: "exec_2", providerId: "fixture.agent", taskId: "task_owner", idempotencyKey: "k2", intent: "i" });
  await store.bind({ executionId: "exec_2", providerExecutionId: "ext_2", state: "running" });
  const refused = await store.close({ executionId: "exec_2", taskId: "task_other", state: "succeeded" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "execution_task_mismatch");
  assert.equal(row(db, "exec_2").state, "running");
});

test("close refuses a dispatching row because its outcome is unknown", async () => {
  const { db, store } = database();
  await store.claim({ executionId: "exec_3", providerId: "fixture.agent", taskId: "task_3", idempotencyKey: "k3", intent: "i" });
  const refused = await store.close({ executionId: "exec_3", taskId: "task_3", state: "succeeded" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "execution_dispatch_uncertain");
  assert.equal(row(db, "exec_3").state, "dispatching");
});

test("closeForTask closes every non-terminal row for the task and leaves others alone", async () => {
  const { db, store } = database();
  await store.claim({ executionId: "exec_a", providerId: "fixture.agent", taskId: "task_a", idempotencyKey: "ka", intent: "i" });
  await store.bind({ executionId: "exec_a", providerExecutionId: "ext_a", state: "running" });
  await store.claim({ executionId: "exec_b", providerId: "fixture.agent", taskId: "task_a", idempotencyKey: "kb", intent: "i" });
  await store.bind({ executionId: "exec_b", providerExecutionId: "ext_b", state: "queued" });
  await store.claim({ executionId: "exec_c", providerId: "fixture.agent", taskId: "task_c", idempotencyKey: "kc", intent: "i" });
  await store.bind({ executionId: "exec_c", providerExecutionId: "ext_c", state: "running" });

  const closed = await store.closeForTask({ taskId: "task_a", state: "succeeded" });
  assert.equal(closed.ok, true);
  assert.equal(closed.closed, 2);
  assert.equal(row(db, "exec_a").state, "succeeded");
  assert.equal(row(db, "exec_b").state, "succeeded");
  assert.equal(row(db, "exec_c").state, "running");
});

test("a failed durable bind returns an explicit uncertain outcome, not success", async () => {
  const { db, store } = database();
  const service = provider();
  const failing = { ...store, bind: async () => { throw new Error("d1 write failed"); } };
  const { gateway } = gatewayFor({ store: failing, service });

  const submitted = await gateway.submit(REQUEST);
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "dispatch_indeterminate");
  assert.equal(submitted.uncertain, true);
  assert.equal(service.calls.submit, 1);
  assert.equal(row(db, submitted.executionId).state, "dispatching");

  // A replay adopts the dispatching row and never calls the provider a second time.
  const replay = await gateway.submit(REQUEST);
  assert.equal(service.calls.submit, 1);
  assert.equal(replay.replay, true);
  assert.equal(replay.ambiguous, true);
});

test("reconcileTask is read-only and accepts only a terminal durably verified execution", async () => {
  const { db, store } = database();
  const service = provider();
  const { gateway } = gatewayFor({ store, service });
  const submitted = await gateway.submit(REQUEST);
  assert.equal(submitted.ok, true);
  assert.equal(row(db, submitted.executionId).state, "running");

  const premature = await gateway.reconcileTask({ taskId: REQUEST.taskId, outcome: "completed", executionId: submitted.executionId });
  assert.equal(premature.ok, false);
  assert.equal(premature.code, "execution_ledger_not_terminal");
  assert.equal(row(db, submitted.executionId).state, "running");

  await store.saveState({ executionId: submitted.executionId, state: "succeeded" });
  await store.saveResult({ executionId: submitted.executionId, summary: "durable result", artifacts: ["artifact:task/result.txt"] });
  await store.saveVerification({ executionId: submitted.executionId, verified: true, verifierId: "verifier:independent" });
  const verified = await gateway.reconcileTask({ taskId: REQUEST.taskId, outcome: "completed", executionId: submitted.executionId });
  assert.equal(verified.ok, true);
  assert.equal(verified.terminal, true);
  assert.equal(row(db, submitted.executionId).state, "succeeded");

  const again = await gateway.reconcileTask({ taskId: REQUEST.taskId, outcome: "completed", executionId: submitted.executionId });
  assert.equal(again.ok, true);
  assert.equal(row(db, submitted.executionId).state, "succeeded");
});

test("reconcileTask reports a store failure instead of claiming closure", async () => {
  const { db, store } = database();
  const service = provider();
  const { gateway } = gatewayFor({ store, service });
  const submitted = await gateway.submit(REQUEST);
  assert.equal(submitted.ok, true);

  const failing = createProviderExecutionStore({
    query: async (sql, params = []) => {
      if (/SELECT/i.test(sql) && /habitat_ax_provider_executions/i.test(sql) && /task_id/i.test(sql)) throw new Error("d1 unavailable");
      return queryFrom(db)(sql, params);
    }
  });
  const { gateway: failingGateway } = gatewayFor({ store: failing, service });
  const closed = await failingGateway.reconcileTask({ taskId: REQUEST.taskId, outcome: "completed", executionId: submitted.executionId });
  assert.equal(closed.ok, false);
  assert.equal(closed.code, "execution_store_unavailable");
  assert.equal(row(db, submitted.executionId).state, "running");
});

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fakeTaskApi() {
  const calls = [];
  const task = {
    delivery_id: "del_closure",
    state: "acknowledged",
    directive: '/habitat-task agent.run {"prompt":"do one bounded thing","scope":["research"]}'
  };
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    calls.push(String(init.method || "GET") + " " + path);
    if (path.endsWith("/claim-next")) return jsonResponse({ taskId: task.delivery_id });
    if (path.endsWith("/start")) { task.state = "running"; return jsonResponse({ ok: true }); }
    if (path.endsWith("/progress")) return jsonResponse({ ok: true });
    if (path.endsWith("/renew")) return jsonResponse({ ok: true });
    if (path.endsWith("/complete")) { task.state = "completed"; return jsonResponse({ ok: true }); }
    return jsonResponse({ task });
  };
  return { calls, task, fetchImpl };
}

function fakeGateway({ closure = { ok: true } } = {}) {
  const calls = { submit: 0, status: 0, result: 0, verify: 0, reconcile: 0 };
  return {
    calls,
    list() { return [{ id: "fixture.agent", configured: true }]; },
    async submit() { calls.submit += 1; return { ok: true, executionId: "exec_worker", state: "running" }; },
    async status() { calls.status += 1; return { ok: true, state: "succeeded", terminal: true }; },
    async result() { calls.result += 1; return { ok: true, summary: "done", artifacts: ["out.txt"] }; },
    async verify({ task, executionId }) { calls.verify += 1; return { ok: true, verified: true, durable: true, taskId: task?.id, executionId, verifierId: "verifier:independent" }; },
    async reconcileTask() { calls.reconcile += 1; return closure; }
  };
}

async function runWorker({ closure } = {}) {
  const api = fakeTaskApi();
  const gateway = fakeGateway({ closure });
  const result = await runAgentTaskWorker({
    baseUrl: "https://staging.example.test",
    token: "test-token",
    workerId: "worker-closure",
    gateway,
    fetchImpl: api.fetchImpl,
    pollMs: 1,
    heartbeatEveryMs: 1_000_000,
    maxExecutionMs: 5_000
  });
  return { result, api, gateway };
}

test("the worker does not complete a task when execution closure fails", async () => {
  const { result, api, gateway } = await runWorker({ closure: { ok: false, code: "execution_store_unavailable" } });
  assert.equal(result.ok, false);
  assert.equal(result.code, "execution_store_unavailable");
  assert.equal(gateway.calls.reconcile, 1);
  assert.equal(api.calls.some((call) => call.endsWith("/complete")), false);
  assert.equal(api.task.state, "running");
});

test("the worker completes only after the execution row is closed", async () => {
  const { result, api, gateway } = await runWorker({ closure: { ok: true, durable: true, terminal: true, closed: 1 } });
  assert.equal(result.ok, true);
  assert.equal(result.status, "completed");
  assert.equal(gateway.calls.reconcile, 1);
  assert.equal(api.calls.some((call) => call.endsWith("/complete")), true);
  assert.equal(api.task.state, "completed");
});
