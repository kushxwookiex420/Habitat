#!/usr/bin/env node
/**
 * Configuration-only acceptance for the free-only Ax provider policy.
 *
 * This runner never plans, never executes a worker and never talks to a model provider: every check
 * resolves configuration from a synthetic environment and inspects the result. `fetch` is wrapped so
 * the report can prove the number of outbound calls is zero, and the credential used is a clearly
 * fake value so a leaked report cannot be mistaken for a real key.
 *
 * Usage: node scripts/staging-provider-acceptance.mjs [--json-out <path>]
 * Exit code is 0 only when every check passes. The report is machine readable and carries no
 * credential material: only codes, booleans, provider names and approved model ids.
 */

import { writeFileSync } from "node:fs";
import {
  FREE_OPENROUTER_MODELS,
  describeProviderStatus,
  isApprovedFreeModel,
  resolveAxProviderConfig
} from "../ax-providers.mjs";
import { redactMessageText } from "../ax-message-channel.mjs";

// A synthetic credential. It follows the real prefix so the redaction check exercises the real
// pattern, and it is long enough to be matched, but it is not a key and authorises nothing.
const SYNTHETIC_KEY = "sk-or-v1-synthetic-acceptance-value-not-a-real-key";

const checks = [];
function record(id, ok, detail = {}) {
  checks.push({ id, ok: Boolean(ok), detail });
  return Boolean(ok);
}

let providerRequests = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => {
  providerRequests += 1;
  return realFetch(...args);
};

const resolve = env => resolveAxProviderConfig({ AX_ORCHESTRATOR_ENABLED: "true", ...env });

// 1. No key: the command path must report provider_unconfigured and stay disabled.
const noKey = resolve({ AX_PROVIDER: "openrouter", AX_OPENROUTER_MODEL: "openrouter/free" });
record(
  "no_key_provider_unconfigured",
  noKey.code === "provider_unconfigured" && noKey.enabled === false && noKey.primary.configured === false,
  { code: noKey.code, enabled: noKey.enabled, configured: noKey.primary.configured }
);

// 2. A paid OpenRouter model is refused even when a key is present.
const paid = resolve({
  AX_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: SYNTHETIC_KEY,
  AX_OPENROUTER_MODEL: "openai/gpt-4o"
});
record(
  "paid_model_refused",
  paid.code === "paid_model_refused" &&
    paid.enabled === false &&
    paid.primary.model === null &&
    paid.primary.modelApproved === false &&
    paid.primary.configured === false,
  {
    code: paid.code,
    enabled: paid.enabled,
    model: paid.primary.model,
    modelApproved: paid.primary.modelApproved,
    configured: paid.primary.configured
  }
);

// 3. A free primary with a paid fallback disables the entire chain, not just the fallback.
const chain = resolve({
  AX_PROVIDER: "gemini",
  AX_GEMINI_MODEL: "gemini-2.5-flash-lite",
  GEMINI_API_KEY: SYNTHETIC_KEY,
  OPENROUTER_API_KEY: SYNTHETIC_KEY,
  AX_OPENROUTER_MODEL: "openai/gpt-4o",
  AX_PROVIDER_FALLBACKS: "openrouter"
});
const chainSummary = Object.fromEntries(chain.summary.map(p => [p.name, p]));
record(
  "paid_fallback_refuses_chain",
  chain.code === "paid_model_refused" &&
    chain.enabled === false &&
    chainSummary.gemini?.configured === true &&
    chainSummary.openrouter?.modelApproved === false,
  {
    code: chain.code,
    enabled: chain.enabled,
    primaryConfigured: chainSummary.gemini?.configured ?? null,
    fallbackApproved: chainSummary.openrouter?.modelApproved ?? null
  }
);

// 4. The free router is accepted by the resolver (configuration acceptance only: no request).
const free = resolve({
  AX_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: SYNTHETIC_KEY,
  AX_OPENROUTER_MODEL: "openrouter/free"
});
record(
  "free_model_accepted",
  free.enabled === true && free.code === null && free.primary.modelApproved === true,
  { enabled: free.enabled, code: free.code, model: free.primary.model, modelApproved: free.primary.modelApproved }
);

// 5. A model that is not on the allowlist is refused, and so is an unknown provider name.
const offList = resolve({
  AX_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: SYNTHETIC_KEY,
  AX_OPENROUTER_MODEL: "vendor/not-on-the-allowlist"
});
const unknownProvider = resolve({ AX_PROVIDER: "not-a-provider" });
record(
  "unlisted_model_refused",
  offList.code === "paid_model_refused" && offList.enabled === false && isApprovedFreeModel("vendor/not-on-the-allowlist") === false,
  { code: offList.code, enabled: offList.enabled, approvedByAllowlist: isApprovedFreeModel("vendor/not-on-the-allowlist") }
);
record(
  "unknown_provider_refused",
  unknownProvider.code === "unknown_provider" && unknownProvider.enabled === false,
  { code: unknownProvider.code, enabled: unknownProvider.enabled }
);

// 6. The credential is readable by the planner but absent from every serialisable view.
const keys = Object.keys(free.primary);
const serialised = JSON.stringify(free);
const status = describeProviderStatus(free);
const statusJson = JSON.stringify(status);
record(
  "api_key_not_enumerable",
  !keys.includes("apiKey") &&
    !serialised.includes(SYNTHETIC_KEY) &&
    !statusJson.includes(SYNTHETIC_KEY) &&
    free.primary.apiKey === SYNTHETIC_KEY,
  {
    enumerableKeys: keys,
    configLeaksKey: serialised.includes(SYNTHETIC_KEY),
    statusLeaksKey: statusJson.includes(SYNTHETIC_KEY),
    readableByCode: free.primary.apiKey === SYNTHETIC_KEY
  }
);

// 7. Log and notification text is redacted before it can carry a credential.
const redacted = redactMessageText(
  "authorization: Bearer " + SYNTHETIC_KEY + " and bare " + SYNTHETIC_KEY + " and ghp_0123456789abcdefghij"
);
record(
  "secret_redaction",
  !redacted.includes(SYNTHETIC_KEY) && !redacted.includes("ghp_0123456789abcdefghij") && redacted.includes("[redacted]"),
  { sample: redacted }
);

// 8. Every allowlisted id is a zero-price identifier, so the allowlist cannot silently grow a paid id.
record(
  "allowlist_is_zero_price",
  FREE_OPENROUTER_MODELS.length > 0 &&
    FREE_OPENROUTER_MODELS.every(model => model === "openrouter/free" || model.endsWith(":free")),
  { count: FREE_OPENROUTER_MODELS.length }
);

// 9. The instrumented fetch proves this whole run stayed off the network.
record("zero_provider_requests", providerRequests === 0, { providerRequests });

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  environment: "staging",
  mode: "configuration-only",
  providerRequests,
  checks,
  ok: checks.every(check => check.ok),
  failed: checks.filter(check => !check.ok).map(check => check.id)
};

const jsonOut = process.argv.indexOf("--json-out");
const text = JSON.stringify(report, null, 2) + "\n";
if (jsonOut !== -1 && process.argv[jsonOut + 1]) writeFileSync(process.argv[jsonOut + 1], text);
process.stdout.write(text);
process.exitCode = report.ok ? 0 : 1;
