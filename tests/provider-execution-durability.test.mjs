import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { createProviderExecutionStore, PROVIDER_EXECUTION_TABLE } from "../d1-provider-execution-repository.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = path.join(ROOT, "migrations", "0031_ax_provider_executions.sql");
const FIXTURE = path.join(ROOT, "tests", "fixtures", "provider-durability-child.mjs");

/** A row-shaped query over `node:sqlite`, the same contract the D1 HTTP adapter exposes. */
function createQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/returning/i.test(sql) || /^\s*(select|with)/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
}

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION, "utf8"));
  return { db, store: createProviderExecutionStore({ query: createQuery(db) }) };
}

/**
 * One external executor shared by every gateway instance in a test. A real provider is outside the
 * Habitat process, so its state and its submit count survive the gateway objects that use it.
 */
function externalService({ state = "running", summary = "external inference", artifacts = ["external.txt"] } = {}) {
  const executions = new Map();
  const calls = { submit: 0, status: 0, result: 0, cancel: 0 };
  function provider() {
    return {
      id: "fixture.agent",
      description: "external executor for restart tests",
      configured: true,
      states: ["queued", "running", "succeeded", "failed", "cancelled"],
      capabilities: () => ["research"],
      async submit({ task, executionId }) {
        calls.submit += 1;
        const providerExecutionId = "ext_" + calls.submit;
        const record = { state, summary, task };
        executions.set(providerExecutionId, record);
        // A provider that also recognises the deterministic id it was sent lets a restarted gateway
        // reconcile an ambiguous dispatch without a second inference.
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
        return row ? { ok: true, summary: row.summary, artifacts: [...artifacts] } : { ok: false, code: "execution_not_found" };
      },
      async cancel(executionId) {
        calls.cancel += 1;
        const row = executions.get(executionId);
        if (row) row.state = "cancelled";
        return { ok: true };
      },
      async health() {
        return { ok: true, configured: true };
      }
    };
  }
  return { calls, executions, provider };
}

function independentVerifier() {
  const verifier = {
    calls: 0,
    async verify({ task, executionId }) {
      verifier.calls += 1;
      return { verified: true, durable: true, taskId: task?.id, executionId, verifierId: "verifier:independent" };
    }
  };
  return verifier;
}

function gateway({ provider, store, verifier = independentVerifier() }) {
  return { gateway: createAgentProviderGateway({ providers: [provider], verifier, executionStore: store, maxRetries: 0, audit: [] }), verifier };
}

const REQUEST = Object.freeze({
  provider: "fixture.agent",
  taskId: "cmd_durable_1",
  idempotencyKey: "command:cmd_durable_1:attempt:0",
  scope: ["research"],
  task: { prompt: "Run exactly one external inference" }
});

test("migration 0031 adds only the provider execution table and its indexes", () => {
  const { db } = database();
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(PROVIDER_EXECUTION_TABLE);
  assert.ok(table, "provider execution table exists");
  assert.match(String(table.sql), /PRIMARY KEY/i);
  assert.match(String(table.sql), /UNIQUE \(provider_id, idempotency_key, attempt\)/i);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?").all(PROVIDER_EXECUTION_TABLE).map(row => row.name);
  assert.ok(indexes.includes(PROVIDER_EXECUTION_TABLE + "_provider_state"));
  assert.ok(indexes.includes(PROVIDER_EXECUTION_TABLE + "_task"));
  // Re-applying the migration (a runner replay) is a no-op, not an error.
  db.exec(readFileSync(MIGRATION, "utf8"));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = ?").get(PROVIDER_EXECUTION_TABLE).count, 1);
  db.close();
});

test("the dispatch intent is durable before the provider is called", async () => {
  const { db, store } = database();
  const service = externalService();
  const provider = service.provider();
  const submit = provider.submit;
  let observed = null;
  provider.submit = async args => {
    observed = await store.get(args.executionId);
    return submit(args);
  };
  const { gateway: gw } = gateway({ provider, store });
  const submitted = await gw.submit(REQUEST);
  assert.equal(submitted.ok, true);
  assert.equal(observed?.state, "dispatching", "the row must exist before the external call");
  const record = await store.get(submitted.executionId);
  assert.equal(record.state, "running");
  assert.equal(record.providerExecutionId, "ext_1");
  assert.equal(record.intentDigest.startsWith("sha256:"), true);
  db.close();
});

