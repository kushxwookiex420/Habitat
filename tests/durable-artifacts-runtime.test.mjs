import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDurableProviderRuntime, PROVIDER_EXECUTION_FLAG } from "../ax-provider-runtime.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";
import { createD1ArtifactBackend } from "../d1-artifact-store.mjs";
import { createDurableArtifactVerifier } from "../ax-durable-artifact-verifier.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_MIGRATION = path.join(ROOT, "migrations", "0031_ax_provider_executions.sql");
const ARTIFACT_MIGRATION = path.join(ROOT, "migrations", "0032_ax_artifacts.sql");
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

function providerStore() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(PROVIDER_MIGRATION, "utf8"));
  return createProviderExecutionStore({ query: createQuery(db) });
}

function artifactBackend({ migrate = true } = {}) {
  const db = new DatabaseSync(":memory:");
  if (migrate) db.exec(readFileSync(ARTIFACT_MIGRATION, "utf8"));
  return createD1ArtifactBackend({ query: createQuery(db) });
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

const submitArgs = {
  provider: "fixture.agent",
  taskId: "task_gate_1",
  idempotencyKey: "command:task_gate_1:attempt:0",
  scope: ["research"],
  task: { prompt: "do the thing" }
};

test("runtime attaches durable artifacts and a durable verifier without authorizing execution", async () => {
  const runtime = createDurableProviderRuntime({
    env: stagingEnv(),
    store: providerStore(),
    artifactBackend: artifactBackend()
  });
  const status = await runtime.initialize();

  assert.equal(status.stage, "initialized");
  assert.equal(status.durable, "initialized");
  assert.equal(status.executionEnabled, false);
  assert.equal(status.readyForDispatch, false);
  assert.equal(status.artifacts.durable, "initialized");
  assert.equal(status.artifacts.schema.verified, true);
  assert.equal(status.artifacts.schema.migration, "0032_ax_artifacts");
  assert.equal(status.artifacts.maxBytes, 262_144);
  assert.deepEqual(status.artifacts.counts, { objects: 0, manifests: 0, verifications: 0, verified: 0, rejected: 0 });
  assert.equal(status.verifier.mode, "durable-artifacts");
  assert.equal(status.verifier.ready, true);
  assert.equal(status.verifier.durable, true);
  assert.ok(status.reasons.includes("provider_adapters_missing"));
  assert.equal(status.reasons.includes("verifier_unavailable"), false);

  const gateway = runtime.gateway();
  assert.equal(gateway.snapshot().counters.providerSubmitCalls, 0);
  const refused = await gateway.submit(submitArgs);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "provider_execution_disabled");
  assert.equal(gateway.snapshot().counters.providerSubmitCalls, 0);
  assert.equal(gateway.snapshot().counters.dispatchRefused, 1);
});

test("runtime stores and independently verifies an artifact through the attached durable store", async () => {
  const runtime = createDurableProviderRuntime({
    env: stagingEnv(),
    store: providerStore(),
    artifactBackend: artifactBackend()
  });
  await runtime.initialize();

  const content = JSON.stringify({
    version: 1,
    taskId: "task_runtime_artifact",
    provider: "contained.artifact",
    executionId: "exec_runtime_1",
    summary: "runtime artifact",
    artifacts: []
  }) + "\n";
  const written = await runtime.artifacts().put({
    taskId: "task_runtime_artifact",
    objective: "prove durable runtime artifacts",
    name: "provider-result.json",
    content
  });
  assert.equal(written.ok, true);

  const task = { id: "task_runtime_artifact", objective: "prove durable runtime artifacts" };
  const verifier = createDurableArtifactVerifier({
    store: runtime.artifacts(),
    backend: runtime.artifacts().backend.raw
  });
  const verdict = await verifier.verify({ task, result: { verified: true } });
  assert.equal(verdict.verified, true, verdict.reason);
  assert.equal(verdict.persisted, true);
  const counts = await runtime.artifacts().backend.raw.counts();
  assert.equal(counts.verified, 1);
  assert.equal(counts.objects, 1);
  assert.equal(counts.manifests, 1);
});

test("missing artifact schema keeps provider durability but refuses verification", async () => {
  const runtime = createDurableProviderRuntime({
    env: stagingEnv(),
    store: providerStore(),
    artifactBackend: artifactBackend({ migrate: false })
  });
  const status = await runtime.initialize();

  assert.equal(status.stage, "initialized", "provider ledger is still durable");
  assert.equal(status.artifacts.durable, "unavailable");
  assert.equal(status.artifacts.schema.verified, false);
  assert.deepEqual(status.artifacts.schema.missing.sort(), [
    "habitat_ax_artifact_chunks",
    "habitat_ax_artifact_manifests",
    "habitat_ax_artifact_objects",
    "habitat_ax_artifact_verifications"
  ]);
  assert.equal(status.verifier.mode, "refuse_all");
  assert.equal(status.verifier.ready, false);
  assert.ok(status.reasons.includes("artifact_schema_missing"));
  assert.ok(status.reasons.includes("verifier_unavailable"));
  assert.equal(status.executionEnabled, false);
});

test("a production database target is refused before artifacts or the gateway are built", async () => {
  const runtime = createDurableProviderRuntime({
    env: stagingEnv({
      HABITAT_D1_DATABASE_ID: PRODUCTION,
      HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION
    }),
    store: providerStore(),
    artifactBackend: artifactBackend()
  });
  const status = await runtime.initialize();
  assert.equal(status.ok, false);
  assert.equal(status.stage, "unavailable");
  assert.ok(status.reasons.includes("production_database_target_refused"));
  assert.equal(runtime.gateway(), null);
  assert.equal(runtime.artifacts(), null);
});

test("the execution flag alone does not submit when no provider is approved", async () => {
  const runtime = createDurableProviderRuntime({
    env: stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "true" }),
    store: providerStore(),
    artifactBackend: artifactBackend()
  });
  const status = await runtime.initialize();
  assert.equal(status.executionEnabled, true);
  assert.equal(status.readyForDispatch, false);
  const refused = await runtime.gateway().submit(submitArgs);
  assert.equal(refused.ok, false);
  assert.equal(runtime.gateway().snapshot().counters.providerSubmitCalls, 0);
});
