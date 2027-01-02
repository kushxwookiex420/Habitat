import test from "node:test";
import assert from "node:assert/strict";

import {
  FREE_OPENROUTER_MODELS,
  isApprovedFreeModel,
  resolveAxProviderConfig
} from "../ax-providers.mjs";

// The zero-cost policy is the difference between "free demo" and an invoice. These tests pin it:
// a paid identifier is refused before any request exists, and a refused provider can never be
// rescued by a fallback, because the whole chain is disabled.

const KEY = "sk-or-v1-not-a-real-key-0000000000000000";

function config(env) {
  return resolveAxProviderConfig({ AX_ORCHESTRATOR_ENABLED: "true", ...env });
}

test("only explicit zero-price identifiers are approved", () => {
  assert.equal(isApprovedFreeModel("openrouter/free"), true);
  assert.equal(isApprovedFreeModel("baidu/ernie-5.5-flash-preview:free"), true);
  assert.equal(isApprovedFreeModel("openai/gpt-4o"), false);
  assert.equal(isApprovedFreeModel("anthropic/claude-3.5-sonnet"), false);
  // A suffix alone is not membership: the list is explicit.
  assert.equal(isApprovedFreeModel("someone/unknown-model:free"), false);
  assert.ok(FREE_OPENROUTER_MODELS.every(model => model === "openrouter/free" || model.endsWith(":free")));
});

test("a paid model with a valid key is refused and disables Ax", () => {
  const resolved = config({ AX_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY, AX_OPENROUTER_MODEL: "openai/gpt-4o" });
  assert.equal(resolved.enabled, false);
  assert.equal(resolved.code, "paid_model_refused");
  assert.equal(resolved.primary.model, null, "a refused model must not be retained as usable");
  assert.equal(resolved.primary.requestedModel, "openai/gpt-4o");
  assert.equal(resolved.primary.modelApproved, false);
  assert.equal(resolved.primary.configured, false, "a key alone must not make a paid model usable");
  assert.match(resolved.error, /not on the free allowlist/);
});

test("a free model with a key enables the planner", () => {
  const resolved = config({ AX_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY, AX_OPENROUTER_MODEL: "openrouter/free" });
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.code, null);
  assert.equal(resolved.primary.model, "openrouter/free");
  assert.equal(resolved.primary.modelApproved, true);
});

test("a paid fallback refuses the whole chain, even with a free primary", () => {
  const resolved = config({
    AX_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: KEY,
    AX_OPENROUTER_MODEL: "openrouter/free",
    AX_PROVIDER_FALLBACKS: "openrouter"
  });
  assert.equal(resolved.enabled, true, "the primary alone is still free");

  // The dangerous shape: a free primary plus a provider configured with a paid model.
  const withPaidFallback = resolveAxProviderConfig({
    AX_ORCHESTRATOR_ENABLED: "true",
    AX_PROVIDER: "openai",
    AX_MODEL: "gpt-4o-mini",
    OPENROUTER_API_KEY: KEY,
    AX_OPENROUTER_MODEL: "openai/gpt-4o",
    AX_PROVIDER_FALLBACKS: "openrouter"
  });
  assert.equal(withPaidFallback.enabled, false);
  assert.equal(withPaidFallback.code, "paid_model_refused");
  assert.match(withPaidFallback.error, /openrouter/);
});

test("no key still reports provider_unconfigured, never paid_model_refused", () => {
  const resolved = config({ AX_PROVIDER: "openrouter", AX_OPENROUTER_MODEL: "openrouter/free" });
  assert.equal(resolved.enabled, false);
  assert.equal(resolved.code, "provider_unconfigured");
});

test("the orchestrator gate alone cannot enable a refused model", () => {
  const resolved = resolveAxProviderConfig({
    AX_ORCHESTRATOR_ENABLED: "false",
    AX_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: KEY,
    AX_OPENROUTER_MODEL: "openai/gpt-4o"
  });
  assert.equal(resolved.enabled, false);
  assert.equal(resolved.code, "paid_model_refused");
});

test("no configuration error or status summary ever contains the key", () => {
  const cases = [
    { AX_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY, AX_OPENROUTER_MODEL: "openai/gpt-4o" },
    { AX_PROVIDER: "openrouter", OPENROUTER_API_KEY: KEY, AX_OPENROUTER_MODEL: "openrouter/free" },
    { AX_PROVIDER: "openrouter" }
  ];
  for (const env of cases) {
    const resolved = config(env);
    const serialized = JSON.stringify(resolved);
    assert.equal(serialized.includes(KEY), false, "the key must not appear in resolved config");
    assert.equal(JSON.stringify(resolved.summary).includes(KEY), false);
  }
});
