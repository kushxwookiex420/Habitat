import test from "node:test";
import assert from "node:assert/strict";
import { resolveProviderExecutionPolicy, PROVIDER_EXECUTION_FLAG } from "../ax-provider-execution-policy.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";

function stagingEnv(overrides = {}) {
  return {
    HABITAT_ENVIRONMENT: "staging",
    HABITAT_D1_DATABASE_ID: "nonproduction-database",
    CLOUDFLARE_ACCOUNT_ID: "account",
    HABITAT_D1_API_TOKEN: "test-token",
    [PROVIDER_EXECUTION_FLAG]: "true",
    ...overrides
  };
}

test("provider execution defaults off even when staging storage is ready", () => {
  const env = stagingEnv({ [PROVIDER_EXECUTION_FLAG]: "false" });
  const policy = resolveProviderExecutionPolicy({ env, executionSchemaReady: true });
  assert.equal(policy.enabled, false);
  assert.deepEqual(policy.blockers, ["execution_flag_off"]);
});

test("execution cannot be enabled outside an explicitly marked staging process", () => {
  const env = stagingEnv({ HABITAT_ENVIRONMENT: "production" });
  const policy = resolveProviderExecutionPolicy({ env, executionSchemaReady: true });
  assert.equal(policy.enabled, false);
  assert.ok(policy.blockers.includes("not_staging_environment"));
});

test("staging refuses the production D1 database even with every other prerequisite", () => {
  const env = stagingEnv({ HABITAT_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID });
  const policy = resolveProviderExecutionPolicy({ env, executionSchemaReady: true });
  assert.equal(policy.enabled, false);
  assert.ok(policy.blockers.includes("staging_points_at_production_database"));
});

test("missing D1 credentials or migration schema keeps execution disabled", () => {
  const noD1 = resolveProviderExecutionPolicy({
    env: stagingEnv({ HABITAT_D1_API_TOKEN: "" }),
    executionSchemaReady: true
  });
  assert.equal(noD1.enabled, false);
  assert.ok(noD1.blockers.includes("d1_binding_incomplete"));

  const noSchema = resolveProviderExecutionPolicy({
    env: stagingEnv(),
    executionSchemaReady: false
  });
  assert.equal(noSchema.enabled, false);
  assert.ok(noSchema.blockers.includes("execution_schema_unavailable"));
});

test("only explicit staging + non-production D1 + ready schema + explicit flag enables", () => {
  const policy = resolveProviderExecutionPolicy({
    env: stagingEnv(),
    executionSchemaReady: true
  });
  assert.equal(policy.enabled, true);
  assert.deepEqual(policy.blockers, []);
  assert.equal(policy.environment, "staging");
  assert.equal(policy.databaseAllowed, true);
});
