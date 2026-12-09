import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDurableProviderRuntime,
  resolveProviderRuntimeConfig,
  PROVIDER_EXECUTION_FLAG
} from "../ax-provider-runtime.mjs";
import { buildSystemStatus } from "../system-status.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION = path.join(ROOT, "migrations", "0031_ax_provider_executions.sql");
const STAGING = "11111111-1111-4111-8111-111111111111";
const PRODUCTION = "22222222-2222-4222-8222-222222222222";

function createQuery(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/returning/i.test(sql) || /^\s*(select|with)/i.test(sql)) return statement.all(...params);
    statement.run(...params);
    return [];
  };
}

function migratedStore() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION, "utf8"));
  return createProviderExecutionStore({ query: createQuery(db) });
}

function emptyStore() {
  const db = new DatabaseSync(":memory:");
  return createProviderExecutionStore({ query: createQuery(db) });
}

function stagingEnv(overrides = {}) {
  return {
    RENDER_SERVICE_NAME: "habitat-staging-e3ie",
    HABITAT_D1_DATABASE_ID: STAGING,
    HABITAT_STAGING_D1_DATABASE_ID: STAGING,
    HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION,
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    HABITAT_D1_API_TOKEN: "test-token-not-a-credential",
    ...overrides
  };
}

function fixtureProvider({ state = "succeeded" } = {}) {
  const calls = { submit: 0, status: 0, result: 0, cancel: 0 };
  const provider = {
    id: "fixture.agent",
    description: "in-process fixture",
    configured: true,
    capabilities: () => ["research"],
    async submit() {
      calls.submit += 1;
      return { ok: true, providerExecutionId: "ext_" + calls.submit, state };
    },
    async status() {
      calls.status += 1;
      return { ok: true, state };
    },
    async result() {
      calls.result += 1;
      return { ok: true, summary: "fixture result", artifacts: ["fixture.txt"] };
    },
    async cancel() {
      calls.cancel += 1;
      return { ok: true };
    },
    async health() {
      return { ok: true, configured: true };
    }
  };
  return { provider, calls };
}

const verifier = {
  verify: async ({ task, result, executionId }) => ({
    verified: result?.summary === "fixture result",
    durable: true,
    taskId: task?.id,
    executionId,
    verifierId: "verifier:fixture-independent",
    reason: "re-derived from fixture bytes"
  })
};

const submitArgs = {
  provider: "fixture.agent",
  taskId: "task_runtime_1",
  idempotencyKey: "command:task_runtime_1:attempt:0",
  scope: ["research"],
  task: { prompt: "do the thing" }
};

test("configuration defaults execution off and proves the staging target", () => {
  const valid = resolveProviderRuntimeConfig(stagingEnv());
  assert.equal(valid.ok, true);
  assert.equal(valid.executionEnabled, false);
  assert.equal(valid.stagingTarget, true);
  assert.equal(valid.errors.includes("production_database_target_refused"), false);

  assert.equal(resolveProviderRuntimeConfig(stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "true" })).executionEnabled, true);
  assert.equal(resolveProviderRuntimeConfig(stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "1" })).executionEnabled, false);

  const byServiceId = resolveProviderRuntimeConfig(stagingEnv({
    RENDER_SERVICE_NAME: "",
    RENDER_SERVICE_ID: "srv-dc2gddek1f9s73fu1gi0"
  }));
  assert.equal(byServiceId.ok, true);
  assert.equal(byServiceId.stagingTarget, true);

  const productionService = resolveProviderRuntimeConfig(stagingEnv({ RENDER_SERVICE_NAME: "Habitat-1", RENDER_SERVICE_ID: "srv-daq1c6t9fdbs73ehd41g" }));
  assert.equal(productionService.ok, false);
  assert.ok(productionService.errors.includes("staging_target_unconfirmed"));

  const productionDatabase = resolveProviderRuntimeConfig(stagingEnv({
    HABITAT_D1_DATABASE_ID: PRODUCTION,
    HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION
  }));
  assert.equal(productionDatabase.ok, false);
  assert.ok(productionDatabase.errors.includes("production_database_target_refused"));

  const mismatched = resolveProviderRuntimeConfig(stagingEnv({ HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION }));
  assert.ok(mismatched.errors.includes("known_staging_database_id_mismatch"));

  const noToken = resolveProviderRuntimeConfig(stagingEnv({ HABITAT_D1_API_TOKEN: "" }));
  assert.ok(noToken.errors.includes("d1_token_missing"));
});

test("an uninitialized runtime never claims durable storage", () => {
  const runtime = createDurableProviderRuntime({ env: stagingEnv(), store: migratedStore(), log: { warn() {}, error() {} } });
  const status = runtime.status();
  assert.equal(status.stage, "unavailable");
  assert.equal(status.durable, "unverified");
  assert.equal(status.executionEnabled, false);
  assert.deepEqual(status.reasons, ["not_initialized"]);
  assert.equal(runtime.gateway(), null);
});

