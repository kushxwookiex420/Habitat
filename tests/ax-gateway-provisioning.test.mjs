import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  PROVISION_CONFIRM,
  READ_SCOPES,
  REVOKE_CONFIRM,
  STAGING_D1_DATABASE_ID,
  hashForVerification,
  looksLikeGatewayToken,
  provisionReadClient,
  resolveTarget,
  redactForOperator,
  revokeClientById,
  validateReadScopes
} from "../scripts/ax-gateway-client.mjs";
import { PRODUCTION_D1_DATABASE_ID } from "../staging-guard.mjs";

const ENV = Object.freeze({
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  HABITAT_D1_API_TOKEN: "synthetic-d1-token-not-real"
});

/**
 * An in-memory stand-in for the D1 gateway repository. It records every call so a test can prove no
 * write happened, and it stores exactly what the real repository stores: a hash, never a token.
 */
function memoryRepository() {
  const clients = new Map();
  const audit = [];
  const calls = [];
  return {
    clients,
    audit,
    calls,
    async createClient(input) {
      calls.push({ op: "createClient", input });
      clients.set(input.id, {
        id: input.id,
        label: input.label,
        tokenHash: input.tokenHash,
        scopes: input.scopes,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null
      });
      return clients.get(input.id);
    },
    async getClient(id) {
      return clients.get(id) || null;
    },
    async revokeClient(id, options = {}) {
      calls.push({ op: "revokeClient", id });
      const client = clients.get(id);
      if (!client || client.revokedAt) return { ok: false, code: "client_not_found_or_already_revoked" };
      client.revokedAt = new Date().toISOString();
      audit.push({ clientId: id, path: "client:revoke", reason: options.reason ?? null });
      return { ok: true };
    },
    async appendAudit(entry) {
      audit.push(entry);
      return { ok: true };
    }
  };
}

function explodingRepository() {
  return {
    async createClient() {
      throw new Error("a production target must never reach the repository");
    },
    async revokeClient() {
      throw new Error("a production target must never reach the repository");
    },
    async appendAudit() {
      throw new Error("a production target must never reach the repository");
    }
  };
}

test("the production database id is refused before any repository call", async () => {
  const repository = explodingRepository();
  const provision = await provisionReadClient({
    repository,
    confirm: PROVISION_CONFIRM,
    env: ENV,
    databaseId: PRODUCTION_D1_DATABASE_ID
  });
  assert.equal(provision.ok, false);
  assert.equal(provision.code, "production_database_refused");

  const revoke = await revokeClientById({
    repository,
    clientId: "gw-0123456789ab",
    confirm: REVOKE_CONFIRM,
    env: ENV,
    databaseId: PRODUCTION_D1_DATABASE_ID
  });
  assert.equal(revoke.ok, false);
  assert.equal(revoke.code, "production_database_refused");
});

test("an environment variable cannot redirect the write away from the pinned staging id", () => {
  const target = resolveTarget({
    env: { ...ENV, STAGING_D1_DATABASE_ID: PRODUCTION_D1_DATABASE_ID }
  });
  assert.equal(target.ok, false);
  assert.equal(target.code, "production_database_refused");

  const other = resolveTarget({ env: { ...ENV, STAGING_D1_DATABASE_ID: "11111111-2222-3333-4444-555555555555" } });
  assert.equal(other.ok, false);
  assert.equal(other.code, "not_the_staging_database");
  assert.equal(other.expected, STAGING_D1_DATABASE_ID);

  const pinned = resolveTarget({ env: ENV });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.databaseId, STAGING_D1_DATABASE_ID);
});

test("malformed ids and missing credentials are refused", () => {
  assert.equal(resolveTarget({ env: ENV, databaseId: "not-a-uuid" }).code, "malformed_database_id");
  assert.equal(resolveTarget({ env: { ...ENV, CLOUDFLARE_ACCOUNT_ID: "short" } }).code, "malformed_account_id");
  assert.equal(resolveTarget({ env: { ...ENV, HABITAT_D1_API_TOKEN: "" } }).code, "missing_d1_token");
});

test("provisioning requires the owner confirmation string", async () => {
  const repository = memoryRepository();
  const refused = await provisionReadClient({ repository, confirm: "", env: ENV });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "owner_approval_required");
  assert.equal(repository.calls.length, 0);
});

