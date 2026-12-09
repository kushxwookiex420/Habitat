import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { createGatewayRepository } from "../d1-gateway-repository.mjs";
import { issueClientToken, registerAxGateway } from "../ax-gateway.mjs";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";
import { sweepExpiredLeases } from "../ax-task-deliveries.mjs";
import { parseAgentDirective, runAgentTaskWorker } from "../ax-agent-task-worker.mjs";

const quiet = { log() {}, warn() {}, error() {} };
const MIGRATION_0025 = new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url);
const MIGRATION_0031 = new URL("../migrations/0031_ax_provider_executions.sql", import.meta.url);
const NOW = () => new Date().toISOString();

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

/**
 * A provider that lives outside the Habitat process. Its submit count and execution state survive a
 * new gateway object, which is what makes an adoption test meaningful.
 */
function externalService({ outcome = "succeeded", readsBeforeOutcome = 1, configured = true, capabilities = ["research"] } = {}) {
  const executions = new Map();
  const reads = new Map();
  const calls = { submit: 0, status: 0, result: 0 };
  function provider(overrides = {}) {
    return {
      id: "fixture.agent",
      description: "external agent fixture",
      configured,
      missing: configured ? [] : ["fixture API key"],
      states: ["queued", "running", "succeeded", "failed", "cancelled"],
      capabilities: () => capabilities,
      async submit({ task, executionId }) {
        calls.submit += 1;
        const providerExecutionId = "ext_" + calls.submit;
        const record = { state: "running", summary: "agent finished " + task.id, artifacts: ["agent-output.txt"], task };
        executions.set(providerExecutionId, record);
        executions.set(executionId, record);
        return { ok: true, providerExecutionId, state: "running" };
      },
      async status(executionId) {
        calls.status += 1;
        const row = executions.get(executionId);
        if (!row) return { ok: false, code: "execution_not_found" };
        const seen = (reads.get(executionId) || 0) + 1;
        reads.set(executionId, seen);
        if (seen > readsBeforeOutcome) row.state = outcome;
        return { ok: true, state: row.state, progress: seen };
      },
      async result(executionId) {
        calls.result += 1;
        const row = executions.get(executionId);
        return row
          ? { ok: true, summary: row.summary, artifacts: [...row.artifacts] }
          : { ok: false, code: "execution_not_found" };
      },
      async cancel() { return { ok: true }; },
      async health() { return { ok: configured, configured }; },
      ...overrides
    };
  }
  return {
    calls, executions,
    setState(executionId, state) {
      const row = executions.get(executionId);
      if (row) row.state = state;
    },
    provider
  };
}

function verifier({ verdict = true } = {}) {
  const state = { calls: 0, verdict };
  return {
    state,
    verify: async ({ task, executionId }) => {
      state.calls += 1;
      return {
        verified: state.verdict,
        durable: true,
        verifierId: "verifier:independent",
        taskId: task?.id,
        executionId,
        reason: state.verdict ? null : "recomputed evidence does not match"
      };
    }
  };
}

async function app({ service = externalService(), check = verifier(), store = true } = {}) {
  const db = openDb();
  const query = queryFrom(db);
  const repository = createGatewayRepository({ query });
  await repository.initialize();

  const issued = await issueClientToken({ repository, label: "agent-worker", scopes: ["tasks:write"] });
  assert.equal(issued.ok, true, JSON.stringify(issued));

  const executionStore = store ? createProviderExecutionStore({ query }) : null;
  const gateway = createAgentProviderGateway({
    providers: [service.provider()],
    verifier: check,
    executionStore,
    maxRetries: 0,
    maxConcurrent: 4,
    timeoutMs: 60_000,
    audit: []
  });

  const expressApp = express();
  expressApp.use(express.json({ limit: "64kb", verify: (req, _res, buffer) => { req.rawBody = buffer.toString("utf8"); } }));
  registerAxGateway(expressApp, {
    enabled: true,
    repository,
    rateLimit: { windowMs: 60_000, max: 5_000 },
    now: () => Date.now(),
    log: quiet,
    statusProvider: async () => ({ version: "test", commit: "test", components: { identity: { state: "persistent", name: "Ax" } } })
  });
  const server = await new Promise((resolve) => {
    const instance = expressApp.listen(0, "127.0.0.1", () => resolve(instance));
  });
  server.unref();

  return {
    db, query, repository, gateway, executionStore, service, check,
    token: issued.token,
    clientId: issued.clientId,
    baseUrl: "http://127.0.0.1:" + server.address().port,
    server
  };
}

