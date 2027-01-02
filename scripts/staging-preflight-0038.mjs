#!/usr/bin/env node
/**
 * Read-only staging schema preflight for migration 0038.
 *
 * This script cannot write: every statement is a repository-authored SELECT constant, checked by
 * assertReadOnlySql() immediately before it is sent. The D1 HTTP API uses POST even for SELECT;
 * read-only is enforced on the SQL text, not the HTTP verb. The raw database id, account id and
 * token never appear in the report; only a one-way target fingerprint is emitted.
 *
 * Modes:
 *   --mode pre   verify the live staging baseline (93 Habitat tables / 115 named indexes), required
 *                0028/0034/0035/0036/0037 objects, the 0038 index absent, and the 0038
 *                confirmation table absent.
 *   --mode post  verify 0038 is present (confirmation table, 14 columns on 0038, one index) and the
 *                new baseline (94 Habitat tables / 116 named indexes), with the earlier required
 *                objects still present.
 */

import crypto from "node:crypto";
import { validatePinnedStagingIdentity } from "../staging-identity.mjs";
import { pathToFileURL } from "node:url";
import { createStrictD1RowQuery } from "../d1-strict-row-query.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const MODES = Object.freeze(["pre", "post"]);

export const ACK_CONFIRMATION_TABLE = "habitat_ax_scheduler_overrun_ack_confirmations";
export const ACK_CONFIRMATION_INDEXES = Object.freeze([
  "habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"
]);
export const ACK_CONFIRMATION_COLUMNS = Object.freeze([
  "nonce", "ack_key", "statement_hash", "state",
  "audit_event_id", "audit_dedupe_key", "audit_event", "audit_actor",
  "audit_subject", "audit_detail", "audit_outcome",
  "prepared_at", "audited_at", "confirmed_at"
]);
export const PRIOR_REQUIRED_TABLES = Object.freeze([
  "habitat_ax_tick_runs",                       // 0028
  "habitat_ax_acceptance_claims",               // 0034
  "habitat_ax_tick_run_capabilities",           // 0035
  "habitat_ax_scheduler_overrun_ack_nonces",    // 0036
  "habitat_ax_scheduler_overrun_ack_claims"     // 0037
]);
export const PRIOR_REQUIRED_INDEXES = Object.freeze([
  "habitat_ax_tick_runs_lane_started",                 // 0028
  "habitat_ax_tick_runs_lane_outcome_started",         // 0028
  "habitat_ax_acceptance_claims_mission",              // 0034
  "habitat_ax_tick_run_capabilities_updated",           // 0035
  "habitat_ax_scheduler_overrun_ack_ack_key",           // 0036
  "habitat_ax_scheduler_overrun_ack_previous_run",      // 0036
  "habitat_ax_scheduler_overrun_ack_expires",           // 0036
  "habitat_ax_scheduler_overrun_ack_claims_token",      // 0037
  "habitat_ax_scheduler_overrun_ack_claims_previous_run", // 0037
  "habitat_ax_scheduler_overrun_ack_claims_claimed_at"  // 0037
]);
// 0037 post baseline is 93 tables / 115 named indexes. 0038 adds one table and one named index.
export const BASELINE_PRE = Object.freeze({ tables: 93, indexes: 115 });
export const BASELINE_POST = Object.freeze({ tables: 94, indexes: 116 });

export const PREFLIGHT_SQL = Object.freeze({
  schema: "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index') AND name LIKE 'habitat%' ORDER BY type, name",
  columns: "SELECT name, type FROM pragma_table_info('habitat_ax_scheduler_overrun_ack_confirmations')"
});

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|replace|create|alter|drop|attach|detach|vacuum|reindex|analyze|begin|commit|rollback|savepoint|upsert|truncate|grant|revoke|load_extension|writable_schema)\b/i;

export function assertReadOnlySql(sql) {
  if (typeof sql !== "string") return { ok: false, code: "sql_not_a_string" };
  const text = sql.trim();
  if (!text) return { ok: false, code: "sql_empty" };
  if (text.length > 4000) return { ok: false, code: "sql_too_long" };
  if (text.includes(";")) return { ok: false, code: "multiple_statements" };
  if (text.includes("--") || text.includes("/*") || text.includes("*/")) return { ok: false, code: "sql_comment" };
  if (!/^SELECT\s/i.test(text)) return { ok: false, code: "statement_not_read_only" };
  if (FORBIDDEN_KEYWORDS.test(text)) return { ok: false, code: "forbidden_keyword" };
  return { ok: true, kind: "select" };
}

function fingerprint(databaseId) {
  return crypto.createHash("sha256").update(String(databaseId).toLowerCase()).digest("hex").slice(0, 16);
}

