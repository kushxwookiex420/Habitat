import test from "node:test";
import assert from "node:assert/strict";
import { runStagingPreflight } from "../scripts/staging-preflight.mjs";

const okFetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, result: { status: "active" } })
});

const withEnv = (extra = {}) => ({ NEXUS_RUNTIME_ENABLED: "", ...extra });
const STAGING = "baaa7965-c723-4d42-831c-a9530762f726";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";

test("with no credentials the repository checks pass and only the staging checks block", async () => {
  const report = await runStagingPreflight({ env: withEnv(), fetchImpl: okFetch });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("credentials_missing"));

  const byName = Object.fromEntries(report.checks.map((item) => [item.name, item]));
  for (const name of [
    "node_version",
    "p1_migrations_present",
    "migration_sequence_contiguous",
    "network_routes_present",
    "scheduler_tick_route_present",
    "container_contract",
    "nexus_runtime_disabled"
  ]) {
    assert.equal(byName[name].ok, true, name + ": " + byName[name].detail);
  }
  assert.equal(byName.staging_credentials_present.ok, false);
  assert.equal(report.tokenVerification.attempted, false, "no token means no network call");
});

test("a staging id equal to the production id is refused", async () => {
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: "token-value",
      STAGING_D1_DATABASE_ID: PRODUCTION,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION,
      STAGING_D1_CONFIRM: "provision"
    }),
    fetchImpl: okFetch
  });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("staging_is_production"));
  const isolation = report.checks.find((item) => item.name === "database_isolation");
  assert.equal(isolation.ok, false);
  assert.match(isolation.detail, /equals the production id/);
});

test("complete, isolated configuration with an active token passes", async () => {
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: "token-value",
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION,
      STAGING_D1_CONFIRM: "provision"
    }),
    fetchImpl: okFetch
  });
  assert.equal(report.ok, true, JSON.stringify(report.blockingCodes));
  assert.equal(report.tokenVerification.ok, true);
  assert.equal(report.blockingFailureCount, 0);
});

test("a creating step is refused without the explicit confirmation flag", async () => {
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: "token-value",
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION
    }),
    fetchImpl: okFetch
  });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("confirmation_required"));
});

test("an inactive token blocks and the credential value never reaches the report", async () => {
  const secret = "super-secret-token-value-123456";
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: secret,
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION,
      STAGING_D1_CONFIRM: "provision"
    }),
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ success: false, errors: [{ message: "Invalid API Token" }] }) })
  });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("token_invalid"));
  assert.equal(JSON.stringify(report).includes(secret), false, "the token must not be serialised into the report");
});

test("enabling the NEXUS runtime blocks staging preflight", async () => {
  const report = await runStagingPreflight({ env: withEnv({ NEXUS_RUNTIME_ENABLED: "true" }), fetchImpl: okFetch });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("nexus_runtime_enabled"));
});

test("a token verification network failure is reported, not thrown", async () => {
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: "token-value",
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION,
      STAGING_D1_CONFIRM: "provision"
    }),
    fetchImpl: async () => {
      throw new Error("network down");
    }
  });
  assert.equal(report.ok, false);
  assert.ok(report.blockingCodes.includes("token_invalid"));
  assert.match(report.tokenVerification.reason, /network down/);
});

test("an account-owned token verifies at the account endpoint when the user endpoint rejects it", async () => {
  const accountToken = "cfat_" + "a".repeat(48);
  const seen = [];
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: accountToken,
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION,
      STAGING_D1_CONFIRM: "provision"
    }),
    fetchImpl: async (url) => {
      seen.push(url);
      if (url === "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + "/tokens/verify") {
        return { ok: true, status: 200, json: async () => ({ success: true, result: { status: "active" } }) };
      }
      return { ok: false, status: 401, json: async () => ({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }] }) };
    }
  });
  assert.equal(report.ok, true, JSON.stringify(report.blockingCodes));
  assert.equal(report.tokenVerification.endpoint, "account");
  assert.equal(report.tokenVerification.shape.family, "account-owned");
  assert.deepEqual(seen, [
    "https://api.cloudflare.com/client/v4/user/tokens/verify",
    "https://api.cloudflare.com/client/v4/accounts/" + ACCOUNT + "/tokens/verify"
  ]);
  assert.equal(JSON.stringify(report).includes(accountToken), false, "the token must not be serialised into the report");
});

test("a rejected token reports each endpoint with its HTTP status and Cloudflare error code", async () => {
  const report = await runStagingPreflight({
    env: withEnv({
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      HABITAT_D1_API_TOKEN: "token-value",
      STAGING_D1_DATABASE_ID: STAGING,
      PRODUCTION_D1_DATABASE_ID: PRODUCTION,
      STAGING_D1_CONFIRM: "provision"
    }),
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }] }) })
  });
  const check = report.checks.find((item) => item.name === "token_verifies");
  assert.equal(check.ok, false);
  assert.match(check.detail, /user: HTTP 401 code 1000/);
  assert.match(check.detail, /account: HTTP 401 code 1000/);
  assert.equal(report.tokenVerification.attempts.length, 2);
});
