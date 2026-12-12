#!/usr/bin/env node
/**
 * Independent staging scheduler health check.
 *
 * Reads two things the tick workflow cannot fake:
 *   1. the durable scheduler row in staging D1 (`habitat_ax_scheduler`, id `primary`);
 *   2. the last *successful* run of the recurring tick workflow from the GitHub Actions API.
 *
 * It fails when either is older than its budget, when the row is missing, or when the tick history
 * cannot be read. It never prints a database id or a credential. The pure assessment function is
 * exported so the thresholds and missed-tick arithmetic are unit tested without any network.
 */

import { writeFileSync } from "node:fs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[0-9a-f]{32}$/i;
const REPOSITORY = /^[^/\s]+\/[^/\s]+$/;

export const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;
export const DEFAULT_SUCCESS_MAX_AGE_MS = 25 * 60 * 1000;

/**
 * @param {object} input
 * @param {number} [input.now] epoch milliseconds
 * @param {{updated_at?: string, revision?: number}|null} [input.schedulerRow]
 * @param {string|null} [input.lastSuccessAt] ISO timestamp of the last successful tick run
 * @param {number} [input.maxAgeMs] how old the scheduler row may be
 * @param {number} [input.successMaxAgeMs] how old the last successful tick run may be
 * @param {number} [input.intervalMs] expected cadence, used for missed ticks
 * @param {boolean} [input.tickHistoryAvailable]
 */
export function assessSchedulerHealth({
  now = Date.now(),
  schedulerRow = null,
  lastSuccessAt = null,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  successMaxAgeMs = DEFAULT_SUCCESS_MAX_AGE_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  tickHistoryAvailable = true
} = {}) {
  const reasons = [];
  const updatedMs = schedulerRow?.updated_at ? Date.parse(schedulerRow.updated_at) : NaN;
  const ageMs = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : null;

  if (!schedulerRow) reasons.push("scheduler_row_missing");
  else if (!Number.isFinite(updatedMs)) reasons.push("scheduler_row_timestamp_invalid");
  else if (ageMs > maxAgeMs) reasons.push("scheduler_stale");

  const successMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;
  const successAgeMs = Number.isFinite(successMs) ? Math.max(0, now - successMs) : null;

  if (!tickHistoryAvailable) reasons.push("tick_history_unavailable");
  else if (!lastSuccessAt) reasons.push("no_successful_tick");
  else if (!Number.isFinite(successMs)) reasons.push("tick_timestamp_invalid");
  else if (successAgeMs > successMaxAgeMs) reasons.push("tick_workflow_stale");

  return {
    ok: reasons.length === 0,
    reasons,
    ageMs,
    successAgeMs,
    missedTicks: ageMs == null ? null : Math.floor(ageMs / intervalMs),
    limits: { maxAgeMs, successMaxAgeMs, intervalMs },
    schedulerUpdatedAt: schedulerRow?.updated_at ?? null,
    schedulerRevision: schedulerRow?.revision ?? null,
    lastSuccessAt
  };
}

