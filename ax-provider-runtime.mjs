/**
 * Live AX provider gateway attachment.
 *
 * Constructs the durable execution store against the same D1 database the process already uses,
 * verifies migration 0031 **without applying it**, then builds the provider gateway with the store
 * injected. The gateway is never built on an unverified schema and is never reported as durable
 * unless the schema check and a real read both succeeded.
 *
 * External inference stays off unless HABITAT_PROVIDER_EXECUTION_ENABLED is exactly "true". That flag
 * is passed to the gateway, so the refusal happens at the gateway boundary even if a future route,
 * scheduler or mission calls submit(). The flag defaults off and this mission never sets it.
 *
 * The runtime deliberately does not create providers out of nothing. Provider adapters are injected;
 * when none exist the gateway is still constructed (so diagnostics are truthful) but
 * `readyForDispatch` is false and the missing dependency is named.
 *
 * Verification is durable when migration 0032 is present: artifacts live in D1, and an independent
 * verifier re-derives the manifest, digest, type, size and structure from storage before recording a
 * verdict. If that schema is absent the runtime refuses verification rather than silently falling
 * back to the instance filesystem. A ready verifier does not authorize execution; the execution flag
 * remains the separate, first-check gate.
 */
import path from "node:path";
import { createTaskVerifier, INDEPENDENT_VERIFIER_ID } from "./ax-task-verifier.mjs";
import { createAgentProviderGateway } from "./ax-agent-provider.mjs";
import { createFreeModelProvider, FREE_MODEL_DEFAULT } from "./ax-provider-free-model.mjs";
import { createArtifactStore } from "./ax-artifact-store.mjs";
import { createD1ArtifactBackend, ARTIFACT_MIGRATION, ARTIFACT_OBJECT_TABLE } from "./d1-artifact-store.mjs";
import { createDurableArtifactVerifier, DURABLE_VERIFIER_ID } from "./ax-durable-artifact-verifier.mjs";
import { createD1RowQuery } from "./nexus-runtime.mjs";
import {
  createD1ProviderExecutionStore,
  PROVIDER_EXECUTION_MIGRATION,
  PROVIDER_EXECUTION_TABLE
} from "./d1-provider-execution-repository.mjs";

export const PROVIDER_EXECUTION_FLAG = "HABITAT_PROVIDER_EXECUTION_ENABLED";
export const PROVIDER_GATEWAY_MIGRATION = PROVIDER_EXECUTION_MIGRATION;
export const PROVIDER_GATEWAY_TABLE = PROVIDER_EXECUTION_TABLE;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[0-9a-f]{32}$/i;

/** Verification that is explicitly unavailable, never a silent pass. */
export function createRefusingVerifier(reason = "No contained artifact directory is configured, so no provider result can be independently verified.") {
  return {
    verify: async () => ({
      verified: false,
      verifierId: "verifier:unavailable",
      reason
    })
  };
}

/**
 * Validate the staging-only target without printing any value.
 * Staging is proven by the Render service name or an explicit target label; a production id is
 * refused outright, and a configured known-staging id must match the database the process uses.
 */