function normalizedObjects(rows) {
  if (!Array.isArray(rows)) return null;
  const objects = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    const type = String(row.type || "");
    const name = String(row.name || "");
    if (!name || (type !== "table" && type !== "index")) return null;
    objects.push({ type, name });
  }
  return objects;
}

/**
 * Pure verdict over already-read schema rows. No I/O, no network, no writes.
 */
export function evaluate0038Preflight({ mode = "pre", objects = [], columns = [] } = {}) {
  const normalizedMode = String(mode);
  if (!MODES.includes(normalizedMode)) {
    return { ok: false, code: "mode_not_allowed", mode: normalizedMode, checks: [], missingRequired: [], note: "mode must be pre or post." };
  }
  const normalized = normalizedObjects(objects);
  if (!normalized) {
    return { ok: false, code: "schema_malformed", mode: normalizedMode, checks: [], missingRequired: [], note: "The schema row list is malformed." };
  }
  const tableNames = normalized.filter(item => item.type === "table").map(item => item.name);
  const indexNames = normalized.filter(item => item.type === "index").map(item => item.name);
  const tableSet = new Set(tableNames);
  const indexSet = new Set(indexNames);
  const baseline = normalizedMode === "pre" ? BASELINE_PRE : BASELINE_POST;

  const missingRequiredTables = PRIOR_REQUIRED_TABLES.filter(name => !tableSet.has(name));
  const missingRequiredIndexes = PRIOR_REQUIRED_INDEXES.filter(name => !indexSet.has(name));
  const missingRequired = [...missingRequiredTables.map(name => "table:" + name), ...missingRequiredIndexes.map(name => "index:" + name)];
  const confirmationTablePresent = tableSet.has(ACK_CONFIRMATION_TABLE);
  const missingConfirmationIndexes = ACK_CONFIRMATION_INDEXES.filter(name => !indexSet.has(name));
  const confirmationIndexesPresent = missingConfirmationIndexes.length === 0;
  let normalizedColumns = null;
  if (Array.isArray(columns) && columns.length > 0) {
    if (columns.some(row => !row || typeof row !== "object" || typeof row.name !== "string" || !row.name)) {
      return { ok: false, code: "schema_malformed", mode: normalizedMode, checks: [], missingRequired, note: "The column row list is malformed." };
    }
    normalizedColumns = columns.map(row => row.name);
  }
  const missingConfirmationColumns = normalizedColumns ? ACK_CONFIRMATION_COLUMNS.filter(name => !normalizedColumns.includes(name)) : [...ACK_CONFIRMATION_COLUMNS];
  const extraConfirmationColumns = normalizedColumns ? normalizedColumns.filter(name => !ACK_CONFIRMATION_COLUMNS.includes(name)) : [];
  const confirmationColumnsOk = normalizedColumns !== null && missingConfirmationColumns.length === 0 && extraConfirmationColumns.length === 0;

  const checks = [];
  const check = (name, ok) => checks.push({ name, ok: Boolean(ok) });
  check("prior_required_objects_present", missingRequired.length === 0);
  check("baseline_counts_match", tableNames.length === baseline.tables && indexNames.length === baseline.indexes);
  check("confirmation_table_absent_before_migration", normalizedMode === "pre" ? !confirmationTablePresent : true);
  check("confirmation_indexes_absent_before_migration", normalizedMode === "pre" ? missingConfirmationIndexes.length === ACK_CONFIRMATION_INDEXES.length : true);
  check("confirmation_table_present_after_migration", normalizedMode === "post" ? confirmationTablePresent : true);
  check("confirmation_indexes_present_after_migration", normalizedMode === "post" ? confirmationIndexesPresent : true);
  check("confirmation_columns_exact_after_migration", normalizedMode === "post" ? confirmationColumnsOk : true);

  let code = null;
  if (missingRequired.length > 0) code = "required_schema_missing";
  else if (normalizedMode === "pre" && (confirmationTablePresent || missingConfirmationIndexes.length !== ACK_CONFIRMATION_INDEXES.length)) code = "confirmation_schema_already_present";
  else if (tableNames.length !== baseline.tables || indexNames.length !== baseline.indexes) code = "schema_count_mismatch";
  else if (normalizedMode === "post" && !confirmationTablePresent) code = "confirmation_schema_missing";
  else if (normalizedMode === "post" && !confirmationIndexesPresent) code = "confirmation_indexes_missing";
  else if (normalizedMode === "post" && !confirmationColumnsOk) code = "confirmation_columns_mismatch";

  const ok = code === null;
  return {
    ok,
    code,
    mode: normalizedMode,
    expected: baseline,
    counts: { tables: tableNames.length, indexes: indexNames.length, objects: normalized.length },
    checks,
    missingRequired,
    confirmation: {
      tablePresent: confirmationTablePresent,
      indexesPresent: confirmationIndexesPresent,
      missingIndexes: missingConfirmationIndexes,
      columnsPresent: confirmationColumnsOk,
      missingColumns: missingConfirmationColumns,
      extraColumns: extraConfirmationColumns
    }
  };
}

