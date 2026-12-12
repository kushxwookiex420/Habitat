#!/usr/bin/env node
/**
 * Staging credential inventory and redacted verification (Gate 1).
 *
 * Purpose: replace "a workflow exists" with "the credential is observed to work". Every call in this
 * script is a read: GET requests, plus one Cloudflare D1 `SELECT` (the D1 HTTP API requires POST even
 * for a read; the statement text is a frozen constant and is checked before it is sent).
 *
 * Rules this file follows:
 *   - A credential VALUE never leaves this process. Only presence (boolean), length (number) and the
 *     name of the variable are reported. Errors carry an error name or a numeric status, never a
 *     request header.
 *   - An unreadable or unavailable check is NOT a pass. It is reported as FAIL (`unverified`) when
 *     the check is required, and the exit code is non-zero.
 *   - `--dry-run` performs no network request at all and reports configuration presence only, so it
 *     is safe to run in an environment with no secrets.
 *   - The staging host, the staging database id and the production database id are constants. The
 *     environment cannot widen them: a value that does not match is a refusal, not a new target.
 *
 * Usage:
 *   node scripts/staging-credential-inventory.mjs --dry-run
 *   node scripts/staging-credential-inventory.mjs --out .scratch/credential-inventory
 *
 * Exit code 0 when every required check passed, 1 otherwise.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

/** The only staging host this script will call. */
export const STAGING_BASE_URL = "https://habitat-staging-e3ie.onrender.com";
export const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
/** The only database this script will read. */
export const STAGING_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
/** The database that must never be the target of a staging check or a staging write. */
export const PRODUCTION_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";
export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The one statement this script may send. Repository-authored, frozen, read-only. */
export const READ_ONLY_SQL = Object.freeze("SELECT COUNT(*) AS tick_runs FROM habitat_ax_tick_runs");

const READ_ONLY_SQL_GUARD = /^\s*SELECT\s/i;
const FORBIDDEN_SQL = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|PRAGMA|VACUUM)\b/i;

/**
 * Authoritative consumer -> credential map.
 *
 * Each entry was derived from the source tree, not from a list in a document:
 *   grep -rln '<NAME>' --include=*.mjs --include=*.yml .
 * `consumers` names the modules that read the value; `required` says whether a staging deployment
 * must have it. A credential with no consumer is not required, and the report says so instead of
 * asking for a new secret.
 */