test("a restart after dispatch adopts the record and never submits again", async () => {
  const { db, store } = database();
  const service = externalService();
  const first = gateway({ provider: service.provider(), store });
  const dispatched = await first.gateway.submit(REQUEST);
  assert.equal(dispatched.replay, false);
  assert.equal(service.calls.submit, 1);

  // The process dies here. A new gateway has an empty in-memory map.
  const second = gateway({ provider: service.provider(), store });
  const adopted = await second.gateway.submit(REQUEST);
  assert.equal(adopted.ok, true);
  assert.equal(adopted.replay, true);
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.executionId, dispatched.executionId);
  assert.equal(service.calls.submit, 1, "adoption must not reach the provider");

  const running = await second.gateway.status(dispatched.executionId);
  assert.equal(running.state, "running");
  assert.equal(service.calls.submit, 1);

  service.executions.get(dispatched.providerExecutionId).state = "succeeded";
  const done = await second.gateway.status(dispatched.executionId);
  assert.equal(done.state, "succeeded");
  const result = await second.gateway.result(dispatched.executionId);
  assert.equal(result.summary, "external inference");
  const verdict = await second.gateway.verify(dispatched.executionId);
  assert.equal(verdict.verified, true);
  assert.equal(second.verifier.calls, 1);
  assert.equal(service.calls.submit, 1, "one dispatch, one inference, across the restart");
  db.close();
});

test("a restart during dispatch reconciles the ambiguous row instead of resubmitting", async () => {
  const { db, store } = database();
  const service = externalService();
  // A bind failure is a crash between the provider accepting the work and Habitat recording it.
  const brokenStore = Object.freeze({
    ...store,
    bind: async () => { throw new Error("D1 unavailable after dispatch"); }
  });
  const first = gateway({ provider: service.provider(), store: brokenStore });
  const dispatched = await first.gateway.submit(REQUEST);
  // The provider accepted the work but the bind write failed: the caller gets an explicit
  // uncertain outcome, never a false success.
  assert.equal(dispatched.ok, false);
  assert.equal(dispatched.code, "dispatch_indeterminate");
  assert.equal(service.calls.submit, 1);
  assert.equal((await store.get(dispatched.executionId)).state, "dispatching");

  const second = gateway({ provider: service.provider(), store });
  const adopted = await second.gateway.submit(REQUEST);
  assert.equal(adopted.replay, true);
  assert.equal(adopted.ambiguous, true);
  assert.equal(adopted.executionId, dispatched.executionId);

  const reconciled = await second.gateway.status(dispatched.executionId);
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.equal(reconciled.state, "running");
  assert.equal(service.calls.submit, 1, "reconciliation is a status read, not a new inference");
  assert.equal((await store.get(dispatched.executionId)).state, "running");
  db.close();
});

test("an unconfirmable dispatch is reported indeterminate and is never resent", async () => {
  const { db, store } = database();
  const firstService = externalService();
  const brokenStore = Object.freeze({
    ...store,
    bind: async () => { throw new Error("D1 unavailable after dispatch"); }
  });
  const first = gateway({ provider: firstService.provider(), store: brokenStore });
  const dispatched = await first.gateway.submit(REQUEST);
  assert.equal(firstService.calls.submit, 1);

  // The restarted process talks to a provider that has no record of the execution id.
  const restartedService = externalService();
  const second = gateway({ provider: restartedService.provider(), store });
  const status = await second.gateway.status(dispatched.executionId);
  assert.equal(status.ok, false);
  assert.equal(status.code, "dispatch_indeterminate");

  const adopted = await second.gateway.submit(REQUEST);
  assert.equal(adopted.replay, true);
  assert.equal(adopted.ambiguous, true);
  assert.equal(restartedService.calls.submit, 0, "an unknown outcome is not permission to retry");
  assert.equal((await store.get(dispatched.executionId)).state, "dispatching", "the ambiguous row stays evidence");
  db.close();
});