export function resolveProviderRuntimeConfig(env = process.env) {
  const value = name => String(env[name] || "").trim();
  const errors = [];
  const accountId = value("CLOUDFLARE_ACCOUNT_ID");
  const databaseId = value("HABITAT_D1_DATABASE_ID");
  const apiToken = value("HABITAT_D1_API_TOKEN");
  const stagingId = value("HABITAT_STAGING_D1_DATABASE_ID");
  const productionId = value("HABITAT_PRODUCTION_D1_DATABASE_ID") || value("HABITAT_D1_PRODUCTION_DATABASE_ID");
  const serviceName = value("RENDER_SERVICE_NAME") || value("HABITAT_SERVICE_NAME");
  const serviceId = value("RENDER_SERVICE_ID");
  const explicitTarget = value("HABITAT_RUNTIME_TARGET").toLowerCase();
  const artifactsDir = value("HABITAT_ARTIFACTS_DIR");

  // Render injects RENDER_SERVICE_ID/NAME automatically. The explicit staging service id is a stable
  // non-production marker even if a display name is changed; both are public identifiers.
  const stagingTarget = explicitTarget === "staging" || /staging/i.test(serviceName) || serviceId === "srv-dc2gddek1f9s73fu1gi0";
  if (!stagingTarget) errors.push("staging_target_unconfirmed");
  if (!ACCOUNT.test(accountId)) errors.push("cloudflare_account_id_missing_or_malformed");
  if (!UUID.test(databaseId)) errors.push("staging_database_id_missing_or_malformed");
  if (!apiToken) errors.push("d1_token_missing");
  if (stagingId && UUID.test(stagingId) && stagingId.toLowerCase() !== databaseId.toLowerCase()) {
    errors.push("known_staging_database_id_mismatch");
  }
  if (productionId && UUID.test(productionId) && productionId.toLowerCase() === databaseId.toLowerCase()) {
    errors.push("production_database_target_refused");
  }

  return {
    ok: errors.length === 0,
    errors,
    accountId,
    databaseId,
    apiToken,
    serviceName,
    serviceId,
    stagingTarget,
    artifactsDir: artifactsDir && path.isAbsolute(artifactsDir) ? artifactsDir : null,
    artifactsDirRejected: Boolean(artifactsDir) && !path.isAbsolute(artifactsDir),
    executionEnabled: value(PROVIDER_EXECUTION_FLAG).toLowerCase() === "true",
    maxConcurrent: Math.max(1, Math.min(4, Number(value("HABITAT_PROVIDER_MAX_CONCURRENT")) || 1)),
    maxArtifactBytes: Math.max(1_024, Math.min(1_048_576, Number(value("HABITAT_MAX_ARTIFACT_BYTES")) || 262_144))
  };
}

function emptyStatus(config, extra = {}) {
  return {
    ok: false,
    stage: "unavailable",
    durable: "unverified",
    executionEnabled: config.executionEnabled,
    executionGate: { flag: PROVIDER_EXECUTION_FLAG, enabled: config.executionEnabled, defaulted: true },
    schema: { verified: false, migration: PROVIDER_GATEWAY_MIGRATION, table: PROVIDER_GATEWAY_TABLE, missing: [] },
    providers: { count: 0, ids: [] },
    verifier: { mode: "unavailable", verifierId: null, ready: false },
    artifacts: {
      durable: "unavailable",
      schema: { verified: false, migration: ARTIFACT_MIGRATION, table: ARTIFACT_OBJECT_TABLE, missing: [] },
      maxBytes: config.maxArtifactBytes,
      counts: null
    },
    gateway: null,
    readyForDispatch: false,
    reasons: [],
    checkedAt: null,
    ...extra
  };
}

/**
 * The built-in free-first execution adapter.
 *
 * Registering it is not enabling it: the gateway still refuses every dispatch unless
 * HABITAT_PROVIDER_EXECUTION_ENABLED is exactly "true", and the adapter itself is only `configured`
 * with an OpenRouter key AND a model on the free allowlist. With no key nothing is registered, so a
 * deployment that has not been given one reports `provider_adapters_missing` instead of a provider
 * that could not work. `HABITAT_FREE_MODEL_PROVIDER=off` removes it even when a key exists.
 */
export function resolveDefaultProviders(env = process.env) {
  const value = name => String(env[name] || "").trim();
  if (value("HABITAT_FREE_MODEL_PROVIDER").toLowerCase() === "off") return [];
  const apiKey = value("OPENROUTER_API_KEY");
  if (!apiKey) return [];
  return [
    createFreeModelProvider({
      apiKey,
      model: value("HABITAT_FREE_MODEL") || value("AX_OPENROUTER_MODEL") || FREE_MODEL_DEFAULT,
      timeoutMs: Number(value("HABITAT_FREE_MODEL_TIMEOUT_MS")) || undefined,
      maxTokens: Number(value("HABITAT_FREE_MODEL_MAX_TOKENS")) || undefined,
      maxPromptChars: Number(value("HABITAT_FREE_MODEL_MAX_PROMPT_CHARS")) || undefined
    })
  ];
}

/**
 * @param {object} options
 * @param {object} [options.env]              process environment
 * @param {object} [options.store]            injected execution store (tests/embedders); live uses D1
 * @param {object[]} [options.providers]      approved provider adapters; none exist in this repository
 * @param {object} [options.verifier]         injected independent verifier
 * @param {object} [options.artifactBackend]  injected D1 artifact backend (tests/embedders)
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.now]
 * @param {object} [options.log]
 */