export const CREDENTIAL_INVENTORY = Object.freeze([
  Object.freeze({
    name: "HABITAT_STAGING_TASKS_TOKEN",
    kind: "secret",
    required: "required",
    usedFor: "Read the task queue through the Ax gateway (scope tasks:write). The task-worker workflows use it to claim work; this script only reads.",
    consumers: Object.freeze([
      "scripts/ax-gateway-client.mjs",
      ".github/workflows/habitat-task-worker.yml",
      ".github/workflows/habitat-agent-worker.yml",
      "scripts/mission-024-d1-acceptance.mjs"
    ])
  }),
  Object.freeze({
    name: "HABITAT_AX_COMMAND_TOKEN",
    kind: "secret",
    required: "required",
    usedFor: "Authenticate the Ax command surface (command-routes.mjs requireAx). Used by the staging tick workflow for status, mission submission and scheduler reads.",
    consumers: Object.freeze([
      "command-auth.mjs",
      "command-routes.mjs",
      ".github/workflows/staging-scheduler-tick.yml",
      ".github/workflows/staging-first-mission.yml",
      "scripts/live-mission.mjs"
    ])
  }),
  Object.freeze({
    name: "AX_SCHEDULER_TOKEN",
    kind: "secret",
    required: "conditional",
    usedFor: "Authenticate POST /ax/command/scheduler/tick and the read-only GET /ax/command/scheduler/status (command-routes.mjs requireScheduler). This script verifies it with the GET, which performs no work.",
    consumers: Object.freeze([
      "command-routes.mjs",
      "ax-route-policy.mjs",
      ".github/workflows/staging-scheduler-tick.yml",
      ".github/workflows/staging-scheduler-recurring.yml",
      "scripts/staging-tick-evidence.mjs"
    ])
  }),
  Object.freeze({
    name: "HABITAT_D1_API_TOKEN",
    kind: "secret",
    required: "required",
    usedFor: "Read the staging D1 database through the Cloudflare HTTP API. This script sends one SELECT.",
    consumers: Object.freeze([
      "d1-artifact-store.mjs",
      "system-status.mjs",
      ".github/workflows/staging-scheduler-tick.yml",
      "scripts/staging-readonly-audit.mjs"
    ])
  }),
  Object.freeze({
    name: "CLOUDFLARE_ACCOUNT_ID",
    kind: "variable",
    required: "required",
    usedFor: "Address the Cloudflare account that holds the staging D1 database. A public identifier, not a credential.",
    consumers: Object.freeze([
      "d1-artifact-store.mjs",
      "system-status.mjs",
      ".github/workflows/staging-scheduler-tick.yml",
      "scripts/staging-readonly-audit.mjs"
    ])
  }),
  Object.freeze({
    name: "HABITAT_STAGING_D1_DATABASE_ID",
    kind: "variable",
    required: "required",
    usedFor: "Name the staging database. This script reads this database and refuses any other.",
    consumers: Object.freeze([
      ".github/workflows/staging-d1-0029-supervisor.yml",
      ".github/workflows/staging-gateway-read-verify.yml",
      "scripts/staging-readonly-audit.mjs",
      "scripts/staging-tick-evidence.mjs"
    ])
  }),
  Object.freeze({
    name: "HABITAT_D1_DATABASE_ID",
    kind: "variable",
    required: "conditional",
    usedFor: "The database the running service uses. In a staging deployment it must be the staging id. A GitHub repository variable currently holds the production id, which is why this script refuses rather than trusts it.",
    consumers: Object.freeze([
      "device-command-bridge.mjs",
      "mission-runtime.mjs",
      "system-status.mjs",
      "d1-artifact-store.mjs"
    ])
  }),
  Object.freeze({
    name: "HABITAT_EXPECTED_STAGING_COMMIT",
    kind: "variable",
    required: "required",
    usedFor: "Pin the deployed commit so evidence is attached to one build. The staging tick evidence collector compares the live commit with it.",
    consumers: Object.freeze([
      "scripts/staging-tick-evidence.mjs",
      "scripts/staging-first-mission.mjs",
      ".github/workflows/staging-scheduler-tick.yml"
    ])
  }),
  Object.freeze({
    name: "HABITAT_BASE_URL",
    kind: "variable",
    required: "required",
    usedFor: "Name the staging service. This script requires the exact staging host and refuses any other value.",
    consumers: Object.freeze([
      "scripts/staging-authenticated-probe.mjs",
      "scripts/habitat-worker.mjs",
      "scripts/verify-deployment.mjs",
      ".github/workflows/staging-scheduler-tick.yml"
    ])
  }),
  Object.freeze({
    name: "HABITAT_AUTONOMOUS_SCHEDULER_TOKEN",
    kind: "secret",
    required: "not_required",
    usedFor: "A legacy scheduler credential read by command-auth.mjs. The current tick path uses AX_SCHEDULER_TOKEN or the command token; this entry records that the older name exists so a reader is not surprised by it.",
    consumers: Object.freeze([
      "command-auth.mjs",
      ".github/workflows/habitat-autonomous-scheduler.yml"
    ])
  })
]);

const INVENTORY_NAMES = CREDENTIAL_INVENTORY.map(entry => entry.name);

function value(env, name) {
  return String((env && env[name]) || "").trim();
}

