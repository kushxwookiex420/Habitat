/**
 * Mission 024: the provider completion guard must cover every directive form the worker accepts.
 *
 * The worker parses `agent.run` with or without the `/habitat-task` prefix. The completion route must
 * recognise both forms, or a caller could complete a provider-backed task without the durable
 * execution check.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";
import { isProviderAgentDirective, parseAgentDirective } from "../ax-agent-task-worker.mjs";

const MIGRATION_0025 = new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url);
const quiet = { log() {}, warn() {}, error() {} };

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*(select|with)/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

test("the worker parses agent.run with and without the prefix", () => {
  for (const directive of [
    "/habitat-task agent.run " + JSON.stringify({ prompt: "p" }),
    "agent.run " + JSON.stringify({ prompt: "p" })
  ]) {
    const parsed = parseAgentDirective(directive);
    assert.equal(parsed.ok, true, directive);
    assert.equal(parsed.kind, "agent.run");
  }
});

test("the completion guard recognises every provider directive form", () => {
  assert.equal(isProviderAgentDirective("/habitat-task agent.run {\"prompt\":\"p\"}"), true);
  assert.equal(isProviderAgentDirective("agent.run {\"prompt\":\"p\"}"), true);
  assert.equal(isProviderAgentDirective("   agent.run   {\"prompt\":\"p\"}"), true);
  assert.equal(isProviderAgentDirective("\n\t/habitat-task agent.run {\"prompt\":\"p\"}"), true);
  assert.equal(isProviderAgentDirective("AGENT.RUN {\"prompt\":\"p\"}"), true);
});

test("the completion guard does not fire for other kinds or prefixes", () => {
  for (const directive of [
    "/habitat-task ci.status 8f696c5a",
    "ci.status 8f696c5a",
    "/habitat-task agent.runner {}",
    "agent.running {}",
    "",
    null
  ]) {
    assert.equal(isProviderAgentDirective(directive), false, String(directive));
  }
});

async function gatewayWithDirective(directive) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION_0025, "utf8"));
  const query = queryFrom(db);
  const repository = createGatewayRepository({ query });
  await repository.initialize();
  const issued = await issueClientToken({ repository, label: "gate", scopes: ["tasks:write"] });
  assert.equal(issued.ok, true, JSON.stringify(issued));

  const seen = [];
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  registerAxGateway(app, {
    enabled: true,
    repository,
    rateLimit: { windowMs: 60_000, max: 5_000 },
    now: () => Date.now(),
    log: quiet,
    providerReconcile: (args) => {
      seen.push(args);
      return { ok: false, code: "execution_ledger_not_terminal", durable: true, terminal: false };
    },
    statusProvider: async () => ({ version: "test", commit: "test", components: { identity: { state: "persistent", name: "Ax" } } })
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();

  const taskId = "tsk_m024_guard";
  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
      "VALUES (?, 'github', ?, '1', 7, 'directive', ?, 'running', 0, NULL, NULL, NULL, NULL, ?, ?)",
    [taskId, "delivery-" + taskId, directive, new Date().toISOString(), new Date().toISOString()]
  );

  return { seen, taskId, token: issued.token, baseUrl: "http://127.0.0.1:" + server.address().port };
}

async function completeRequest(stack, body) {
  const response = await fetch(stack.baseUrl + "/ax/v1/tasks/" + stack.taskId + "/complete", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + stack.token,
      "x-ax-nonce": "nonce-" + Math.random().toString(16).slice(2),
      "x-ax-timestamp": String(Date.now())
    },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

test("an unprefixed provider directive cannot complete without durable proof", async () => {
  const stack = await gatewayWithDirective("agent.run " + JSON.stringify({ prompt: "p" }));
  const result = await completeRequest(stack, { outcome: "completed", evidence: {}, executionId: "exec_1" });
  assert.equal(stack.seen.length, 1, "the provider reconcile hook must be called");
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "execution_ledger_not_terminal");
});

test("a prefixed provider directive cannot complete without durable proof", async () => {
  const stack = await gatewayWithDirective("/habitat-task agent.run " + JSON.stringify({ prompt: "p" }));
  const result = await completeRequest(stack, { outcome: "completed", evidence: {}, executionId: "exec_1" });
  assert.equal(stack.seen.length, 1);
  assert.equal(result.status, 409);
});

test("a deterministic directive does not need the provider hook", async () => {
  const stack = await gatewayWithDirective("/habitat-task ci.status 8f696c5a");
  await completeRequest(stack, { outcome: "completed", evidence: { code: "ok" } });
  assert.equal(stack.seen.length, 0);
});