test("the same key with a different payload is a conflict after a restart", async () => {
  const { db, store } = database();
  const service = externalService();
  const first = gateway({ provider: service.provider(), store });
  await first.gateway.submit(REQUEST);

  const second = gateway({ provider: service.provider(), store });
  const conflict = await second.gateway.submit({ ...REQUEST, task: { prompt: "A different instruction" } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "idempotency_conflict");
  assert.equal(service.calls.submit, 1);
  db.close();
});

test("a fresh process can load an execution by id without submitting", async () => {
  const { db, store } = database();
  const service = externalService();
  const first = gateway({ provider: service.provider(), store });
  const dispatched = await first.gateway.submit(REQUEST);
  service.executions.get(dispatched.providerExecutionId).state = "succeeded";

  const second = gateway({ provider: service.provider(), store });
  const status = await second.gateway.status(dispatched.executionId);
  assert.equal(status.ok, true);
  assert.equal(status.state, "succeeded");
  assert.equal(service.calls.submit, 1, "loading a record is not a dispatch");
  db.close();
});

test("the result and verification verdict are replayed from D1 after a restart", async () => {
  const { db, store } = database();
  const service = externalService();
  const first = gateway({ provider: service.provider(), store });
  const dispatched = await first.gateway.submit(REQUEST);
  service.executions.get(dispatched.providerExecutionId).state = "succeeded";
  await first.gateway.status(dispatched.executionId);
  await first.gateway.result(dispatched.executionId);
  const firstVerdict = await first.gateway.verify(dispatched.executionId);
  assert.equal(firstVerdict.verified, true);

  const callsBefore = { ...service.calls };
  const second = gateway({ provider: service.provider(), store });
  const replayed = await second.gateway.submit(REQUEST);
  assert.equal(replayed.replay, true);
  assert.equal(replayed.state, "succeeded");
  const result = await second.gateway.result(dispatched.executionId);
  assert.equal(result.summary, "external inference");
  assert.equal(result.verified, true, "the persisted verdict is replayed, not re-derived");
  const verdict = await second.gateway.verify(dispatched.executionId);
  assert.equal(verdict.verified, true);
  assert.equal(service.calls.result, callsBefore.result, "a stored result is not fetched again");
  assert.equal(second.verifier.calls, 1, "an explicit verify re-runs Habitat's verifier, never the provider");
  assert.equal(service.calls.submit, 1);
  db.close();
});

test("a store that cannot answer fails closed before any dispatch", async () => {
  const { db, store } = database();
  const service = externalService();
  const brokenStore = Object.freeze({
    ...store,
    countActive: async () => { throw new Error("D1 down"); }
  });
  const { gateway: gw } = gateway({ provider: service.provider(), store: brokenStore });
  const refused = await gw.submit(REQUEST);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "execution_store_unavailable");
  assert.equal(service.calls.submit, 0);
  db.close();
});

test("cancellation and timeout are persisted", async () => {
  const { db, store } = database();
  const service = externalService();
  const { gateway: gw } = gateway({ provider: service.provider(), store });
  const dispatched = await gw.submit(REQUEST);
  const cancelled = await gw.cancel(dispatched.executionId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal((await store.get(dispatched.executionId)).state, "cancelled");

  let clock = Date.parse("2026-12-07T00:00:00.000Z");
  const timer = createAgentProviderGateway({
    providers: [service.provider()],
    verifier: independentVerifier(),
    executionStore: store,
    timeoutMs: 1_000,
    maxRetries: 0,
    now: () => new Date(clock).toISOString()
  });
  const slow = await timer.submit({ ...REQUEST, taskId: "cmd_durable_timeout", idempotencyKey: "command:cmd_durable_timeout:attempt:0" });
  clock += 5_000;
  const timedOut = await timer.status(slow.executionId);
  assert.equal(timedOut.state, "timeout");
  assert.equal((await store.get(slow.executionId)).state, "timeout");
  db.close();
});

test("a real process restart adopts the D1 record and performs one external inference", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "habitat-provider-restart-"));
  try {
    const dbPath = path.join(dir, "durability.db");
    const statePath = path.join(dir, "external.json");
    const run = phase => {
      const outcome = spawnSync(process.execPath, [FIXTURE, dbPath, statePath, phase], {
        cwd: ROOT, encoding: "utf8", timeout: 30_000
      });
      assert.equal(outcome.status, 0, outcome.stderr || outcome.stdout);
      return JSON.parse(outcome.stdout);
    };

    const dispatched = run("dispatch");
    assert.equal(dispatched.submitted.ok, true);
    assert.equal(dispatched.submitted.replay, false);
    assert.equal(dispatched.submissions, 1);

    const resumed = run("resume");
    assert.equal(resumed.submitted.replay, true);
    assert.equal(resumed.submitted.adopted, true);
    assert.equal(resumed.submissions, 1, "the restarted process must not call the provider again");
    assert.equal(resumed.status.state, "succeeded");
    assert.equal(resumed.result.summary, "external inference 1");
    assert.equal(resumed.verdict.verified, true);
    assert.equal(resumed.verifierCalls, 1);

    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT execution_id, state, verified, provider_execution_id FROM " + PROVIDER_EXECUTION_TABLE).all();
    db.close();
    assert.equal(rows.length, 1, "one attempt, one durable execution record");
    assert.equal(rows[0].state, "succeeded");
    assert.equal(Number(rows[0].verified), 1);
    assert.ok(rows[0].provider_execution_id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