/** Presence only. Never returns the value, a prefix or a hash of it. */
export function presence(env, name) {
  const text = value(env, name);
  return { present: text.length > 0, length: text.length };
}

function check(id, required, result, extra = {}) {
  return { id, required, result, ...extra };
}

function failure(id, required, code, extra = {}) {
  return check(id, required, "FAIL", { code, ...extra });
}

function skipped(id, required, code) {
  return check(id, required, "SKIP", { code });
}

async function request(fetchImpl, url, { method = "GET", headers = {}, body = undefined } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: { accept: "application/json", ...headers },
    body,
    signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(30_000) : undefined
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: Number(response.status), payload };
}

function errorCode(error) {
  return String(error?.code || error?.name || "request_failed").slice(0, 60);
}

/**
 * The report never contains an environment value. Host and commit are public facts and are allowed;
 * database ids are public identifiers and are only compared, never echoed from the environment.
 */
export function buildInventoryReport(env = process.env) {
  return CREDENTIAL_INVENTORY.map(entry => {
    const state = presence(env, entry.name);
    return {
      name: entry.name,
      kind: entry.kind,
      required: entry.required,
      present: state.present,
      length: state.length,
      usedFor: entry.usedFor,
      consumers: [...entry.consumers]
    };
  });
}

/**
 * Run the redacted verification.
 *
 * @param {object} options
 * @param {object} [options.env]
 * @param {Function} [options.fetchImpl]
 * @param {boolean} [options.dryRun]  no network call at all
 * @returns {Promise<object>} report; `ok` is true only when no required check failed
 */
