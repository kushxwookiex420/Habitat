import test from "node:test";
import assert from "node:assert/strict";
import { main, resolveAgentWorkerConfig } from "../scripts/habitat-agent-worker.mjs";

const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
const PRODUCTION_HOST = "habitat.example.com";
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DB = "11111111-2222-3333-4444-555555555555";

const VALID = Object.freeze({
  HABITAT_BASE_URL: "https://" + STAGING_HOST,
  HABITAT_WORKER_TOKEN: "worker-token",
  WORKER_ID: "worker-test",
  HABITAT_AGENT_ARTIFACTS_DIR: "/tmp/habitat-artifacts",
  HABITAT_PROVIDER_EXECUTION_ENABLED: "true",
  HABITAT_AGENT_PROVIDER: "openhands",
  HABITAT_OPENHANDS_BASE_URL: "https://openhands.example.test",
  HABITAT_OPENHANDS_API_KEY: "provider-key",
  CLOUDFLARE_ACCOUNT_ID: "account-id",
  HABITAT_STAGING_HOST: STAGING_HOST,
  HABITAT_PRODUCTION_HOST: PRODUCTION_HOST,
  HABITAT_STAGING_D1_DATABASE_ID: STAGING_DB,
  HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: STAGING_DB,
  HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB,
  HABITAT_D1_API_TOKEN: "d1-token"
});

function config(overrides = {}) {
  return resolveAgentWorkerConfig({ ...VALID, ...overrides });
}

test("a complete staging identity wires the durable artifact verifier and provider execution store", () => {
  const result = config({ HABITAT_BASE_URL: "https://" + STAGING_HOST + "/" });
  assert.equal(result.ok, true, JSON.stringify({ ok: result.ok, code: result.code, missing: result.missing }));
  assert.equal(result.providerId, "openhands");
  assert.equal(result.verifier.ready, true);
  assert.equal(result.verifier.durable, true);
  assert.equal(typeof result.preflight, "function");
});

test("the production host is refused", () => {
  const result = config({ HABITAT_BASE_URL: "https://" + PRODUCTION_HOST });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_base_url_production");
});

test("an arbitrary host is refused", () => {
  const result = config({ HABITAT_BASE_URL: "https://evil.example.test" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_base_url_not_staging");
});

test("localhost and loopback are refused", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const result = config({ HABITAT_BASE_URL: "https://" + host });
    assert.equal(result.ok, false, host);
    assert.equal(result.code, "agent_worker_base_url_loopback", host);
  }
});

test("a non-HTTPS origin is refused", () => {
  const result = config({ HABITAT_BASE_URL: "http://" + STAGING_HOST });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_base_url_insecure");
});

test("an unexpected port is refused", () => {
  const result = config({ HABITAT_BASE_URL: "https://" + STAGING_HOST + ":8443" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_base_url_port");
});

test("an unexpected path is refused", () => {
  const result = config({ HABITAT_BASE_URL: "https://" + STAGING_HOST + "/ax/v1" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_base_url_path");
});

test("URL credentials and query strings are refused", () => {
  const credentials = config({ HABITAT_BASE_URL: "https://user:pass@" + STAGING_HOST });
  assert.equal(credentials.code, "agent_worker_base_url_credentials");
  const query = config({ HABITAT_BASE_URL: "https://" + STAGING_HOST + "/?token=1" });
  assert.equal(query.code, "agent_worker_base_url_query");
});

test("missing staging, production or expected identities are refused", () => {
  for (const name of [
    "HABITAT_STAGING_HOST",
    "HABITAT_PRODUCTION_HOST",
    "HABITAT_STAGING_D1_DATABASE_ID",
    "HABITAT_EXPECTED_STAGING_D1_DATABASE_ID",
    "HABITAT_PRODUCTION_D1_DATABASE_ID"
  ]) {
    const result = config({ [name]: "" });
    assert.equal(result.ok, false, name);
    assert.equal(result.code, "agent_worker_configuration_incomplete", name);
    assert.ok(result.missing.includes(name), name);
  }
});

test("equal staging and production hosts are refused", () => {
  const result = config({ HABITAT_PRODUCTION_HOST: STAGING_HOST });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_hosts_not_distinct");
});

test("a staging database equal to production is refused", () => {
  const result = config({
    HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_DB,
    HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: PRODUCTION_DB
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_staging_database_equals_production");
});

test("a staging database that is not the expected identity is refused", () => {
  const result = config({ HABITAT_EXPECTED_STAGING_D1_DATABASE_ID: PRODUCTION_DB });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_staging_database_mismatch");
});

test("a malformed database identity is refused", () => {
  const result = config({ HABITAT_STAGING_D1_DATABASE_ID: "not-a-uuid" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_worker_staging_database_invalid");
});

test("every refusal happens before the worker can claim", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    calls.push(args[0]);
    throw new Error("fetch must not run");
  };
  const originalLog = console.log;
  console.log = () => {};
  try {
    const code = await main({ ...VALID, HABITAT_BASE_URL: "https://" + PRODUCTION_HOST });
    assert.equal(code, 2);
    assert.deepEqual(calls, []);
  } finally {
    globalThis.fetch = original;
    console.log = originalLog;
  }
});