async function seed(query, { taskId = "tsk_worker_1", directive, state = "queued" } = {}) {
  await query(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, lease_owner, lease_expires_at, mission_id, last_error, created_at, updated_at) " +
    "VALUES (?, 'github', ?, '1', 149, 'directive', ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?)",
    [taskId, "delivery-" + taskId, directive, state, NOW(), NOW()]
  );
  return taskId;
}

function directive(body) {
  return "/habitat-task agent.run " + JSON.stringify(body);
}

async function row(query, taskId) {
  return (await query("SELECT * FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [taskId]))[0] || null;
}

const PROMPT = "Summarise the recorded staging evidence and list every failed check";

test("the directive parser accepts one explicit agent.run JSON body and nothing else", () => {
  const parsed = parseAgentDirective(directive({ prompt: PROMPT, scope: ["research"] }));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.request.scope, ["research"]);
  assert.equal(parseAgentDirective("ci.status " + "a".repeat(40)).code, "unsupported_task_kind");
  assert.equal(parseAgentDirective("/habitat-task agent.run not-json").code, "agent_request_invalid_json");
  assert.equal(parseAgentDirective(directive({ prompt: "" })).code, "agent_prompt_required");
  assert.equal(parseAgentDirective(directive({ prompt: PROMPT, scope: ["deploy.production"] })).code, "agent_scope_unknown");
});

test("one authenticated tick claims, dispatches, proves progress and persists a verified completion", async () => {
  const stack = await app();
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT, scope: ["research"] }) });

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-1",
    gateway: stack.gateway, pollMs: 10, heartbeatEveryMs: 60_000, leaseMs: 120_000
  });

  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.taskId, taskId);
  assert.ok(outcome.executionId.startsWith("exec_"));
  assert.ok(outcome.acknowledgedAt);
  assert.equal(stack.service.calls.submit, 1);
  assert.equal(stack.check.state.calls, 1);

  const saved = await row(stack.query, taskId);
  assert.equal(saved.state, "completed");
  assert.equal(saved.lease_owner, stack.clientId, "the authenticated client is the lease owner");
  assert.equal(saved.attempts, 1);
  assert.equal(saved.lease_expires_at, null, "completion releases the lease");
  const evidence = JSON.parse(saved.last_error);
  assert.equal(evidence.executionId, outcome.executionId);
  assert.equal(evidence.providerId, "fixture.agent");
  assert.equal(evidence.verified, true);
  assert.equal(evidence.verifierId, "verifier:independent");

  const audit = await stack.repository.listAudit({ limit: 50 });
  const acknowledged = audit.find((entry) => entry.path.endsWith("/claim-next") && entry.status === 200);
  const started = audit.find((entry) => entry.path.endsWith("/start") && entry.status === 200);
  const completed = audit.find((entry) => entry.path.endsWith("/complete") && entry.status === 200);
  assert.ok(acknowledged, "the acknowledgment went through the authenticated gateway route");
  assert.ok(started, "execution started only through the separate authenticated start route");
  assert.ok(completed, "the completion went through the authenticated gateway route");
  assert.equal(audit.some((entry) => entry.outcome === "gateway_scope_required"), false);
  stack.db.close();
});

test("a failed provider execution is persisted as failed, never completed", async () => {
  const service = externalService({ outcome: "failed" });
  const stack = await app({ service });
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT }) });

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-2",
    gateway: stack.gateway, pollMs: 10, heartbeatEveryMs: 60_000
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "agent_execution_failed");
  const saved = await row(stack.query, taskId);
  assert.equal(saved.state, "failed");
  assert.match(saved.last_error, /agent_execution_failed/);
  assert.equal(stack.check.state.calls, 0, "a failed execution is never sent to the verifier");
  stack.db.close();
});