export async function runVerification({ env = process.env, fetchImpl = globalThis.fetch, dryRun = false } = {}) {
  const checks = [];
  const findings = [];
  const rawBase = value(env, "HABITAT_BASE_URL");
  const base = rawBase.replace(/\/+$/, "");
  let baseHost = "";
  try {
    baseHost = rawBase ? new URL(rawBase).hostname.toLowerCase() : "";
  } catch {
    baseHost = "";
  }

  // ---- configuration and identity checks (no network) ---------------------------------------
  checks.push(
    rawBase && rawBase.replace(/\/+$/, "") === STAGING_BASE_URL
      ? check("staging_host_exact", true, "PASS")
      : failure("staging_host_exact", true, rawBase ? "host_not_exact_staging" : "base_url_missing")
  );

  const stagingDb = value(env, "HABITAT_STAGING_D1_DATABASE_ID");
  const runtimeDb = value(env, "HABITAT_D1_DATABASE_ID");
  checks.push(
    UUID.test(stagingDb) && stagingDb.toLowerCase() === STAGING_DATABASE_ID
      ? check("staging_database_identity", true, "PASS")
      : failure("staging_database_identity", true, stagingDb ? "staging_database_id_mismatch" : "staging_database_id_missing")
  );
  checks.push(
    stagingDb.toLowerCase() !== PRODUCTION_DATABASE_ID
      ? check("staging_database_is_not_production", true, "PASS")
      : failure("staging_database_is_not_production", true, "production_database_target")
  );
  // The runtime variable is conditional: absence is honest (the service decides), but pointing it at
  // production is a refusal and is always a failure.
  if (!runtimeDb) {
    checks.push(skipped("runtime_database_not_production", false, "runtime_database_id_not_set"));
  } else if (runtimeDb.toLowerCase() === PRODUCTION_DATABASE_ID) {
    checks.push(failure("runtime_database_not_production", true, "production_database_target"));
    findings.push({
      code: "production_database_variable",
      detail: "HABITAT_D1_DATABASE_ID resolves to the production database id. A staging job must not use it. This is a repository variable, so fixing it is an environment change and needs owner approval."
    });
  } else if (runtimeDb.toLowerCase() !== STAGING_DATABASE_ID) {
    checks.push(failure("runtime_database_not_production", true, "runtime_database_unknown_target"));
  } else {
    checks.push(check("runtime_database_not_production", true, "PASS"));
  }

  const accountId = value(env, "CLOUDFLARE_ACCOUNT_ID");
  checks.push(
    ACCOUNT_ID.test(accountId)
      ? check("cloudflare_account_present", true, "PASS")
      : failure("cloudflare_account_present", true, accountId ? "account_id_malformed" : "account_id_missing")
  );

  const expectedCommit = value(env, "HABITAT_EXPECTED_STAGING_COMMIT");
  if (!/^[0-9a-f]{40}$/i.test(expectedCommit)) {
    checks.push(failure("expected_staging_commit_present", true, expectedCommit ? "expected_commit_malformed" : "expected_commit_missing"));
  } else {
    checks.push(check("expected_staging_commit_present", true, "PASS"));
  }

  // Presence of every credential in the inventory, without requiring the not_required ones.
  for (const entry of CREDENTIAL_INVENTORY) {
    const state = presence(env, entry.name);
    if (entry.required === "required" && !state.present) {
      checks.push(failure("config_" + entry.name, true, "credential_missing"));
    } else if (!state.present) {
      checks.push(skipped("config_" + entry.name, entry.required === "conditional", "credential_absent"));
    } else {
      checks.push(check("config_" + entry.name, true, "PASS"));
    }
  }

  const report = {
    ok: false,
    dryRun: Boolean(dryRun),
    target: {
      host: baseHost || null,
      expectedHost: STAGING_HOST,
      stagingDatabaseIdMatches: stagingDb.toLowerCase() === STAGING_DATABASE_ID,
      productionDatabaseIdReferenced: runtimeDb.toLowerCase() === PRODUCTION_DATABASE_ID || stagingDb.toLowerCase() === PRODUCTION_DATABASE_ID
    },
    inventory: buildInventoryReport(env),
    checks,
    findings,
    http: {},
    commit: null,
    generatedAt: new Date().toISOString()
  };

  if (dryRun) {
    const present = report.inventory.filter(entry => entry.present).map(entry => entry.name);
    const missing = report.inventory.filter(entry => !entry.present && entry.required === "required").map(entry => entry.name);
    report.dryRunSummary = { present, missing, requested: INVENTORY_NAMES.length };
    // A dry run made no claim about any credential, so it cannot fail: it reports configuration
    // completeness in `configurationComplete` and leaves the verdict to a real run.
    report.configurationComplete = missing.length === 0;
    report.ok = true;
    return report;
  }

  if (typeof fetchImpl !== "function") {
    checks.push(failure("fetch_available", true, "fetch_unavailable"));
    report.ok = false;
    return report;
  }

  const tasksToken = value(env, "HABITAT_STAGING_TASKS_TOKEN");
  const commandToken = value(env, "HABITAT_AX_COMMAND_TOKEN");
  const schedulerToken = value(env, "AX_SCHEDULER_TOKEN");
  const d1Token = value(env, "HABITAT_D1_API_TOKEN");
  const hostOk = baseHost === STAGING_HOST && base === STAGING_BASE_URL;

  // ---- staging identity and deployed commit -------------------------------------------------
  if (!hostOk) {
    checks.push(failure("staging_identity", true, "not_staging_host"));
    checks.push(failure("staging_commit_matches_expected", true, "not_staging_host"));
  } else {
    try {
      const status = await request(fetchImpl, base + "/system/status");
      const environment = status.payload?.components?.environment || {};
      const commit = typeof status.payload?.commit === "string" ? status.payload.commit : null;
      report.commit = commit;
      report.http.systemStatus = status.status;
      const identityOk = status.status === 200 && environment.name === "staging" && environment.marked === true && environment.databaseGuardActive === true;
      checks.push(identityOk ? check("staging_identity", true, "PASS") : failure("staging_identity", true, "staging_identity_unconfirmed", { httpStatus: status.status }));
      if (!expectedCommit) {
        checks.push(failure("staging_commit_matches_expected", true, "expected_commit_missing"));
      } else if (!commit) {
        checks.push(failure("staging_commit_matches_expected", true, "commit_unreadable"));
      } else if (commit.toLowerCase() === expectedCommit.toLowerCase()) {
        checks.push(check("staging_commit_matches_expected", true, "PASS"));
      } else {
        checks.push(failure("staging_commit_matches_expected", true, "commit_mismatch"));
      }
    } catch (error) {
      checks.push(failure("staging_identity", true, "staging_unreachable", { error: errorCode(error) }));
      checks.push(failure("staging_commit_matches_expected", true, "staging_unreachable"));
    }
  }

  // ---- anonymous and invalid credentials must be rejected ------------------------------------
  if (!hostOk) {
    checks.push(failure("anonymous_request_rejected", true, "not_staging_host"));
    checks.push(failure("invalid_token_rejected", true, "not_staging_host"));
  } else {
    try {
      const anonymous = await request(fetchImpl, base + "/ax/v1/tasks");
      report.http.anonymousTasks = anonymous.status;
      checks.push(anonymous.status === 401 ? check("anonymous_request_rejected", true, "PASS") : failure("anonymous_request_rejected", true, "anonymous_not_rejected", { httpStatus: anonymous.status }));
    } catch (error) {
      checks.push(failure("anonymous_request_rejected", true, "request_failed", { error: errorCode(error) }));
    }
    try {
      const invalid = await request(fetchImpl, base + "/ax/v1/tasks", { headers: { authorization: "Bearer axg_invalid_00000000000000000000000000000000" } });
      report.http.invalidTokenTasks = invalid.status;
      checks.push(invalid.status === 401 ? check("invalid_token_rejected", true, "PASS") : failure("invalid_token_rejected", true, "invalid_token_not_rejected", { httpStatus: invalid.status }));
    } catch (error) {
      checks.push(failure("invalid_token_rejected", true, "request_failed", { error: errorCode(error) }));
    }
  }

  // ---- the task credential, read-only -------------------------------------------------------
  if (!tasksToken) {
    checks.push(failure("tasks_token_read", true, "credential_missing"));
  } else if (!hostOk) {
    checks.push(failure("tasks_token_read", true, "not_staging_host"));
  } else {
    try {
      const read = await request(fetchImpl, base + "/ax/v1/tasks", { headers: { authorization: "Bearer " + tasksToken } });
      const ok = read.status === 200 && read.payload?.ok === true;
      report.http.tasksRead = read.status;
      checks.push(ok ? check("tasks_token_read", true, "PASS") : failure("tasks_token_read", true, "tasks_read_refused", { httpStatus: read.status }));
    } catch (error) {
      checks.push(failure("tasks_token_read", true, "request_failed", { error: errorCode(error) }));
    }
  }

  // ---- the Ax command credential, read-only -------------------------------------------------
  if (!commandToken) {
    checks.push(failure("command_token_read", true, "credential_missing"));
  } else if (!hostOk) {
    checks.push(failure("command_token_read", true, "not_staging_host"));
  } else {
    try {
      const read = await request(fetchImpl, base + "/ax/command/tasks", { headers: { authorization: "Bearer " + commandToken } });
      // A 200 with an unreadable or non-object body is not proof that the credential works.
      const ok = read.status === 200 && Boolean(read.payload) && typeof read.payload === "object" && read.payload.ok !== false;
      report.http.commandRead = read.status;
      checks.push(ok ? check("command_token_read", true, "PASS") : failure("command_token_read", true, "command_read_refused", { httpStatus: read.status }));
    } catch (error) {
      checks.push(failure("command_token_read", true, "request_failed", { error: errorCode(error) }));
    }
  }

  // ---- the scheduler status read ------------------------------------------------------------
  if (!commandToken) {
    checks.push(failure("scheduler_status_read", true, "command_token_missing"));
  } else if (!hostOk) {
    checks.push(failure("scheduler_status_read", true, "not_staging_host"));
  } else {
    try {
      const read = await request(fetchImpl, base + "/ax/command/scheduler/status", { headers: { authorization: "Bearer " + commandToken } });
      const ok = read.status === 200 && read.payload && typeof read.payload === "object";
      report.http.schedulerStatus = read.status;
      checks.push(ok ? check("scheduler_status_read", true, "PASS") : failure("scheduler_status_read", true, "scheduler_status_refused", { httpStatus: read.status }));
    } catch (error) {
      checks.push(failure("scheduler_status_read", true, "request_failed", { error: errorCode(error) }));
    }
  }

  // ---- the scheduler credential, read-only --------------------------------------------------
  // GET /ax/command/scheduler/status accepts the scheduler token in `x-scheduler-token`, so the
  // credential is proved by a read that performs no work. A deployment older than that route
  // answers 401; that is reported as a refusal, never as a pass.
  if (!schedulerToken) {
    // Requirement: the scheduler credential must be verified read-only. Its absence is a missing
    // credential, not a pass and not a skip that the verdict can ignore.
    checks.push(failure("scheduler_token_read", true, "credential_missing"));
    findings.push({
      code: "scheduler_token_missing",
      detail: "AX_SCHEDULER_TOKEN is not set for this run, so the scheduler credential could not be verified read-only. The command-token read is a different credential and does not replace it."
    });
  } else if (!hostOk) {
    checks.push(failure("scheduler_token_read", true, "not_staging_host"));
  } else {
    try {
      const read = await request(fetchImpl, base + "/ax/command/scheduler/status", { headers: { "x-scheduler-token": schedulerToken } });
      report.http.schedulerTokenStatus = read.status;
      if (read.status === 200) {
        checks.push(check("scheduler_token_read", true, "PASS"));
      } else {
        checks.push(failure("scheduler_token_read", true, "scheduler_token_refused", { httpStatus: read.status }));
        findings.push({
          code: "scheduler_token_readonly_gap",
          detail: "The scheduler token was refused by the read-only status route. The route accepts it in the current source, so the deployed build is older, or the token in the app environment differs from the workflow secret. Verify by a new deployment of this commit, not by running a tick."
        });
      }
    } catch (error) {
      checks.push(failure("scheduler_token_read", true, "request_failed", { error: errorCode(error) }));
    }
  }

  // ---- one read-only SELECT against staging D1 ----------------------------------------------
  const d1TargetOk = UUID.test(stagingDb) && stagingDb.toLowerCase() === STAGING_DATABASE_ID && accountId && ACCOUNT_ID.test(accountId);
  if (!d1Token) {
    checks.push(failure("d1_select_read", true, "credential_missing"));
  } else if (!d1TargetOk) {
    checks.push(failure("d1_select_read", true, "d1_target_unconfirmed"));
  } else if (!READ_ONLY_SQL_GUARD.test(READ_ONLY_SQL) || FORBIDDEN_SQL.test(READ_ONLY_SQL)) {
    // Defensive: the constant above is the only statement, so this can only fire after an edit.
    checks.push(failure("d1_select_read", true, "statement_not_read_only"));
  } else {
    try {
      const read = await request(fetchImpl, CLOUDFLARE_API + "/accounts/" + accountId + "/d1/database/" + stagingDb + "/query", {
        method: "POST",
        headers: { authorization: "Bearer " + d1Token, "content-type": "application/json" },
        body: JSON.stringify({ sql: READ_ONLY_SQL, params: [] })
      });
      const ok = read.status === 200 && read.payload?.success === true;
      report.http.d1Query = read.status;
      report.d1 = { success: ok, rowCount: Array.isArray(read.payload?.result) ? read.payload.result.length : null };
      checks.push(ok ? check("d1_select_read", true, "PASS") : failure("d1_select_read", true, "d1_query_failed", { httpStatus: read.status }));
    } catch (error) {
      checks.push(failure("d1_select_read", true, "request_failed", { error: errorCode(error) }));
    }
  }

  report.ok = checks.every(entry => entry.result !== "FAIL");
  return report;
}

