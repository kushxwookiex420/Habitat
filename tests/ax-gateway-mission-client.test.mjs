import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  MISSION_PROVISION_CONFIRM,
  MISSION_SCOPES,
  STAGING_D1_DATABASE_ID,
  TASK_WORKER_PROVISION_CONFIRM,
  hashForVerification,
  looksLikeGatewayToken,
  provisionMissionClient,
  validateMissionScopes
} from "../scripts/ax-gateway-client.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  HABITAT_D1_API_TOKEN: "synthetic-d1-token-not-real"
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

test("mission credential scope is exactly missions:read and missions:write", () => {
  assert.deepEqual(validateMissionScopes(), { ok: true, scopes: MISSION_SCOPES });
  for (const scopes of [
    [],
    ["missions:read"],
    ["missions:write"],
    ["missions:read", "missions:write", "tasks:write"],
    ["missions:read", "missions:write", "workforce:admin"],
    ["missions:read", "missions:read"]
  ]) {
    assert.equal(validateMissionScopes(scopes).code, "mission_scope_must_be_exactly_missions_read_and_write", JSON.stringify(scopes));
  }
});

test("mission provisioning needs its own owner confirmation before any write", async () => {
  for (const confirm of ["", "owner-approved", TASK_WORKER_PROVISION_CONFIRM]) {
    const repository = repositoryStub();
    const result = await provisionMissionClient({ repository, env, confirm });
    assert.deepEqual(result, { ok: false, code: "owner_approval_required" });
    assert.equal(repository.state.client, null);
    assert.equal(repository.state.audit.length, 0);
  }
});

test("mission provisioning refuses production and every non-pinned database", async () => {
  const repository = repositoryStub();
  const production = await provisionMissionClient({
    repository,
    env,
    databaseId: PRODUCTION_D1_DATABASE_ID,
    confirm: MISSION_PROVISION_CONFIRM
  });
  assert.equal(production.code, "production_database_refused");
  const other = await provisionMissionClient({
    repository,
    env,
    databaseId: "11111111-1111-4111-8111-111111111111",
    confirm: MISSION_PROVISION_CONFIRM
  });
  assert.equal(other.code, "not_the_staging_database");
  assert.equal(repository.state.client, null);
});

test("mission provisioning stores only a hash, audits both scopes and shows the token once", async () => {
  const repository = repositoryStub();
  const result = await provisionMissionClient({
    repository,
    env,
    confirm: MISSION_PROVISION_CONFIRM
  });
  assert.equal(result.ok, true);
  assert.equal(result.tokenShownOnce, true);
  assert.deepEqual(result.scopes, ["missions:read", "missions:write"]);
  assert.equal(looksLikeGatewayToken(result.token), true);
  assert.notEqual(repository.state.client.tokenHash, result.token);
  assert.equal(repository.state.client.tokenHash, hashForVerification(result.token));
  assert.deepEqual(repository.state.client.scopes, ["missions:read", "missions:write"]);
  assert.equal(repository.state.client.label, "staging-mission-client");
  assert.equal(repository.state.audit.length, 1);
  assert.deepEqual(repository.state.audit[0].detail, {
    scopes: ["missions:read", "missions:write"],
    label: "staging-mission-client",
    database: "staging"
  });
  assert.equal(JSON.stringify(repository.state.audit).includes(result.token), false);
  assert.equal(STAGING_D1_DATABASE_ID.length, 36);
});

test("the mission CLI refuses to print a token in CI", () => {
  const script = fileURLToPath(new URL("../scripts/ax-gateway-client.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, "provision-mission", "--confirm", MISSION_PROVISION_CONFIRM], {
    env: { ...process.env, ...env, CI: "true" },
    encoding: "utf8"
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /refusing_to_print_token_in_ci/);
});
