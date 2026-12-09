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
import { createFileArtifactVerifier, runAgentTaskWorker } from "../ax-agent-task-worker.mjs";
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

export function resolveAgentWorkerConfig(env = {}) {
  const baseUrl = String(env.HABITAT_BASE_URL || "").trim();
  const token = String(env.HABITAT_WORKER_TOKEN || "").trim();
  const workerId = String(env.WORKER_ID || "").trim();
  const enabled = String(env.HABITAT_PROVIDER_EXECUTION_ENABLED || "").trim().toLowerCase() === "true";
  const providerName = String(env.HABITAT_AGENT_PROVIDER || "").trim().toLowerCase();
  const artifactsDir = String(env.HABITAT_AGENT_ARTIFACTS_DIR || "").trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(env.HABITAT_STAGING_D1_DATABASE_ID || "").trim();
  const productionDatabaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
  const d1Token = String(env.HABITAT_D1_API_TOKEN || "").trim();
  const missing = [];
  if (!baseUrl) missing.push("HABITAT_BASE_URL");
  if (!token) missing.push("HABITAT_WORKER_TOKEN");
  if (!workerId) missing.push("WORKER_ID");
  if (!artifactsDir) missing.push("HABITAT_AGENT_ARTIFACTS_DIR");
  if (!enabled) missing.push("HABITAT_PROVIDER_EXECUTION_ENABLED=true");
  if (!providerName) missing.push("HABITAT_AGENT_PROVIDER");
  if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (!databaseId) missing.push("HABITAT_STAGING_D1_DATABASE_ID");
  if (!d1Token) missing.push("HABITAT_D1_API_TOKEN");
  if (databaseId && productionDatabaseId && databaseId === productionDatabaseId) {
    return { ok: false, code: "agent_worker_staging_database_equals_production" };
  }
  if (providerName && !PROVIDERS[providerName]) return { ok: false, code: "agent_provider_unsupported", provider: providerName };
  if (providerName === "openhands") {
    if (!String(env.HABITAT_OPENHANDS_BASE_URL || "").trim()) missing.push("HABITAT_OPENHANDS_BASE_URL");
    if (!String(env.HABITAT_OPENHANDS_API_KEY || "").trim()) missing.push("HABITAT_OPENHANDS_API_KEY");
  }
  if (missing.length) return { ok: false, code: "agent_worker_configuration_incomplete", missing };

  const provider = createOpenHandsProvider({
    baseUrl: env.HABITAT_OPENHANDS_BASE_URL,
    apiKey: env.HABITAT_OPENHANDS_API_KEY
  });
  if (provider.configured !== true) {
    // The adapter evaluates the URL and key itself; its refusal is authoritative.
    return { ok: false, code: "agent_provider_unconfigured", missing: [...(provider.missing || [])], refusal: provider.refusal || null };
  }
  const verifier = createFileArtifactVerifier({
    resolvePath: (name) => containedArtifactPath(artifactsDir, name),
    verifierId: "verifier:file-artifacts"
  });
  const query = createD1RowQuery({ accountId, databaseId, apiToken: d1Token });
  const executionStore = createProviderExecutionStore({ query });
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
    baseUrl,
    token,
    workerId,
    providerId: "openhands",
    gateway,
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
  const result = await runAgentTaskWorker({
    baseUrl: config.baseUrl,
    token: config.token,
    workerId: config.workerId,
    gateway: config.gateway,
    providerId: config.providerId,
    maxExecutionMs: config.maxExecutionMs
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