/** Markdown safe for a public Actions summary: names, results and public identifiers only. */
export function renderMarkdown(report) {
  const lines = [];
  lines.push("# Staging credential inventory");
  lines.push("");
  lines.push("- Generated: " + report.generatedAt);
  lines.push("- Dry run: " + (report.dryRun ? "yes (no network)" : "no"));
  lines.push("- Target host: " + (report.target.host || "unset"));
  lines.push("- Deployed commit: " + (report.commit || "unreadable"));
  lines.push(
    report.dryRun
      ? "- Verdict: **no verdict (dry run)**; configuration complete: " + (report.configurationComplete ? "yes" : "no")
      : "- Verdict: **" + (report.ok ? "PASS" : "FAIL") + "**"
  );
  lines.push("");
  lines.push("## Credential map");
  lines.push("");
  lines.push("| variable | kind | required | present | consumer |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const entry of report.inventory) {
    lines.push("| `" + entry.name + "` | " + entry.kind + " | " + entry.required + " | " + (entry.present ? "yes" : "no") + " | " + entry.consumers[0] + " |");
  }
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  lines.push("| check | required | result | detail |");
  lines.push("| --- | --- | --- | --- |");
  for (const entry of report.checks) {
    const detail = [entry.code, entry.httpStatus === undefined ? null : "http " + entry.httpStatus, entry.error].filter(Boolean).join("; ");
    lines.push("| `" + entry.id + "` | " + (entry.required ? "yes" : "no") + " | " + entry.result + " | " + detail + " |");
  }
  if (report.findings.length) {
    lines.push("");
    lines.push("## Findings");
    lines.push("");
    for (const finding of report.findings) lines.push("- **" + finding.code + "**: " + finding.detail);
  }
  if (report.dryRun && report.dryRunSummary) {
    lines.push("");
    lines.push("## Dry run");
    lines.push("");
    lines.push("- Present: " + (report.dryRunSummary.present.join(", ") || "none"));
    lines.push("- Required but missing: " + (report.dryRunSummary.missing.join(", ") || "none"));
  }
  lines.push("");
  return lines.join("\n");
}