export function createDurableProviderRuntime({
  env = process.env,
  store = null,
  providers = null,
  verifier = null,
  artifactBackend = null,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
  log = console
} = {}) {
  const config = resolveProviderRuntimeConfig(env);
  // An explicit injection wins outright, including an empty list (tests and embedders rely on that).
  const approvedProviders = Array.isArray(providers) ? providers.filter(Boolean) : resolveDefaultProviders(env);
  let current = emptyStatus(config, { reasons: ["not_initialized"] });
  let gateway = null;
  let executionStore = null;
  let artifactStore = null;
  let verifierMode = "refuse_all";
  let initializing = null;

  function status() {
    return {
      ...current,
      schema: { ...current.schema },
      providers: { ...current.providers, ids: [...current.providers.ids] },
      verifier: { ...current.verifier },
      artifacts: {
        ...current.artifacts,
        schema: { ...current.artifacts.schema },
        counts: current.artifacts.counts ? { ...current.artifacts.counts } : null
      }
    };
  }

  function resolveVerifier(durableStore) {
    if (verifier && typeof verifier.verify === "function") {
      return { verifier, info: { mode: "injected", verifierId: INDEPENDENT_VERIFIER_ID, ready: true } };
    }
    // The durable store wins when it is available. A local directory is a development fallback,
    // never a substitute for authoritative evidence, so it is only chosen when no durable store
    // exists and it is never reported as durable.
    if (durableStore) {
      return {
        verifier: createDurableArtifactVerifier({ store: durableStore, backend: durableStore.backend.raw, now, requireDurable: true }),
        info: { mode: "durable-artifacts", verifierId: DURABLE_VERIFIER_ID, ready: true, durable: true }
      };
    }
    if (config.artifactsDir) {
      return {
        verifier: createTaskVerifier({ artifactsDir: config.artifactsDir, rootDir: process.cwd() }),
        info: { mode: "independent-artifacts", verifierId: INDEPENDENT_VERIFIER_ID, ready: true, durable: false }
      };
    }
    return { verifier: createRefusingVerifier("No durable artifact schema or contained artifact directory is configured, so no provider result can be independently verified."), info: { mode: "refuse_all", verifierId: "verifier:unavailable", ready: false } };
  }

  async function initialize() {
    if (initializing) return initializing;
    initializing = (async () => {
      if (!config.ok) {
        current = emptyStatus(config, { durable: "unavailable", reasons: [...config.errors], checkedAt: now() });
        log.warn?.("PROVIDER_GATEWAY_UNAVAILABLE", config.errors.join(","));
        return status();
      }

      let candidate = store;
      try {
        if (!candidate) {
          candidate = createD1ProviderExecutionStore({
            accountId: config.accountId,
            databaseId: config.databaseId,
            apiToken: config.apiToken,
            fetchImpl
          });
        }
        // Verification only: this must never create the table. A missing migration is a refusal.
        const schema = await candidate.verifySchema();
        if (!schema || schema.ok !== true) {
          current = emptyStatus(config, {
            durable: "unavailable",
            reasons: ["provider_execution_schema_missing"],
            schema: {
              verified: false,
              migration: PROVIDER_GATEWAY_MIGRATION,
              table: PROVIDER_GATEWAY_TABLE,
              missing: Array.isArray(schema?.missing) ? schema.missing : [PROVIDER_GATEWAY_TABLE]
            },
            checkedAt: now()
          });
          log.warn?.("PROVIDER_GATEWAY_SCHEMA_MISSING", String(PROVIDER_GATEWAY_MIGRATION));
          return status();
        }

        // A real read proves the table shape, not just the table name. If the columns are absent this
        // fails and the store is reported unavailable rather than durable.
        const counts = await candidate.counts();
        const active = await candidate.countActive({});

        // Durable artifacts use the same D1 database, but a separate, additive schema. A missing
        // 0032 is reported precisely; it must never cause a fallback to the instance filesystem.
        let artifactBackendCandidate = artifactBackend;
        // An injected execution store marks an embedded/test runtime: it must not reach for a live
        // D1 artifact backend it was not given. Live construction (store === null) uses D1.
        if (!artifactBackendCandidate && !store) {
          artifactBackendCandidate = createD1ArtifactBackend({
            query: createD1RowQuery({
              accountId: config.accountId,
              databaseId: config.databaseId,
              apiToken: config.apiToken,
              fetchImpl
            }),
            maxBytes: config.maxArtifactBytes
          });
        }
        let artifactSchema = { ok: false, migration: ARTIFACT_MIGRATION, missing: [ARTIFACT_OBJECT_TABLE] };
        let artifactCounts = null;
        if (artifactBackendCandidate) {
          try {
            artifactSchema = await artifactBackendCandidate.verifySchema();
            if (artifactSchema?.ok === true) {
              artifactStore = createArtifactStore({
                backend: artifactBackendCandidate,
                maxBytes: config.maxArtifactBytes
              });
              artifactCounts = await artifactBackendCandidate.counts();
            }
          } catch (error) {
            artifactStore = null;
            artifactSchema = { ok: false, migration: ARTIFACT_MIGRATION, missing: [ARTIFACT_OBJECT_TABLE] };
            log.warn?.("ARTIFACT_STORE_UNAVAILABLE", String(error?.message || error).slice(0, 160));
          }
        }

        const resolved = resolveVerifier(artifactStore);
        verifierMode = resolved.info.mode;
        gateway = createAgentProviderGateway({
          providers: approvedProviders,
          verifier: resolved.verifier,
          executionStore: candidate,
          executionEnabled: config.executionEnabled,
          maxConcurrent: config.maxConcurrent,
          // No automatic provider retries while the live execution flag is off, and the runtime never
          // enables retries for external agents without a separate owner decision.
          maxRetries: 0,
          now
        });
        executionStore = candidate;

        const reasons = [];
        if (approvedProviders.length === 0) reasons.push("provider_adapters_missing");
        if (artifactSchema?.ok !== true) reasons.push("artifact_schema_missing");
        if (resolved.info.ready !== true) reasons.push("verifier_unavailable");

        current = {
          ok: true,
          stage: "initialized",
          durable: "initialized",
          executionEnabled: config.executionEnabled,
          executionGate: { flag: PROVIDER_EXECUTION_FLAG, enabled: config.executionEnabled, defaulted: true },
          schema: { verified: true, migration: PROVIDER_GATEWAY_MIGRATION, table: PROVIDER_GATEWAY_TABLE, missing: [] },
          providers: { count: approvedProviders.length, ids: approvedProviders.map(provider => String(provider?.id || "unknown")) },
          verifier: resolved.info,
          artifacts: {
            durable: artifactSchema?.ok === true ? "initialized" : "unavailable",
            schema: {
              verified: artifactSchema?.ok === true,
              migration: ARTIFACT_MIGRATION,
              table: ARTIFACT_OBJECT_TABLE,
              missing: Array.isArray(artifactSchema?.missing) ? artifactSchema.missing : []
            },
            maxBytes: config.maxArtifactBytes,
            counts: artifactCounts
          },
          gateway: gateway.snapshot(),
          readyForDispatch: approvedProviders.length > 0 && resolved.info.ready === true && config.executionEnabled,
          activeExecutions: active,
          counts,
          reasons,
          checkedAt: now()
        };
        if (reasons.length) log.warn?.("PROVIDER_GATEWAY_DEGRADED", reasons.join(","));
        return status();
      } catch (error) {
        current = emptyStatus(config, {
          durable: "unavailable",
          reasons: ["provider_execution_store_unavailable"],
          detail: String(error?.message || error).slice(0, 160),
          checkedAt: now()
        });
        log.error?.("PROVIDER_GATEWAY_INIT_FAILED", String(error?.message || error).slice(0, 160));
        return status();
      }
    })();
    return initializing;
  }

  return Object.freeze({
    initialize,
    status,
    gateway: () => gateway,
    store: () => executionStore,
    artifacts: () => artifactStore,
    config: () => ({
      ok: config.ok,
      errors: [...config.errors],
      stagingTarget: config.stagingTarget,
      executionEnabled: config.executionEnabled,
      verifierMode,
      maxArtifactBytes: config.maxArtifactBytes
    })
  });
}