test("initialization requires a verified schema and reports durable only then", async () => {
  const missing = createDurableProviderRuntime({
    env: stagingEnv(),
    store: emptyStore(),
    providers: [fixtureProvider().provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  const missingStatus = await missing.initialize();
  assert.equal(missingStatus.ok, false);
  assert.equal(missingStatus.durable, "unavailable");
  assert.equal(missingStatus.schema.verified, false);
  assert.ok(missingStatus.reasons.includes("provider_execution_schema_missing"));
  assert.equal(missing.gateway(), null);

  const runtime = createDurableProviderRuntime({
    env: stagingEnv(),
    store: migratedStore(),
    providers: [fixtureProvider().provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  const status = await runtime.initialize();
  assert.equal(status.ok, true);
  assert.equal(status.stage, "initialized");
  assert.equal(status.durable, "initialized");
  assert.equal(status.schema.verified, true);
  assert.equal(status.schema.migration, "0031_ax_provider_executions");
  assert.equal(status.counts.total, 0);
  assert.equal(status.gateway.executionEnabled, false);
  assert.equal(status.readyForDispatch, false);
  assert.ok(runtime.gateway());
  assert.equal(JSON.stringify(status).includes(STAGING), false);
  assert.equal(JSON.stringify(status).includes("test-token-not-a-credential"), false);
});

test("missing provider adapters and a missing verifier are reported, not invented", async () => {
  const runtime = createDurableProviderRuntime({
    env: stagingEnv(),
    store: migratedStore(),
    log: { warn() {}, error() {} }
  });
  const status = await runtime.initialize();
  assert.equal(status.durable, "initialized");
  assert.deepEqual(status.providers, { count: 0, ids: [] });
  assert.equal(status.verifier.mode, "refuse_all");
  assert.equal(status.verifier.ready, false);
  assert.equal(status.readyForDispatch, false);
  assert.ok(status.reasons.includes("provider_adapters_missing"));
  assert.ok(status.reasons.includes("verifier_unavailable"));
  assert.equal(status.gateway.providers.length, 0);
});

test("disabled execution refuses before the provider and keeps submit count at zero", async () => {
  const { provider, calls } = fixtureProvider();
  const runtime = createDurableProviderRuntime({
    env: stagingEnv(),
    store: migratedStore(),
    providers: [provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  await runtime.initialize();

  const refused = await runtime.gateway().submit(submitArgs);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "provider_execution_disabled");
  assert.equal(calls.submit, 0);
  assert.equal(runtime.gateway().snapshot().counters.providerSubmitCalls, 0);
  assert.equal(runtime.gateway().snapshot().counters.dispatchRefused, 1);
  assert.equal(runtime.status().executionEnabled, false);
});

test("authorized restart adopts the durable row without a second submission", async () => {
  const store = migratedStore();
  const first = fixtureProvider();
  const runtime = createDurableProviderRuntime({
    env: stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "true" }),
    store,
    providers: [first.provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  const initialized = await runtime.initialize();
  assert.equal(initialized.executionEnabled, true);

  const submitted = await runtime.gateway().submit(submitArgs);
  assert.equal(submitted.ok, true);
  assert.equal(first.calls.submit, 1);

  const collected = await runtime.gateway().result(submitted.executionId);
  assert.equal(collected.ok, true);
  const verdict = await runtime.gateway().verify(submitted.executionId);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.verified, true);
  assert.equal(verdict.verifierId, "verifier:fixture-independent");
  assert.equal((await store.counts()).verified, 1);

  // A replacement process: new runtime, new gateway, new provider, same durable store.
  const second = fixtureProvider();
  const restarted = createDurableProviderRuntime({
    env: stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "true" }),
    store,
    providers: [second.provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  await restarted.initialize();
  const replay = await restarted.gateway().submit(submitArgs);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.executionId, submitted.executionId);
  assert.equal(second.calls.submit, 0);
  assert.equal((await store.counts()).total, 1);
});

test("an ambiguous dispatching row is never resent after restart", async () => {
  const store = migratedStore();
  const first = fixtureProvider();
  // Make the bind fail once: the provider was called, but the row stays 'dispatching'.
  const failingBind = Object.freeze({
    ...store,
    bind: async () => { throw new Error("bind unavailable"); }
  });
  const runtime = createDurableProviderRuntime({
    env: stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "true" }),
    store: failingBind,
    providers: [first.provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  await runtime.initialize();
  const submitted = await runtime.gateway().submit(submitArgs);
  // The bind failed, so the caller is told the dispatch is uncertain, not that it succeeded.
  assert.equal(submitted.ok, false);
  assert.equal(submitted.code, "dispatch_indeterminate");
  assert.equal(first.calls.submit, 1);
  const row = await store.get(submitted.executionId);
  assert.equal(row.state, "dispatching");

  const second = fixtureProvider();
  const restarted = createDurableProviderRuntime({
    env: stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "true" }),
    store,
    providers: [second.provider],
    verifier,
    log: { warn() {}, error() {} }
  });
  await restarted.initialize();
  const replay = await restarted.gateway().submit(submitArgs);
  assert.equal(replay.ok, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.ambiguous, true);
  assert.equal(second.calls.submit, 0);
  assert.equal(first.calls.submit, 1);
  // The row is still ambiguous: adoption must not pretend it was bound or verified.
  const after = await store.get(submitted.executionId);
  assert.equal(after.state, "dispatching");
  assert.equal(after.verified, false);
});

test("diagnostics expose the gateway only through an authenticated READ route", () => {
  const source = readFileSync(path.join(ROOT, "command-routes.mjs"), "utf8");
  const route = source.match(/route\.get\("\/ax\/command\/provider\/gateway"[\s\S]*?\}\)\);/)?.[0] || "";
  assert.match(route, /requireAx/, "the provider gateway status route must require an Ax credential");
  assert.match(route, /cache-control", "no-store"/, "gateway diagnostics must not be cached");
  assert.equal(/submit\s*\(/.test(route), false, "the gateway route must not dispatch");
});

test("the system status carries the provider gateway component separately", () => {
  const report = buildSystemStatus({
    providerGateway: { ok: true, durable: "initialized", executionEnabled: false, schema: { verified: true } }
  });
  assert.equal(report.components.providerGateway.durable, "initialized");
  assert.equal(report.components.providerGateway.executionEnabled, false);
  assert.equal(report.secretsExposed, false);
});
