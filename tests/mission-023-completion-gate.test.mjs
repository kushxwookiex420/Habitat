/**
 * Mission 023 P0: the provider completion gate.
 *
 * The invariant: no task may become `completed` while its provider execution is nonterminal,
 * uncertain, not durably written, unreadable or owned by another task. Every refusal must return
 * before the `/complete` request, so the test checks the audit trail as well as the return value.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";
import { claimNextTask, startTask } from "../ax-task-deliveries.mjs";
import { runAgentTaskWorker } from "../ax-agent-task-worker.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const MIGRATION_0025 = new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url);
const MIGRATION_0031 = new URL("../migrations/0031_ax_provider_executions.sql", import.meta.url);
const NOW = () => new Date().toISOString();
const PROMPT = "Summarise the recorded staging evidence and list every failed check";
const TASK = "tsk_gate_1";

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(select|with)/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function openDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION_0025, "utf8"));
  db.exec(readFileSync(MIGRATION_0031, "utf8"));
  return db;
}

function externalService({ readsBeforeOutcome = 0 } = {}) {
  const executions = new Map();
  const reads = new Map();
  const calls = { submit: 0 };
  return {
    calls,
    provider() {
      return {
        id: "fixture.agent",
        description: "external agent fixture",
        configured: true,
        missing: [],
        states: ["queued", "running", "succeeded", "failed", "cancelled"],
        capabilities: () => ["research"],
        async submit({ task, executionId }) {
          calls.submit += 1;
          const record = { state: "succeeded", summary: "done " + task.id, artifacts: ["agent-output.txt"] };
          const providerExecutionId = "ext_" + calls.submit;
          executions.set(providerExecutionId, record);
          executions.set(executionId, record);
          // Bound as running, so the worker really polls and heartbeats before the terminal read.
          return { ok: true, providerExecutionId, state: "running" };
        },
        async status(executionId) {
          const row = executions.get(executionId);
          if (!row) return { ok: false, code: "execution_not_found" };
          const seen = (reads.get(executionId) || 0) + 1;
          reads.set(executionId, seen);
          return { ok: true, state: seen > readsBeforeOutcome ? row.state : "running" };
        },
        async result(executionId) {
          const row = executions.get(executionId);
          return row ? { ok: true, summary: row.summary, artifacts: [...row.artifacts] } : { ok: false, code: "execution_not_found" };
        },
        async cancel() { return { ok: true }; },
        async health() { return { ok: true, configured: true }; }
      };
    }
  };
}

const verifier = {
  verify: async ({ task, executionId }) => ({ verified: true, durable: true, taskId: task?.id, executionId, verifierId: "verifier:independent", reason: null })
};

async function app({ store = true, service: provided = null } = {}) {
  const db = openDb();
  const query = queryFrom(db);
  const repository = createGatewayRepository({ query });
  await repository.initialize();
  const issued = await issueClientToken({ repository, label: "gate", scopes: ["tasks:write"] });
  assert.equal(issued.ok, true, JSON.stringify(issued));

  const executionStore = store ? createProviderExecutionStore({ query }) : null;
  const service = provided || externalService();
  const gateway = createAgentProviderGateway({
    providers: [service.provider()],
    verifier,
    executionStore,
    executionEnabled: true,
    maxRetries: 0,
    maxConcurrent: 4,
    timeoutMs: 60_000,
    audit: []
  });

  const expressApp = express();
  expressApp.use(express.json({ limit: "64kb" }));
  registerAxGateway(expressApp, {
    enabled: true,
    repository,
    rateLimit: { windowMs: 60_000, max: 5_000 },
    now: () => Date.now(),
    log: quiet,
    providerReconcile: (args) => gateway.reconcileTask(args),
    statusProvider: async () => ({ version: "test", commit: "test", components: { identity: { state: "persistent", name: "Ax" } } })
  });
  const server = await new Promise((resolve) => {
    const instance = expressApp.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();

  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
      "VALUES (?, 'github', ?, '1', 149, 'directive', ?, 'queued', 0, NULL, NULL, NULL, NULL, ?, ?)",
    [TASK, "delivery-" + TASK, "/habitat-task agent.run " + JSON.stringify({ prompt: PROMPT, scope: ["research"] }), NOW(), NOW()]
  );

  return {
    db, query, repository, gateway, executionStore, service,
    token: issued.token,
    clientId: issued.clientId,
    baseUrl: "http://127.0.0.1:" + server.address().port,
    server
  };
}

function workerGateway(base, override = {}) {
  return {
    submit: (...args) => base.submit(...args),
    status: (...args) => base.status(...args),
    result: (...args) => base.result(...args),
    verify: (...args) => base.verify(...args),
    list: () => base.list(),
    reconcileTask: (...args) => base.reconcileTask(...args),
    ...override
  };
}

function run(stack, gateway, extra = {}) {
  return runAgentTaskWorker({
    baseUrl: stack.baseUrl,
    token: stack.token,
    workerId: "worker-gate",
    gateway,
    pollMs: 10,
    heartbeatEveryMs: 60_000,
    leaseMs: 120_000,
    ...extra
  });
}

async function taskRow(query) {
  return (await query("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [TASK]))[0] || null;
}

async function completionCalls(stack) {
  const audit = await stack.repository.listAudit({ limit: 100 });
  return audit.filter((entry) => entry.path.endsWith("/complete") && entry.status === 200);
}

async function expectRefusal(stack, gateway, code) {
  const outcome = await run(stack, gateway);
  assert.equal(outcome.ok, false, JSON.stringify(outcome));
  assert.equal(outcome.code, code, JSON.stringify(outcome));
  const saved = await taskRow(stack.query);
  assert.equal(saved.state, "running", "the task stays running so the lease sweep can recover it");
  assert.deepEqual(await completionCalls(stack), [], "no /complete request may be sent under a refusal");
  return outcome;
}

test("a missing reconcileTask refuses completion", async () => {
  const stack = await app();
  await expectRefusal(stack, workerGateway(stack.gateway, { reconcileTask: undefined }), "execution_ledger_unavailable");
  assert.equal(stack.service.calls.submit, 1);
  stack.db.close();
});

test("a non-durable closure refuses completion", async () => {
  const stack = await app();
  await expectRefusal(
    stack,
    workerGateway(stack.gateway, { reconcileTask: async () => ({ ok: true, durable: false, terminal: true }) }),
    "execution_ledger_not_durable"
  );
  stack.db.close();
});

test("a missing execution store refuses completion", async () => {
  const stack = await app({ store: false });
  const outcome = await run(stack, workerGateway(stack.gateway));
  assert.equal(outcome.ok, false, JSON.stringify(outcome));
  assert.equal(outcome.code, "execution_store_unavailable");
  assert.equal((await taskRow(stack.query)).state, "running");
  assert.deepEqual(await completionCalls(stack), []);
  stack.db.close();
});

test("an unreadable ledger refuses completion", async () => {
  const stack = await app();
  await expectRefusal(
    stack,
    workerGateway(stack.gateway, { reconcileTask: async () => { const error = new Error("ledger down"); error.code = "execution_store_unavailable"; throw error; } }),
    "execution_store_unavailable"
  );
  stack.db.close();
});

test("a ledger that still reads nonterminal refuses completion", async () => {
  const stack = await app();
  await expectRefusal(
    stack,
    workerGateway(stack.gateway, { reconcileTask: async () => ({ ok: true, durable: true, terminal: false }) }),
    "execution_ledger_not_terminal"
  );
  stack.db.close();
});

test("an execution row owned by another task is never reconciled", async () => {
  const stack = await app();
  const store = stack.executionStore;
  await store.claim({ executionId: "exec_foreign", providerId: "fixture.agent", taskId: "tsk_other", idempotencyKey: "delivery:tsk_other", intent: "digest" });
  const outcome = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "completed", executionId: "exec_foreign" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "execution_task_mismatch");
  assert.equal((await store.get("exec_foreign")).state, "dispatching", "the foreign row is untouched");
  stack.db.close();
});

test("a dispatching execution is never converted to success", async () => {
  const stack = await app();
  const store = stack.executionStore;
  await store.claim({ executionId: "exec_disp", providerId: "fixture.agent", taskId: TASK, idempotencyKey: "delivery:" + TASK, intent: "digest" });
  const outcome = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "completed", executionId: "exec_disp" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.terminal, false);
  assert.equal(outcome.code, "execution_ledger_not_terminal");
  assert.equal((await store.get("exec_disp")).state, "dispatching");
  stack.db.close();
});

test("reconciliation never upgrades a running or dispatching execution", async () => {
  const stack = await app();
  const store = stack.executionStore;
  await store.claim({ executionId: "exec_running", providerId: "fixture.agent", taskId: TASK, idempotencyKey: "delivery:" + TASK, intent: "digest" });
  await store.bind({ executionId: "exec_running", providerExecutionId: "ext_1", state: "running" });
  await store.claim({ executionId: "exec_uncertain", providerId: "fixture.agent", taskId: TASK, idempotencyKey: "delivery:" + TASK + ":2", intent: "digest" });
  const outcome = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "completed", executionId: "exec_running" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.terminal, false);
  assert.equal(outcome.code, "execution_ledger_not_terminal");
  assert.equal((await store.get("exec_running")).state, "running");
  assert.equal((await store.get("exec_uncertain")).state, "dispatching");
  stack.db.close();
});

test("a readback failure after a successful write is a refusal", async () => {
  const stack = await app();
  const store = stack.executionStore;
  await store.claim({ executionId: "exec_readback", providerId: "fixture.agent", taskId: TASK, idempotencyKey: "delivery:" + TASK, intent: "digest" });
  await store.bind({ executionId: "exec_readback", providerExecutionId: "ext_1", state: "running" });
  const broken = {
    get: store.get, close: store.close, closeForTask: store.closeForTask, claim: store.claim,
    listForTask: async () => { const error = new Error("readback failed"); error.code = "execution_store_unavailable"; throw error; }
  };
  const gateway = createAgentProviderGateway({
    providers: [stack.service.provider()],
    verifier,
    executionStore: broken,
    executionEnabled: true,
    maxRetries: 0,
    maxConcurrent: 4,
    timeoutMs: 60_000,
    audit: []
  });
  const outcome = await gateway.reconcileTask({ taskId: TASK, outcome: "completed" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "execution_store_unavailable");
  stack.db.close();
});

test("closure is idempotent across a restart", async () => {
  const stack = await app();
  const store = stack.executionStore;
  await store.claim({ executionId: "exec_idem", providerId: "fixture.agent", taskId: TASK, idempotencyKey: "delivery:" + TASK, intent: "digest" });
  await store.bind({ executionId: "exec_idem", providerExecutionId: "ext_1", state: "succeeded" });
  await store.saveResult({ executionId: "exec_idem", summary: "durable result", artifacts: ["artifact:task/result.txt"] });
  await store.saveVerification({ executionId: "exec_idem", verified: true, verifierId: "verifier:independent" });
  const first = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "completed", executionId: "exec_idem" });
  assert.equal(first.ok, true);
  assert.equal(first.terminal, true);
  const second = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "completed", executionId: "exec_idem" });
  assert.equal(second.ok, true);
  const third = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "failed", executionId: "exec_idem" });
  assert.equal(third.ok, true, "a terminal row is not rewritten");
  assert.equal((await store.get("exec_idem")).state, "succeeded");
  stack.db.close();
});

test("reconciliation refuses a potentially truncated execution ledger", async () => {
  const stack = await app();
  const realList = stack.executionStore.listForTask.bind(stack.executionStore);
  stack.executionStore.listForTask = async () => Array.from({ length: 500 }, (_, index) => ({
    executionId: "exec_" + index,
    taskId: TASK,
    state: "succeeded",
    verified: true,
    verifierId: "verifier:independent",
    result: { summary: "done", artifacts: [] }
  }));
  const outcome = await stack.gateway.reconcileTask({ taskId: TASK, outcome: "completed", executionId: "exec_0" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "execution_ledger_overflow");
  stack.executionStore.listForTask = realList;
  stack.db.close();
});

test("the generic completion route refuses a provider task without durable verification", async () => {
  const stack = await app();
  const claimed = await claimNextTask({ query: stack.query, owner: stack.clientId, now: () => Date.now() });
  assert.equal(claimed.ok, true);
  await startTask({ query: stack.query, taskId: TASK, owner: stack.clientId, now: () => Date.now() });
  // Leading whitespace must not turn a provider-backed directive into an unguarded generic task.
  await stack.query("UPDATE habitat_ax_task_deliveries SET directive = ? WHERE delivery_id = ?", [
    "  /habitat-task agent.run " + JSON.stringify({ prompt: PROMPT, scope: ["research"] }), TASK
  ]);
  await stack.executionStore.claim({
    executionId: "exec_forged", providerId: "fixture.agent", taskId: TASK,
    idempotencyKey: "delivery:" + TASK, intent: "digest"
  });
  await stack.executionStore.bind({ executionId: "exec_forged", providerExecutionId: "ext_forged", state: "succeeded" });
  const response = await fetch(stack.baseUrl + "/ax/v1/tasks/" + TASK + "/complete", {
    method: "POST",
    headers: {
      authorization: "Bearer " + stack.token,
      "content-type": "application/json",
      "x-ax-nonce": "forged-completion-nonce-0001",
      "x-ax-timestamp": String(Date.now())
    },
    body: JSON.stringify({ outcome: "completed", evidence: { executionId: "exec_forged", verified: true } })
  });
  const payload = await response.json();
  assert.equal(response.status, 409);
  assert.equal(payload.code, "execution_not_verified");
  assert.equal((await taskRow(stack.query)).state, "running");
  assert.equal((await stack.executionStore.get("exec_forged")).verified, false);
  assert.deepEqual(await completionCalls(stack), []);
  stack.db.close();
});

test("a completed replay issues no second provider submission", async () => {
  const stack = await app();
  const first = await run(stack, workerGateway(stack.gateway));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(stack.service.calls.submit, 1);
  const replay = await run(stack, workerGateway(stack.gateway));
  assert.equal(replay.ok, true);
  assert.equal(replay.status, "idle");
  assert.equal(stack.service.calls.submit, 1, "the replay adopts no new execution");
  assert.equal((await taskRow(stack.query)).state, "completed");
  stack.db.close();
});

/* ── lease renewal, ownership loss and graceful shutdown ─────────────────────────────────────── */

