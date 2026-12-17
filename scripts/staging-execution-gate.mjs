#!/usr/bin/env node
/**
 * Mission 206 staging execution safety gate.
 *
 * Default is OFF. Missing, malformed, non-staging or ambiguous configuration refuses execution.
 * This module only evaluates non-secret configuration and never logs raw target identifiers,
 * credentials, tokens or secret values. It has no network or database side effects.
 */

import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const STAGING_SERVICE_URL = "https://habitat-staging-e3ie.onrender.com";
export const PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";
export const STAGING_EXECUTION_GATE_STATUS = "staging_execution_gate";
export const STAGING_ENVIRONMENT = "staging";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function fingerprint(value) {
  return createHash("sha256").update(String(value).toLowerCase()).digest("hex").slice(0, 16);
}

function reasonsForDatabaseIdentity(stagingDb, productionDb) {
  const reasons = [];
  if (!stagingDb) reasons.push("staging_database_id_missing");
  else if (!UUID_PATTERN.test(stagingDb)) reasons.push("staging_database_id_malformed");
  if (!productionDb) reasons.push("production_database_id_missing");
  else if (!UUID_PATTERN.test(productionDb)) reasons.push("production_database_id_malformed");
  if (stagingDb && productionDb && stagingDb.toLowerCase() === productionDb.toLowerCase()) {
    reasons.push("staging_database_matches_production");
  }
  if (stagingDb && stagingDb.toLowerCase() === PRODUCTION_D1_DATABASE_ID) {
    reasons.push("staging_database_is_known_production");
  }
  return reasons;
}

/**
 * Evaluate the complete staging execution gate.
 *
 * Every condition is required. There is no legacy fallback and no production override.
 */
export function evaluateStagingExecutionGate(env = {}) {
  const reasons = [];
  const enabled = env.HABITAT_STAGING_EXECUTION_ENABLED === "true";
  const ownerApproved = env.HABITAT_STAGING_OWNER_APPROVED === "true";
  const environment = typeof env.HABITAT_ENVIRONMENT === "string" ? env.HABITAT_ENVIRONMENT : "";
  const baseUrl = clean(env.STAGING_BASE_URL ?? env.HABITAT_BASE_URL).replace(/\/+$/, "");
  const stagingDb = clean(env.HABITAT_STAGING_D1_DATABASE_ID ?? env.STAGING_D1_DATABASE_ID).toLowerCase();
  const productionDb = clean(env.HABITAT_D1_DATABASE_ID ?? env.PRODUCTION_D1_DATABASE_ID).toLowerCase();
  const expectedCommit = clean(env.HABITAT_EXPECTED_STAGING_COMMIT ?? env.STAGING_EXPECTED_COMMIT);

  if (!enabled) reasons.push("execution_gate_not_enabled");
  if (!ownerApproved) reasons.push("owner_approval_missing");
  if (environment !== STAGING_ENVIRONMENT) reasons.push("environment_not_staging");
  if (!baseUrl) reasons.push("staging_base_url_missing");
  else if (baseUrl !== STAGING_SERVICE_URL) reasons.push("staging_base_url_invalid");
  reasons.push(...reasonsForDatabaseIdentity(stagingDb, productionDb));
  if (!expectedCommit) reasons.push("expected_commit_missing");
  else if (!COMMIT_PATTERN.test(expectedCommit)) reasons.push("expected_commit_invalid");

  const uniqueReasons = [...new Set(reasons)];
  const ok = uniqueReasons.length === 0;
  const result = {
    ok,
    execute: ok,
    enabled,
    ownerApproved,
    scope: STAGING_ENVIRONMENT,
    status: ok ? "staging_execution_gate_passed" : "staging_execution_gate_disabled",
    reasons: uniqueReasons,
    reason: uniqueReasons[0] || null,
    target: {
      service: STAGING_SERVICE_URL,
      environment: environment || null,
      databaseBound: Boolean(stagingDb && UUID_PATTERN.test(stagingDb)),
      productionExcluded: Boolean(
        stagingDb && productionDb && stagingDb !== productionDb && stagingDb !== PRODUCTION_D1_DATABASE_ID
      ),
      databaseFingerprint: stagingDb && UUID_PATTERN.test(stagingDb) ? fingerprint(stagingDb) : null
    },
    expectedCommit: expectedCommit || null,
    secretsLogged: false,
    legacyFallback: false,
    mutationsPerformed: false,
    networkUsed: false
  };
  return result;
}

export function formatStagingExecutionGateSummary(result) {
  const lines = [
    `Staging execution gate: ${result.ok ? "PASS" : "DISABLED"}`,
    `Scope: ${result.scope}`,
    `Execute: ${result.execute === true ? "true" : "false"}`,
    `Status: ${result.status}`
  ];
  if (!result.ok) lines.push(`Reason: ${result.reason}`);
  if (result.reasons?.length > 1) lines.push(`Reasons: ${result.reasons.join(", ")}`);
  lines.push("Legacy fallback: disabled");
  return lines.join("\n");
}

export function writeGitHubGateOutput(result, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return;
  const lines = [
    `execute=${result.execute === true ? "true" : "false"}`,
    `gate_status=${result.status}`,
    `gate_reason=${result.reason || "none"}`,
    `expected_commit=${result.expectedCommit || ""}`
  ];
  appendFileSync(outputPath, lines.join("\n") + "\n");
}

function runCli(args = process.argv.slice(2), env = process.env) {
  const result = evaluateStagingExecutionGate(env);
  const json = JSON.stringify(result, null, 2);
  console.log(json);
  if (args.includes("--github-output")) writeGitHubGateOutput(result, env.GITHUB_OUTPUT);
  if (args.includes("--summary") && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, formatStagingExecutionGateSummary(result) + "\n");
  }
  if (args.includes("--strict") && !result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runCli();
}