/** Validate configuration without printing any value. */
export function resolveHealthConfig(env = process.env) {
  const errors = [];
  const value = name => String(env[name] || "").trim();
  const staging = value("STAGING_D1_DATABASE_ID");
  const production = value("PRODUCTION_D1_DATABASE_ID");
  const account = value("CLOUDFLARE_ACCOUNT_ID");
  const token = value("HABITAT_D1_API_TOKEN") || value("CLOUDFLARE_API_TOKEN");
  const repository = value("GITHUB_REPOSITORY");
  const githubToken = value("GITHUB_TOKEN");
  const workflowFile = value("SCHEDULER_WORKFLOW_FILE");

  if (!UUID.test(staging)) errors.push("staging_database_id_missing_or_malformed");
  if (!UUID.test(production)) errors.push("production_database_id_missing_or_malformed");
  if (UUID.test(staging) && UUID.test(production) && staging.toLowerCase() === production.toLowerCase()) {
    errors.push("staging_equals_production");
  }
  if (!ACCOUNT.test(account)) errors.push("cloudflare_account_id_missing_or_malformed");
  if (!token) errors.push("d1_token_missing");
  if (!REPOSITORY.test(repository)) errors.push("github_repository_missing");
  if (!githubToken) errors.push("github_token_missing");
  if (!workflowFile) errors.push("scheduler_workflow_missing");

  const number = (name, fallback) => {
    const parsed = Number(value(name));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };

  return {
    ok: errors.length === 0,
    errors,
    config: {
      stagingDatabaseId: staging,
      accountId: account,
      token,
      repository,
      githubToken,
      workflowFile,
      intervalMs: number("SCHEDULER_INTERVAL_MS", DEFAULT_INTERVAL_MS),
      maxAgeMs: number("SCHEDULER_MAX_AGE_MS", DEFAULT_MAX_AGE_MS),
      successMaxAgeMs: number("SCHEDULER_SUCCESS_MAX_AGE_MS", DEFAULT_SUCCESS_MAX_AGE_MS)
    }
  };
}

async function querySchedulerRow(fetchImpl, config) {
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${config.stagingDatabaseId}/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ sql: "SELECT updated_at, revision FROM habitat_ax_scheduler WHERE id = 'primary'" })
    }
  );
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) {
    throw new Error(`d1_query_failed status=${response.status} code=${body?.errors?.[0]?.code ?? "unknown"}`);
  }
  return body.result?.[0]?.results?.[0] ?? null;
}

async function queryLastSuccessfulRun(fetchImpl, config) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${config.repository}/actions/workflows/${encodeURIComponent(config.workflowFile)}/runs?status=success&per_page=20`,
    {
      headers: {
        authorization: `Bearer ${config.githubToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "habitat-staging-scheduler-health"
      }
    }
  );
  if (!response.ok) throw new Error(`github_runs_query_failed status=${response.status}`);
  const body = await response.json().catch(() => null);
  const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
  return runs
    .map(run => run.run_started_at || run.created_at)
    .filter(value => typeof value === "string")
    .sort()
    .at(-1) ?? null;
}

/** Run the check against the configured staging D1 and GitHub repository. */
export async function checkSchedulerHealth({ env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const { ok, errors, config } = resolveHealthConfig(env);
  const checkedAt = new Date(now).toISOString();
  if (!ok) {
    return { ok: false, stage: "config", errors, checkedAt };
  }

  let schedulerRow;
  try {
    schedulerRow = await querySchedulerRow(fetchImpl, config);
  } catch (error) {
    return {
      ok: false,
      stage: "d1",
      checkedAt,
      reasons: ["scheduler_row_unreadable"],
      detail: String(error?.message || error).slice(0, 160)
    };
  }

  let lastSuccessAt = null;
  let tickHistoryAvailable = true;
  try {
    lastSuccessAt = await queryLastSuccessfulRun(fetchImpl, config);
  } catch (error) {
    tickHistoryAvailable = false;
    lastSuccessAt = null;
  }

  const assessment = assessSchedulerHealth({
    now,
    schedulerRow,
    lastSuccessAt,
    tickHistoryAvailable,
    maxAgeMs: config.maxAgeMs,
    successMaxAgeMs: config.successMaxAgeMs,
    intervalMs: config.intervalMs
  });

  return {
    ...assessment,
    stage: "checked",
    checkedAt,
    databaseIsStaging: true,
    repository: config.repository,
    workflowFile: config.workflowFile
  };
}

function render(report) {
  return JSON.stringify(report, null, 2);
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  const report = await checkSchedulerHealth();
  const text = render(report);
  console.log(text);
  const target = process.env.HEALTH_REPORT_PATH;
  if (target) {
    try {
      writeFileSync(target, text + "\n");
    } catch {
      // The report is already on stdout; a failed artifact write must not mask the health verdict.
    }
  }
  process.exitCode = report.ok ? 0 : 1;
}
