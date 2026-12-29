#!/usr/bin/env node
/**
 * Headless AX agent worker.
 *
 * One bounded tick: claim a durable task delivery, execute it through an approved external agent,
 * report progress, verify the result independently and persist the terminal state.
 *
 * This worker is inert until the owner supplies a provider and a task credential. It refuses before
 * it claims anything, because claiming a delivery it cannot execute would turn a receipt into a
 * running task that no one can finish.
 *
 * Environment (names only; no value is ever printed):
 *   HABITAT_BASE_URL                  staging origin, https only
 *   HABITAT_WORKER_TOKEN              gateway client token with tasks:write
 *   WORKER_ID                         stable worker identity suffix
 *   HABITAT_PROVIDER_EXECUTION_ENABLED must be exactly "true" (owner activation gate)
 *   HABITAT_AGENT_PROVIDER            "openhands" (self-hosted, documented REST)
 *   HABITAT_OPENHANDS_BASE_URL        self-hosted OpenHands origin
 *   HABITAT_OPENHANDS_API_KEY         OpenHands API key
 *   HABITAT_AGENT_ARTIFACTS_DIR       where provider artifacts are materialized for verification
 *   HABITAT_AGENT_MAX_EXECUTION_MS    optional, default 600000
 *   CLOUDFLARE_ACCOUNT_ID             D1 account, for the durable execution store
 *   HABITAT_STAGING_D1_DATABASE_ID    staging database id (must differ from production)
 *   HABITAT_D1_API_TOKEN              D1 API token
 *
 * The durable execution store is required, not optional: without it a restarted worker cannot adopt
 * the execution it already dispatched, and the second process would start duplicate external work.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAgentProviderGateway } from "../ax-agent-provider.mjs";
import { createOpenHandsProvider } from "../ax-provider-openhands.mjs";
import { runAgentTaskWorker } from "../ax-agent-task-worker.mjs";
import { createD1AgentArtifactVerifier } from "../ax-agent-artifact-verifier.mjs";
import { createProviderExecutionStore } from "../d1-provider-execution-repository.mjs";
import { createD1RowQuery } from "../nexus-runtime.mjs";

const PROVIDERS = Object.freeze({ openhands: "openhands" });

/** A path inside the artifact root; anything else is refused before it is read. */
export function containedArtifactPath(rootDir, name) {
  const root = path.resolve(rootDir);
  const target = path.resolve(root, String(name || ""));
  if (target !== root && !target.startsWith(root + path.sep)) {
    const error = new Error("artifact path escapes the artifact root");
    error.code = "artifact_path_outside_root";
    throw error;
  }
  return target;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

/**
 * Validate the worker origin against the pinned staging identity. Every refusal is a code, and every
 * check runs before the worker can claim a delivery. A URL that is merely reachable is not enough:
 * the host must be the exact staging host, and it must not be the production host.
 */
export function evaluateStagingOrigin(raw, { stagingHost = "", productionHost = "" } = {}) {
  const value = String(raw || "").trim();
  if (!value) return { ok: false, code: "agent_worker_base_url_missing" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, code: "agent_worker_base_url_invalid" };
  }
  if (parsed.protocol !== "https:") return { ok: false, code: "agent_worker_base_url_insecure" };
  if (parsed.username || parsed.password) return { ok: false, code: "agent_worker_base_url_credentials" };
  if (parsed.search || parsed.hash) return { ok: false, code: "agent_worker_base_url_query" };
  if (parsed.port) return { ok: false, code: "agent_worker_base_url_port" };
  if (parsed.pathname !== "/" && parsed.pathname !== "") return { ok: false, code: "agent_worker_base_url_path" };
  const host = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return { ok: false, code: "agent_worker_base_url_loopback" };
  if (productionHost && host === productionHost.toLowerCase()) return { ok: false, code: "agent_worker_base_url_production" };
  if (host !== stagingHost.toLowerCase()) return { ok: false, code: "agent_worker_base_url_not_staging" };
  return { ok: true, baseUrl: parsed.origin };
}