test("only the six approved read scopes are permitted", async () => {
  assert.deepEqual([...READ_SCOPES], [
    "status:read",
    "cockpit:read",
    "pipeline:read",
    "vision:read",
    "browser:read",
    "workforce:read"
  ]);
  assert.equal(validateReadScopes(READ_SCOPES).ok, true);
  assert.equal(validateReadScopes([]).code, "scopes_required");
  assert.equal(validateReadScopes(["cockpit:read", "cockpit:write"]).code, "scope_not_permitted");
  assert.equal(validateReadScopes(["cockpit:read", "missions:approve"]).code, "scope_not_permitted");
  assert.equal(validateReadScopes(["cockpit:read", "not:a:scope"]).code, "scope_unknown");

  const repository = memoryRepository();
  const refused = await provisionReadClient({
    repository,
    scopes: ["cockpit:read", "pipeline:write"],
    confirm: PROVISION_CONFIRM,
    env: ENV
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "scope_not_permitted");
  assert.deepEqual(refused.refused, ["pipeline:write"]);
  assert.equal(repository.calls.length, 0);
});

test("a provisioned client stores only a hash and the token is returned once", async () => {
  const repository = memoryRepository();
  const result = await provisionReadClient({ repository, confirm: PROVISION_CONFIRM, env: ENV });
  assert.equal(result.ok, true);
  assert.equal(result.tokenShownOnce, true);
  assert.match(result.clientId, /^gw-[0-9a-f]{12}$/);
  assert.equal(looksLikeGatewayToken(result.token), true);

  const stored = await repository.getClient(result.clientId);
  assert.equal(stored.tokenHash, hashForVerification(result.token));
  assert.notEqual(stored.tokenHash, result.token);
  assert.deepEqual(stored.scopes, [...READ_SCOPES]);
  assert.equal(stored.revokedAt, null);

  // Nothing the repository was handed contained the plaintext.
  const serialisedCalls = JSON.stringify(repository.calls);
  assert.equal(serialisedCalls.includes(result.token), false);
  const serialisedAudit = JSON.stringify(repository.audit);
  assert.equal(serialisedAudit.includes(result.token), false);
  assert.equal(serialisedAudit.includes(result.clientId), true);
  assert.match(serialisedAudit, /client:provision/);
});

test("each token is independently random, not derived from the client id", async () => {
  const repository = memoryRepository();
  const first = await provisionReadClient({ repository, confirm: PROVISION_CONFIRM, env: ENV });
  const second = await provisionReadClient({ repository, confirm: PROVISION_CONFIRM, env: ENV });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.clientId, second.clientId);
  assert.notEqual(first.token, second.token);
  assert.equal(first.token.includes(first.clientId), true);
  // Deterministic: a token the client id does not explain. Base64url secrets contain "_", so
  // splitting on it measured a fragment, not the secret; compare the part after the client id.
  const secretPart = (token) => String(token).slice(String(token).indexOf(first.clientId) + first.clientId.length);
  assert.equal(first.token.includes(first.clientId), true);
  assert.ok(secretPart(first.token).length >= 16, "the secret part keeps its entropy");
  assert.ok(secretPart(second.token).length >= 16, "the second secret part keeps its entropy");
  assert.notEqual(secretPart(first.token), secretPart(second.token), "each token has its own secret part");
});

test("revocation needs only the client id and is idempotent-safe", async () => {
  const repository = memoryRepository();
  const provisioned = await provisionReadClient({ repository, confirm: PROVISION_CONFIRM, env: ENV });
  assert.equal(provisioned.ok, true);

  const revoked = await revokeClientById({
    repository,
    clientId: provisioned.clientId,
    confirm: REVOKE_CONFIRM,
    env: ENV
  });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.revoked, true);
  const stored = await repository.getClient(provisioned.clientId);
  assert.ok(stored.revokedAt);

  const again = await revokeClientById({
    repository,
    clientId: provisioned.clientId,
    confirm: REVOKE_CONFIRM,
    env: ENV
  });
  assert.equal(again.ok, false);
  assert.equal(again.code, "client_not_found_or_already_revoked");

  const unknown = await revokeClientById({ repository, clientId: "gw-ffffffffffff", confirm: REVOKE_CONFIRM, env: ENV });
  assert.equal(unknown.ok, false);
});

test("revocation refuses a malformed id and a wrong confirmation", async () => {
  const repository = memoryRepository();
  const malformed = await revokeClientById({ repository, clientId: "not-a-client", confirm: REVOKE_CONFIRM, env: ENV });
  assert.equal(malformed.code, "malformed_client_id");
  const unconfirmed = await revokeClientById({ repository, clientId: "gw-0123456789ab", confirm: "yes", env: ENV });
  assert.equal(unconfirmed.code, "owner_approval_required");
  assert.equal(repository.calls.length, 0);
});

test("a token is never accepted as an input to revocation", async () => {
  const repository = memoryRepository();
  const provisioned = await provisionReadClient({ repository, confirm: PROVISION_CONFIRM, env: ENV });
  // Passing the plaintext where an id belongs is simply a malformed id: the tool has no token path.
  const attempt = await revokeClientById({
    repository,
    clientId: provisioned.token,
    confirm: REVOKE_CONFIRM,
    env: ENV
  });
  assert.equal(attempt.ok, false);
  assert.equal(attempt.code, "malformed_client_id");
});

test("credentials are redacted from every operator-facing string", () => {
  const env = { HABITAT_D1_API_TOKEN: "cf-super-secret-value" };
  const message = redactForOperator(
    "POST https://api.cloudflare.com/client/v4/accounts/x/d1/database failed: Bearer cf-super-secret-value (cf-super-secret-value)",
    env
  );
  assert.equal(message.includes("cf-super-secret-value"), false);
  assert.match(message, /\[redacted\]/);
  const token = redactForOperator("issued axg_gw-0123456789ab_abcdefghijklmnopqrstuvwxyz012345");
  assert.equal(token.includes("abcdefghijklmnopqrstuvwxyz012345"), false);
});

test("provisioning refuses to print a token when CI is set", () => {
  const script = fileURLToPath(new URL("../scripts/ax-gateway-client.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [script, "provision", "--confirm", PROVISION_CONFIRM], {
    env: {
      CI: "true",
      CLOUDFLARE_ACCOUNT_ID: ENV.CLOUDFLARE_ACCOUNT_ID,
      HABITAT_D1_API_TOKEN: ENV.HABITAT_D1_API_TOKEN
    },
    encoding: "utf8"
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /refusing_to_print_token_in_ci/);
  assert.equal(child.stderr.includes(ENV.HABITAT_D1_API_TOKEN), false);
});
