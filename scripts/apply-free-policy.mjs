#!/usr/bin/env node
/**
 * Apply the free-only provider policy to ax-providers.mjs.
 *
 * A unified diff was mangled by YAML block indentation, so this performs the same change as exact
 * string replacements. It aborts unless every anchor is present exactly once, so it can never produce
 * a half-applied policy: either the whole change lands or the file is left untouched.
 */

import { readFileSync, writeFileSync } from "node:fs";

const PATH = "ax-providers.mjs";
const original = readFileSync(PATH, "utf8");
let source = original;

function replaceOnce(label, needle, replacement) {
  const parts = source.split(needle);
  if (parts.length !== 2) {
    console.error(`ANCHOR_FAILED ${label}: expected exactly one match, found ${parts.length - 1}`);
    process.exit(1);
  }
  source = parts[0] + replacement + parts[1];
  console.log(`applied ${label}`);
}

const ALLOWLIST = `/**
 * Zero-cost model allowlist.
 *
 * OpenRouter bills any model listed beside a \`:free\` model in a fallback array, so "mostly free" is
 * not free: one substitution is a charge. Ax therefore accepts an EXPLICIT list of zero-price model
 * identifiers and nothing else. \`openrouter/free\` is the documented Free Models Router, which only
 * falls back to other free models; the rest are catalog entries the provider currently lists at $0
 * for both prompt and completion. There is deliberately no "allow paid" switch: an identifier that is
 * not on this list is refused, and the planner fails closed instead of spending.
 *
 * Evidence: openrouter.ai/docs/guides/routing/model-variants/free (paid fallbacks are billed),
 * openrouter.ai/docs/api_reference/limits (20/min, 50/day free), openrouter.ai/collections/free-models.
 */
export const FREE_OPENROUTER_MODELS = Object.freeze([
  "openrouter/free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "baidu/ernie-5.5-flash-preview:free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "liquid/lfm-3-1.7b:free",
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "recursive/flint-v1.1:free",
  "scaledown/toolcall:free",
  "particle-ai/particle-1:free",
  "perplexity/pplx-decider-v1.3:free"
]);

export function isApprovedFreeModel(model) {
  return FREE_OPENROUTER_MODELS.includes(String(model || "").trim());
}

`;

replaceOnce("allowlist", "function buildProvider(name, env) {", ALLOWLIST + "function buildProvider(name, env) {");

const OLD_PROVIDER = `  return Object.freeze({
    name,
    label: spec.label,
    baseUrl: trimBaseUrl(env[\`AX_\${name.toUpperCase()}_BASE_URL\`], spec.baseUrl),
    model: String(env[spec.modelEnv] || spec.defaultModel).trim(),
    apiKey: String(env[spec.keyEnv] || "").trim(),
    configured: Boolean(String(env[spec.keyEnv] || "").trim())
  });`;

const NEW_PROVIDER = `  const requestedModel = String(env[spec.modelEnv] || spec.defaultModel).trim();
  // Only OpenRouter is price-gated here; the allowlist names its zero-price catalog entries.
  const modelApproved = name === "openrouter" ? isApprovedFreeModel(requestedModel) : true;
  const hasKey = Boolean(String(env[spec.keyEnv] || "").trim());
  const provider = {
    name,
    label: spec.label,
    baseUrl: trimBaseUrl(env[\`AX_\${name.toUpperCase()}_BASE_URL\`], spec.baseUrl),
    model: modelApproved ? requestedModel : null,
    requestedModel,
    modelApproved,
    // A refused model means the provider is not usable at all: a key alone must never enable it.
    configured: hasKey && modelApproved
  };
  // The credential is readable by the planner but NOT enumerable, so JSON.stringify(config),
  // console.log(config) and any status payload built from this object cannot leak it. A test pins this.
  Object.defineProperty(provider, "apiKey", { value: String(env[spec.keyEnv] || "").trim(), enumerable: false });
  return Object.freeze(provider);`;

replaceOnce("provider-object", OLD_PROVIDER, NEW_PROVIDER);

const OLD_GATE = "  const enabled = gate && configured.length > 0;";
const NEW_GATE = `  const refusedModels = providers.filter(provider => provider.modelApproved === false);
  const enabled = gate && configured.length > 0 && refusedModels.length === 0;
  if (refusedModels.length) {
    return Object.freeze({
      enabled: false,
      code: "paid_model_refused",
      error:
        "Zero-cost policy: " +
        refusedModels
          .map(provider => provider.name + " model \\\"" + provider.requestedModel + "\\\" is not on the free allowlist")
          .join("; ") +
        ". Choose a model ending in :free from FREE_OPENROUTER_MODELS, or openrouter/free. No request was sent.",
      primary,
      fallbacks: Object.freeze(fallbacks),
      providers,
      summary: Object.freeze(
        providers.map(provider => ({
          name: provider.name,
          label: provider.label,
          model: provider.model,
          modelApproved: provider.modelApproved,
          configured: provider.configured
        }))
      )
    });
  }`;

replaceOnce("gate", OLD_GATE, NEW_GATE);

const OLD_SUMMARY = `        model: provider.model,
        configured: provider.configured
      }))`;
const NEW_SUMMARY = `        model: provider.model,
        modelApproved: provider.modelApproved,
        configured: provider.configured
      }))`;

replaceOnce("summary", OLD_SUMMARY, NEW_SUMMARY);

writeFileSync(PATH, source);
console.log("FREE_OPENROUTER_MODELS count", (source.match(/FREE_OPENROUTER_MODELS/g) || []).length);
console.log("paid_model_refused count", (source.match(/paid_model_refused/g) || []).length);
console.log("enumerable false count", (source.match(/enumerable: false/g) || []).length);
console.log("bytes before/after", original.length, source.length);