export function resolveAgentWorkerConfig(env = {}) {
  const baseUrl = String(env.HABITAT_BASE_URL || "").trim();
  const token = String(env.HABITAT_WORKER_TOKEN || "").trim();
  const workerId = String(env.WORKER_ID || "").trim();
  const enabled = String(env.HABITAT_PROVIDER_EXECUTION_ENABLED || "").trim().toLowerCase() === "true";
  const providerName = String(env.HABITAT_AGENT_PROVIDER || "").trim().toLowerCase();
  const artifactsDir = String(env.HABITAT_AGENT_ARTIFACTS_DIR || "").trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const stagingHost = String(env.HABITAT_STAGING_HOST || "").trim().toLowerCase();
  const productionHost = String(env.HABITAT_PRODUCTION_HOST || "").trim().toLowerCase();
  const databaseId = String(env.HABITAT_STAGING_D1_DATABASE_ID || "").trim();
  const expectedDatabaseId = String(env.HABITAT_EXPECTED_STAGING_D1_DATABASE_ID || "").trim();
  const productionDatabaseId = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || "").trim();
  const d1Token = String(env.HABITAT_D1_API_TOKEN || "").trim();
  const missing = [];
  if (!baseUrl) missing.push("HABITAT_BASE_URL");
  if (!token) missing.push("HABITAT_WORKER_TOKEN");
  if (!workerId) missing.push("WORKER_ID");
  if (!artifactsDir) missing.push("HABITAT_AGENT_ARTIFACTS_DIR");
  if (!enabled) missing.push("HABITAT_PROVIDER_EXECUTION_ENABLED=true");
  if (!providerName) missing.push("HABITAT_AGENT_PROVIDER");
  if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (!stagingHost) missing.push("HABITAT_STAGING_HOST");
  if (!productionHost) missing.push("HABITAT_PRODUCTION_HOST");
  if (!databaseId) missing.push("HABITAT_STAGING_D1_DATABASE_ID");
  if (!expectedDatabaseId) missing.push("HABITAT_EXPECTED_STAGING_D1_DATABASE_ID");
  if (!productionDatabaseId) missing.push("HABITAT_PRODUCTION_D1_DATABASE_ID");
  if (!d1Token) missing.push("HABITAT_D1_API_TOKEN");
  if (providerName && !PROVIDERS[providerName]) return { ok: false, code: "agent_provider_unsupported", provider: providerName };
  if (providerName === "openhands") {
    if (!String(env.HABITAT_OPENHANDS_BASE_URL || "").trim()) missing.push("HABITAT_OPENHANDS_BASE_URL");
    if (!String(env.HABITAT_OPENHANDS_API_KEY || "").trim()) missing.push("HABITAT_OPENHANDS_API_KEY");
  }
  if (missing.length) return { ok: false, code: "agent_worker_configuration_incomplete", missing };
  if (stagingHost === productionHost) return { ok: false, code: "agent_worker_hosts_not_distinct" };
  const origin = evaluateStagingOrigin(baseUrl, { stagingHost, productionHost });
  if (!origin.ok) return origin;
  if (!UUID.test(databaseId)) return { ok: false, code: "agent_worker_staging_database_invalid" };
  if (!UUID.test(expectedDatabaseId)) return { ok: false, code: "agent_worker_expected_database_invalid" };
  if (!UUID.test(productionDatabaseId)) return { ok: false, code: "agent_worker_production_database_invalid" };
  if (databaseId === productionDatabaseId) return { ok: false, code: "agent_worker_staging_database_equals_production" };
  if (databaseId !== expectedDatabaseId) return { ok: false, code: "agent_worker_staging_database_mismatch" };

  const provider = createOpenHandsProvider({
    baseUrl: env.HABITAT_OPENHANDS_BASE_URL,
    apiKey: env.HABITAT_OPENHANDS_API_KEY
  });
  if (provider.configured !== true) {
    // The adapter evaluates the URL and key itself; its refusal is authoritative.
    return { ok: false, code: "agent_provider_unconfigured", missing: [...(provider.missing || [])], refusal: provider.refusal || null };
  }
  // Provider filenames are untrusted claims. Verification re-reads a deterministic provider-result
  // record from the durable D1 artifact store and binds the verdict to the task and execution id.
  const query = createD1RowQuery({ accountId, databaseId, apiToken: d1Token });
  const durableArtifacts = createD1AgentArtifactVerifier({ query });
  const verifier = durableArtifacts.verifier;
  if (verifier.ready !== true || verifier.durable !== true) {
    return { ok: false, code: "agent_artifact_verifier_unconfigured" };
  }
  const executionStore = createProviderExecutionStore({ query });
  // Schema is checked before the worker can claim anything. Construction above is offline, so
  // this preflight is the first D1 access and a missing migration refuses without a dispatch.
  const preflight = async () => {
    try {
      const [artifactSchema, executionSchema] = await Promise.all([
        durableArtifacts.artifactBackend.verifySchema(),
        executionStore.verifySchema()
      ]);
      if (artifactSchema.ok !== true) {
        return { ok: false, code: "agent_artifact_schema_missing", missing: artifactSchema.missing || [] };
      }
      if (executionSchema.ok !== true) {
        return { ok: false, code: "agent_execution_schema_missing", missing: executionSchema.missing || [] };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "agent_worker_preflight_unavailable", detail: String(error?.message || error).slice(0, 160) };
    }
  };
  const gateway = createAgentProviderGateway({
    providers: [provider],
    verifier,
    executionStore,
    executionEnabled: true,
    maxRetries: 0,
    maxConcurrent: 1,
    timeoutMs: Number(env.HABITAT_AGENT_EXECUTION_TIMEOUT_MS) || 15 * 60_000,
    audit: []
  });
  return {
    ok: true,
    baseUrl: origin.baseUrl,
    token,
    workerId,
    providerId: "openhands",
    gateway,
    verifier,
    preflight,
    artifactsDir,
    maxExecutionMs: Number(env.HABITAT_AGENT_MAX_EXECUTION_MS) || 10 * 60_000
  };
}

export async function main(env = process.env) {
  const config = resolveAgentWorkerConfig(env);
  if (!config.ok) {
    console.log(JSON.stringify({ ok: false, status: "refused", code: config.code, missing: config.missing || [] }));
    return 2;
  }
  const preflight = await config.preflight();
  if (!preflight.ok) {
    console.log(JSON.stringify({ ok: false, status: "refused", code: preflight.code, missing: preflight.missing || [] }));
    return 2;
  }
  // A graceful stop leaves the execution row and its lease intact, so the next run adopts it instead
  // of dispatching a second execution.
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const result = await runAgentTaskWorker({
    baseUrl: config.baseUrl,
    token: config.token,
    workerId: config.workerId,
    gateway: config.gateway,
    providerId: config.providerId,
    maxExecutionMs: config.maxExecutionMs,
    signal: shutdown.signal
  });
  console.log(JSON.stringify(result));
  if (result.status === "idle") return 0;
  return result.ok === true ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error("agent worker failed: " + String(error?.message || error).slice(0, 160));
    process.exitCode = 1;
  });
}