test("a provider result the verifier refuses fails the task instead of completing it", async () => {
  const check = verifier({ verdict: false });
  const stack = await app({ check });
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT }) });

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-3",
    gateway: stack.gateway, pollMs: 10, heartbeatEveryMs: 60_000
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "verification_refused");
  const saved = await row(stack.query, taskId);
  assert.equal(saved.state, "failed");
  const evidence = JSON.parse(saved.last_error);
  assert.equal(evidence.code, "verification_refused");
  assert.equal(evidence.verified, undefined);
  stack.db.close();
});

test("a scope the provider was not granted is refused before any external call", async () => {
  const stack = await app();
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT, scope: ["workspace.edit"] }) });

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-4",
    gateway: stack.gateway, pollMs: 10
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "scope_not_granted");
  assert.equal(stack.service.calls.submit, 0);
  const saved = await row(stack.query, taskId);
  assert.equal(saved.state, "failed");
  stack.db.close();
});

test("an unconfigured provider fails closed without dispatch or completion claims", async () => {
  const service = externalService({ configured: false });
  const stack = await app({ service });
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT }) });

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-5",
    gateway: stack.gateway, pollMs: 10
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "provider_unavailable");
  assert.equal(service.calls.submit, 0);
  assert.equal((await row(stack.query, taskId)).state, "failed");
  stack.db.close();
});

test("an unsupported task kind is parked as blocked and is never executed", async () => {
  const stack = await app();
  const taskId = await seed(stack.query, { directive: "run.shell rm -rf /" });

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-6",
    gateway: stack.gateway, pollMs: 10
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.code, "unsupported_task_kind");
  assert.equal(stack.service.calls.submit, 0);
  assert.equal((await row(stack.query, taskId)).state, "blocked");
  stack.db.close();
});

test("a reclaimed lease adopts the same execution and never starts a second one", async () => {
  const service = externalService({ readsBeforeOutcome: 1 });
  const stack = await app({ service });
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT }) });

  // The first process dispatches and then dies before it can report anything.
  const first = await stack.gateway.submit({
    provider: "fixture.agent",
    taskId,
    idempotencyKey: "delivery:" + taskId,
    scope: [],
    task: { id: taskId, prompt: PROMPT, artifactName: null, source: "habitat-agent-worker" }
  });
  assert.equal(first.ok, true);
  assert.equal(service.calls.submit, 1);
  service.setState(first.executionId, "succeeded");

  // The lease expires and the sweep returns the same delivery to the queue.
  await stack.query("UPDATE habitat_ax_task_deliveries SET state = 'running', lease_owner = 'dead-worker', lease_expires_at = ? WHERE delivery_id = ?", ["2000-01-01T00:00:00.000Z", taskId]);
  const swept = await sweepExpiredLeases({ query: stack.query });
  assert.deepEqual(swept.requeued, [taskId]);

  // A fresh process with an empty in-memory gateway map adopts from the durable store.
  const restarted = createAgentProviderGateway({
    providers: [service.provider()],
    verifier: stack.check,
    executionStore: stack.executionStore,
    maxRetries: 0,
    audit: []
  });
  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-restarted",
    gateway: restarted, pollMs: 10, heartbeatEveryMs: 60_000
  });

  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.executionId, first.executionId);
  assert.equal(service.calls.submit, 1, "one delivery, one external execution, across a restart");
  assert.equal(stack.check.state.calls, 1);
  assert.equal((await row(stack.query, taskId)).state, "completed");
  stack.db.close();
});

