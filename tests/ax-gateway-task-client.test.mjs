import assert from "node:assert/strict";
import test from "node:test";
import {
  STAGING_D1_DATABASE_ID,
  TASK_WORKER_PROVISION_CONFIRM,
  TASK_WORKER_SCOPES,
  hashForVerification,
  looksLikeGatewayToken,
  provisionTaskWorkerClient,
  validateTaskWorkerScopes
} from "../scripts/ax-gateway-client.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  HABITAT_D1_API_TOKEN: "d1-test-token"
};

function repositoryStub() {
  const state = { client: null, audit: [] };
  return {
    state,
    async createClient(client) {
      state.client = client;
      return { id: client.id, createdAt: "2026-12-09T00:00:00.000Z" };
    },
    async appendAudit(entry) {
      state.audit.push(entry);
    }
  };
}

test("task worker credential scope is exactly tasks:write", () => {
  assert.deepEqual(validateTaskWorkerScopes(), { ok: true, scopes: TASK_WORKER_SCOPES });
  assert.equal(validateTaskWorkerScopes(["tasks:write", "missions:write"]).code, "task_worker_scope_must_be_exactly_tasks_write");
  assert.equal(validateTaskWorkerScopes(["status:read"]).code, "task_worker_scope_must_be_exactly_tasks_write");
  assert.equal(validateTaskWorkerScopes([]).code, "task_worker_scope_must_be_exactly_tasks_write");
});

test("task worker provisioning requires the separate owner confirmation before any write", async () => {
  const repository = repositoryStub();
  const result = await provisionTaskWorkerClient({ repository, env, confirm: "" });
  assert.deepEqual(result, { ok: false, code: "owner_approval_required" });
  assert.equal(repository.state.client, null);
  assert.equal(repository.state.audit.length, 0);
});

test("task worker provisioning refuses production and any non-pinned database", async () => {
  const repository = repositoryStub();
  const production = await provisionTaskWorkerClient({
    repository,
    env,
    databaseId: PRODUCTION_D1_DATABASE_ID,
    confirm: TASK_WORKER_PROVISION_CONFIRM
  });
  assert.equal(production.code, "production_database_refused");
  const other = await provisionTaskWorkerClient({
    repository,
    env,
    databaseId: "11111111-1111-4111-8111-111111111111",
    confirm: TASK_WORKER_PROVISION_CONFIRM
  });
  assert.equal(other.code, "not_the_staging_database");
  assert.equal(repository.state.client, null);
});

test("task worker provisioning stores only a hash and audits exactly tasks:write", async () => {
  const repository = repositoryStub();
  const result = await provisionTaskWorkerClient({
    repository,
    env,
    confirm: TASK_WORKER_PROVISION_CONFIRM
  });
  assert.equal(result.ok, true);
  assert.equal(result.tokenShownOnce, true);
  assert.equal(result.scopes.length, 1);
  assert.deepEqual(result.scopes, ["tasks:write"]);
  assert.equal(looksLikeGatewayToken(result.token), true);
  assert.notEqual(repository.state.client.tokenHash, result.token);
  assert.equal(repository.state.client.tokenHash, hashForVerification(result.token));
  assert.deepEqual(repository.state.client.scopes, ["tasks:write"]);
  assert.equal(repository.state.client.label, "staging-task-worker");
  assert.equal(repository.state.audit.length, 1);
  assert.deepEqual(repository.state.audit[0].detail, {
    scopes: ["tasks:write"],
    label: "staging-task-worker",
    database: "staging"
  });
  assert.equal(STAGING_D1_DATABASE_ID.length, 36);
  assert.equal(JSON.stringify(repository.state.audit).includes(result.token), false);
});