function configuration(env = {}) {
  const trimmed = value => String(value ?? "").trim();
  const accountId = trimmed(env.CLOUDFLARE_ACCOUNT_ID);
  const databaseId = trimmed(env.STAGING_D1_DATABASE_ID);
  const productionId = trimmed(env.PRODUCTION_D1_DATABASE_ID);
  const apiToken = trimmed(env.HABITAT_D1_API_TOKEN) || trimmed(env.CLOUDFLARE_API_TOKEN);
  if (!accountId || !apiToken || !databaseId) return { ok: false, code: "missing_configuration", error: "CLOUDFLARE_ACCOUNT_ID, HABITAT_D1_API_TOKEN and STAGING_D1_DATABASE_ID are required." };
  if (!ACCOUNT_ID.test(accountId)) return { ok: false, code: "malformed_account_id", error: "CLOUDFLARE_ACCOUNT_ID must be a 32-character account id." };
  if (!UUID.test(databaseId)) return { ok: false, code: "malformed_database_id", error: "STAGING_D1_DATABASE_ID must be a D1 UUID." };
  if (!UUID.test(productionId)) return { ok: false, code: "production_id_unavailable", error: "PRODUCTION_D1_DATABASE_ID must be a D1 UUID; refusing without an isolation guard." };
  if (databaseId.toLowerCase() === productionId.toLowerCase()) return { ok: false, code: "staging_is_production", error: "The target database equals production. Nothing was sent." };
  const pinned = validatePinnedStagingIdentity({ accountId, stagingId: databaseId, productionId, token: apiToken });
  if (!pinned.ok) return { ok: false, code: pinned.code, error: "Configured staging identity refused (" + pinned.code + "); nothing was sent." };
  return { ok: true, accountId, databaseId, productionId, apiToken };
}

export async function runStaging0038Preflight({ env = process.env, fetchImpl = fetch, mode = "pre" } = {}) {
  const normalizedMode = String(mode);
  if (!MODES.includes(normalizedMode)) {
    return { ok: false, code: "mode_not_allowed", mode: normalizedMode, error: "Use --mode pre or --mode post." };
  }
  const config = configuration(env);
  if (!config.ok) return { ...config, mode: normalizedMode };
  const target = { environment: "staging", databaseFingerprint: fingerprint(config.databaseId) };
  let query;
  try {
    query = createStrictD1RowQuery({
      accountId: config.accountId,
      databaseId: config.databaseId,
      apiToken: config.apiToken,
      fetchImpl
    });
  } catch {
    return { ok: false, code: "d1_configuration_invalid", mode: normalizedMode, target };
  }
  const read = async (sql) => {
    const guard = assertReadOnlySql(sql);
    if (!guard.ok) throw new Error("read_only_guard_refused:" + guard.code);
    return query(sql);
  };
  let objects;
  let columns = [];
  try {
    const rows = await read(PREFLIGHT_SQL.schema);
    objects = normalizedObjects(rows);
    if (!objects) return { ok: false, code: "schema_malformed", mode: normalizedMode, target, note: "The read-only schema query returned malformed rows." };
    if (normalizedMode === "post" && objects.some(item => item.type === "table" && item.name === ACK_CONFIRMATION_TABLE)) {
      columns = await read(PREFLIGHT_SQL.columns);
    }
  } catch {
    return {
      ok: false,
      code: "d1_query_unavailable",
      mode: normalizedMode,
      target,
      productionIdDiffers: true,
      note: "The read-only schema query failed or the read-only guard refused it. Nothing was written."
    };
  }
  const verdict = evaluate0038Preflight({ mode: normalizedMode, objects, columns });
  return {
    ...verdict,
    target,
    productionIdDiffers: true,
    readOnly: true,
    sqlStatements: Object.keys(PREFLIGHT_SQL).filter(key => key !== "columns" || columns.length > 0),
    note: "Read-only SELECT evidence only. No token, raw database id or account id appears in this report. Production was never targeted."
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const args = process.argv.slice(2);
  let mode = "pre";
  let bad = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--mode" && args[index + 1]) {
      mode = String(args[index + 1]);
      index += 1;
    } else {
      bad = true;
    }
  }
  if (bad) {
    console.error("usage: node scripts/staging-preflight-0038.mjs --mode pre|post");
    process.exitCode = 2;
  } else {
    const report = await runStaging0038Preflight({ mode });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  }
}