test("a lost lease stops the worker before it writes a terminal state", async () => {
  const service = externalService({ outcome: "running", readsBeforeOutcome: 1_000_000 });
  const stack = await app({ service });
  const taskId = await seed(stack.query, { directive: directive({ prompt: PROMPT }) });

  let expireAfterDispatch = false;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/progress") && String(init.body || "").includes("dispatched")) {
      expireAfterDispatch = true;
    }
    const response = await fetch(url, init);
    if (expireAfterDispatch) {
      expireAfterDispatch = false;
      await stack.query("UPDATE habitat_ax_task_deliveries SET lease_expires_at = ? WHERE delivery_id = ?", ["2000-01-01T00:00:00.000Z", taskId]);
    }
    return response;
  };

  const outcome = await runAgentTaskWorker({
    baseUrl: stack.baseUrl, token: stack.token, workerId: "worker-7",
    gateway: stack.gateway, fetchImpl, pollMs: 20, heartbeatEveryMs: 1, maxExecutionMs: 3_000, leaseMs: 60_000
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "lease_lost");
  const saved = await row(stack.query, taskId);
  assert.equal(saved.state, "running");
  assert.equal(saved.lease_expires_at, "2000-01-01T00:00:00.000Z");
  assert.equal(service.calls.submit, 1);
  stack.db.close();
});

test("invalid worker configuration fails before any network access", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error("must not be called"); };
  const missingToken = await runAgentTaskWorker({ baseUrl: "https://staging.example.test", token: "", workerId: "w", gateway: {}, fetchImpl });
  assert.equal(missingToken.code, "worker_token_missing");
  const insecure = await runAgentTaskWorker({ baseUrl: "http://staging.example.test", token: "t", workerId: "w", gateway: {}, fetchImpl });
  assert.equal(insecure.code, "worker_base_url_insecure");
  assert.equal(called, false);
});

test("the CLI refuses before claiming when the activation gate or provider is missing", async () => {
  const { resolveAgentWorkerConfig } = await import("../scripts/habitat-agent-worker.mjs");
  const base = {
    HABITAT_BASE_URL: "https://staging.example.test",
    HABITAT_WORKER_TOKEN: "token",
    WORKER_ID: "worker-config",
    HABITAT_AGENT_ARTIFACTS_DIR: "/tmp/artifacts",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    HABITAT_STAGING_HOST: "staging.example.test",
    HABITAT_PRODUCTION_HOST: "habitat.example.test",
    HABITAT_STAGING_D1_DATABASE_ID: "11111111-2222-4333-8444-555555555555",
    HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: "11111111-2222-4333-8444-555555555555",
    HABITAT_PRODUCTION_D1_DATABASE_ID: "99999999-8888-4777-8666-555555555555",
    HABITAT_D1_API_TOKEN: "d1-token",
    HABITAT_AGENT_PROVIDER: "openhands"
  };
  const disabled = resolveAgentWorkerConfig({ ...base });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, "agent_worker_configuration_incomplete");
  assert.ok(disabled.missing.includes("HABITAT_PROVIDER_EXECUTION_ENABLED=true"));

  const sameDatabase = resolveAgentWorkerConfig({
    ...base,
    HABITAT_PROVIDER_EXECUTION_ENABLED: "true",
    HABITAT_OPENHANDS_BASE_URL: "https://agents.example.test",
    HABITAT_OPENHANDS_API_KEY: "key",
    HABITAT_STAGING_D1_DATABASE_ID: base.HABITAT_PRODUCTION_D1_DATABASE_ID,
    HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: base.HABITAT_PRODUCTION_D1_DATABASE_ID
  });
  assert.equal(sameDatabase.code, "agent_worker_staging_database_equals_production");

  const noKey = resolveAgentWorkerConfig({ ...base, HABITAT_PROVIDER_EXECUTION_ENABLED: "true", HABITAT_OPENHANDS_BASE_URL: "https://agents.example.test" });
  assert.equal(noKey.code, "agent_worker_configuration_incomplete");
  assert.ok(noKey.missing.includes("HABITAT_OPENHANDS_API_KEY"));

  const unknown = resolveAgentWorkerConfig({ ...base, HABITAT_PROVIDER_EXECUTION_ENABLED: "true", HABITAT_AGENT_PROVIDER: "browser" });
  assert.equal(unknown.code, "agent_provider_unsupported");

  const cloud = resolveAgentWorkerConfig({
    ...base, HABITAT_PROVIDER_EXECUTION_ENABLED: "true",
    HABITAT_OPENHANDS_BASE_URL: "https://app.all-hands.dev", HABITAT_OPENHANDS_API_KEY: "key"
  });
  assert.equal(cloud.code, "agent_provider_unconfigured");

  const ready = resolveAgentWorkerConfig({
    ...base, HABITAT_PROVIDER_EXECUTION_ENABLED: "true",
    HABITAT_OPENHANDS_BASE_URL: "https://agents.staging.example.test", HABITAT_OPENHANDS_API_KEY: "key"
  });
  assert.equal(ready.ok, false, JSON.stringify(ready));
  assert.equal(ready.code, "agent_artifact_verifier_unconfigured");
});

