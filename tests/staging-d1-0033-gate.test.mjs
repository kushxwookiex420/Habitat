import test from "node:test";
import assert from "node:assert/strict";
import { CONFIRMATION, evaluateStagingGate } from "../scripts/staging-d1-0033-gate.mjs";

/**
 * The 0033 workflow applies a schema change to staging, so its gate is tested like 0032's: the owner
 * must dispatch it, the phrase must match exactly, and a target that equals production must fail
 * closed before any network call.
 */

const STAGING = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const ACCOUNT = "a".repeat(32);

function env(overrides = {}) {
  return {
    ACTOR: "kushxwookiex420",
    OWNER: "kushxwookiex420",
    CONFIRM: CONFIRMATION,
    TARGET: STAGING,
    PRODUCTION,
    ACCOUNT,
    TOKEN: "token-value-never-printed",
    ...overrides
  };
}

test("a non-owner dispatch is refused and executes nothing", () => {
  const result = evaluateStagingGate(env({ ACTOR: "someone-else" }));
  assert.equal(result.ok, false);
  assert.equal(result.execute, false);
  assert.equal(result.code, "owner_dispatch_required");
});

test("the confirmation phrase is exact", () => {
  for (const phrase of ["", "apply-0032-staging", "apply-0033-staging ", "APPLY-0033-STAGING"]) {
    const result = evaluateStagingGate(env({ CONFIRM: phrase }));
    assert.equal(result.ok, true, phrase);
    assert.equal(result.execute, false, phrase);
    assert.equal(result.code, "confirmation_required");
  }
});

test("a staging target that equals production is refused", () => {
  const result = evaluateStagingGate(env({ TARGET: PRODUCTION }));
  assert.equal(result.ok, false);
  assert.equal(result.execute, false);
  assert.ok(result.reasons.includes("staging_target_equals_production"));
});

test("malformed identifiers fail closed", () => {
  const result = evaluateStagingGate(env({ TARGET: "", PRODUCTION: "nope", ACCOUNT: "short" }));
  assert.equal(result.ok, false);
  assert.equal(result.execute, false);
  assert.ok(result.reasons.includes("staging_database_id_missing_or_malformed"));
  assert.ok(result.reasons.includes("production_database_id_missing_or_malformed"));
  assert.ok(result.reasons.includes("cloudflare_account_id_missing_or_malformed"));
});

test("a missing token fails closed", () => {
  const result = evaluateStagingGate(env({ TOKEN: "" }));
  assert.equal(result.ok, false);
  assert.equal(result.execute, false);
  assert.ok(result.reasons.includes("d1_api_token_missing"));
});

test("a complete owner dispatch with a distinct staging target is authorized", () => {
  const result = evaluateStagingGate(env());
  assert.equal(result.ok, true);
  assert.equal(result.execute, true);
  assert.equal(result.code, "authorized");
  assert.deepEqual(result.reasons, []);
});

test("no identifier or credential appears in the result", () => {
  const result = evaluateStagingGate(env({ TOKEN: "super-secret-token-value" }));
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("super-secret-token-value"), false);
  assert.equal(serialized.includes(STAGING), false);
  assert.equal(serialized.includes(PRODUCTION), false);
});