async function auditPaths(stack) {
  const audit = await stack.repository.listAudit({ limit: 200 });
  return audit.map((entry) => entry.path + " " + entry.status);
}

test("a long provider poll renews the lease before it expires", async () => {
  const service = externalService({ readsBeforeOutcome: 50 });
  const stack = await app({ service });
  const outcome = await run(stack, workerGateway(stack.gateway), { pollMs: 5, heartbeatEveryMs: 5 });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.status, "completed");
  const paths = await auditPaths(stack);
  assert.ok(paths.some((entry) => entry.endsWith("/renew 200")), "at least one renewal: " + paths.join(","));
  const saved = await taskRow(stack.query);
  assert.equal(saved.state, "completed");
  assert.equal(saved.lease_expires_at, null);
  stack.db.close();
});

test("a transient renewal failure does not stop a healthy execution", async () => {
  const service = externalService({ readsBeforeOutcome: 2 });
  const stack = await app({ service });
  const failingRenew = async (url, init) => {
    if (String(url).endsWith("/renew")) {
      return new Response(JSON.stringify({ code: "gateway_request_failed" }), {
        status: 500,
        headers: { "content-type": "application/json" }
      });
    }
    return fetch(url, init);
  };
  const outcome = await run(stack, workerGateway(stack.gateway), {
    pollMs: 5, heartbeatEveryMs: 5, fetchImpl: failingRenew
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.status, "completed");
  stack.db.close();
});

test("a lost lease stops the worker before completion", async () => {
  const service = externalService({ readsBeforeOutcome: 100 });
  const stack = await app({ service });
  const refusedRenew = async (url, init) => {
    if (String(url).endsWith("/renew")) {
      return new Response(JSON.stringify({ code: "lease_not_held" }), {
        status: 409,
        headers: { "content-type": "application/json" }
      });
    }
    return fetch(url, init);
  };
  const outcome = await run(stack, workerGateway(stack.gateway), {
    pollMs: 5, heartbeatEveryMs: 5, fetchImpl: refusedRenew, maxExecutionMs: 5000
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "lease_lost");
  assert.equal((await taskRow(stack.query)).state, "running");
  assert.deepEqual(await completionCalls(stack), []);
  stack.db.close();
});

test("a shutdown request leaves the execution for lease recovery", async () => {
  const service = externalService({ readsBeforeOutcome: 100 });
  const stack = await app({ service });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  const outcome = await run(stack, workerGateway(stack.gateway), {
    pollMs: 5, heartbeatEveryMs: 5, maxExecutionMs: 5000, signal: controller.signal
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "worker_shutdown");
  assert.equal((await taskRow(stack.query)).state, "running");
  assert.deepEqual(await completionCalls(stack), []);
  stack.db.close();
});