test("file artifact verification fails closed without durable task/execution provenance", async () => {
  const { createFileArtifactVerifier } = await import("../ax-agent-task-worker.mjs");
  const verify = createFileArtifactVerifier();
  const result = { artifacts: ["unrelated-existing-file.txt"] };
  const refused = await verify.verify({ task: { id: "task-1" }, result, executionId: "exec-1" });
  assert.equal(refused.verified, false);
  assert.equal(refused.durable, false);
  assert.equal(refused.reason, "artifact_provenance_unavailable");
});

test("file artifact verification requires a durable manifest bound to the exact task and execution", async () => {
  const { createFileArtifactVerifier } = await import("../ax-agent-task-worker.mjs");
  const calls = [];
  const verify = createFileArtifactVerifier({
    verifyArtifact: async (input) => {
      calls.push(input);
      return { verified: true, durable: true, taskId: input.taskId, executionId: input.executionId };
    }
  });
  const result = { artifacts: ["task-1/report.txt"] };
  const accepted = await verify.verify({ task: { id: "task-1" }, result, executionId: "exec-1" });
  assert.equal(accepted.verified, true);
  assert.equal(accepted.durable, true);
  assert.deepEqual(calls, [{ taskId: "task-1", executionId: "exec-1", artifacts: ["task-1/report.txt"] }]);

  const wrongOwner = createFileArtifactVerifier({
    verifyArtifact: async () => ({ verified: true, durable: true, taskId: "other-task", executionId: "exec-1" })
  });
  const ownerRefused = await wrongOwner.verify({ task: { id: "task-1" }, result, executionId: "exec-1" });
  assert.equal(ownerRefused.verified, false);
  assert.equal(ownerRefused.reason, "artifact_owner_mismatch");

  const wrongExecution = createFileArtifactVerifier({
    verifyArtifact: async () => ({ verified: true, durable: true, taskId: "task-1", executionId: "other-exec" })
  });
  const executionRefused = await wrongExecution.verify({ task: { id: "task-1" }, result, executionId: "exec-1" });
  assert.equal(executionRefused.verified, false);
  assert.equal(executionRefused.reason, "artifact_owner_mismatch");

  const localOnly = createFileArtifactVerifier({
    verifyArtifact: async () => ({ verified: true, durable: false, taskId: "task-1", executionId: "exec-1" })
  });
  const durabilityRefused = await localOnly.verify({ task: { id: "task-1" }, result, executionId: "exec-1" });
  assert.equal(durabilityRefused.verified, false);
  assert.equal(durabilityRefused.reason, "artifact_not_durable");
});

test("file artifact verification rejects duplicate and excessive provider artifact claims", async () => {
  const { createFileArtifactVerifier, MAX_ARTIFACTS } = await import("../ax-agent-task-worker.mjs");
  const verify = createFileArtifactVerifier({
    verifyArtifact: async ({ taskId, executionId }) => ({ verified: true, durable: true, taskId, executionId })
  });
  const duplicate = await verify.verify({ task: { id: "task-1" }, executionId: "exec-1", result: { artifacts: ["a.txt", "a.txt"] } });
  assert.equal(duplicate.verified, false);
  assert.equal(duplicate.reason, "artifact_duplicate");
  const excessive = await verify.verify({ task: { id: "task-1" }, executionId: "exec-1", result: { artifacts: Array.from({ length: MAX_ARTIFACTS + 1 }, (_, i) => "f" + i) } });
  assert.equal(excessive.verified, false);
  assert.equal(excessive.reason, "artifacts_missing_or_excessive");
});