export function parseArgs(argv = []) {
  const options = { out: null, dryRun: false, quiet: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--quiet") options.quiet = true;
    else if (arg === "--out") options.out = argv[++index] || null;
    else if (arg.startsWith("--out=")) options.out = arg.slice(6);
    else throw new Error("unknown argument");
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = await runVerification({ dryRun: options.dryRun });
  for (const entry of report.checks) {
    const detail = [entry.code, entry.httpStatus === undefined ? null : "http=" + entry.httpStatus, entry.error].filter(Boolean).join(" ");
    console.log("check=" + entry.id + " result=" + entry.result + (detail ? " " + detail : ""));
  }
  if (options.out) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out + ".json", JSON.stringify(report, null, 2) + "\n", "utf8");
    writeFileSync(options.out + ".md", renderMarkdown(report), "utf8");
    console.log("report=" + options.out + ".json");
  }
  if (!options.quiet) {
    const verdict = report.dryRun ? "NO_VERDICT_DRY_RUN" : report.ok ? "PASS" : "FAIL";
    console.log("verdict=" + verdict + " checks=" + report.checks.length + " dry_run=" + report.dryRun);
  }
  return report.ok ? 0 : 1;
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href === import.meta.url : false;
if (invoked) {
  main()
    .then(code => process.exit(code))
    .catch(error => {
      console.error("credential inventory failed: " + String(error?.name || "error"));
      process.exit(1);
    });
}
