#!/usr/bin/env node
/**
 * Guarded application of migrations 0010 through the latest to the non-production D1 database.
 *
 * Order of operations is deliberate:
 *  1. validate the target and refuse production before any network request;
 *  2. read-only preflight every existing schema prerequisite before requesting a restore point;
 *  3. verify a timestamp-based D1 Time Travel restore point before any migration write;
 *  4. apply only the explicitly scoped migrations and report the ISO timestamp for restore.
 *
 * The token is read from the environment and never printed. Output is JSON; progress goes to stderr.
 */

import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { migrationFiles, runD1StagingVerification } from "./d1-staging-verify.mjs";
import {
  STAGING_EXPECTED_TABLES,
  STAGING_EXPECTED_INDEXES,
  STAGING_REQUIRED_PREMIGRATION_TABLES,
  STAGING_REQUIRED_PREMIGRATION_INDEXES,
  STAGING_MIGRATION_CREATES,
  STAGING_MIGRATION_REQUIRES,
  STAGING_EXACT_SCOPES
} from "./schema-contract.mjs";
import { validatePinnedStagingIdentity } from "../staging-identity.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
export const FROM_MIGRATION = "0010";
// Schema expectations are centralized in scripts/schema-contract.mjs so verification
// harnesses cannot silently disagree. These aliases keep existing imports stable.
export const EXPECTED_TABLES = STAGING_EXPECTED_TABLES;
export const EXPECTED_INDEXES = STAGING_EXPECTED_INDEXES;
export const REQUIRED_PREMIGRATION_TABLES = STAGING_REQUIRED_PREMIGRATION_TABLES;
export const REQUIRED_PREMIGRATION_INDEXES = STAGING_REQUIRED_PREMIGRATION_INDEXES;
export const MIGRATION_CREATES = STAGING_MIGRATION_CREATES;
export const MIGRATION_REQUIRES = STAGING_MIGRATION_REQUIRES;
export const EXACT_SCOPES = STAGING_EXACT_SCOPES;

// 0022's own prerequisites (the 0021 cockpit objects) are part of the global pre-migration list,
// so the chain only has to add what the migrations between the scope start and 0024 create.
const CHAIN = Object.freeze([
  "0022_ax_opportunities.sql", "0023_ax_work_orders.sql", "0024_chatgpt_submissions.sql",
  "0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql"
]);

/** Every object that must already exist for the selected migrations, transitively. */
export function transitivePrerequisites(scoped) {
  const tables = new Set();
  const indexes = new Set();
  for (const name of scoped) {
    const direct = MIGRATION_REQUIRES[name];
    if (direct) {
      for (const table of direct.tables) tables.add(table);
      for (const key of direct.indexes) indexes.add(key);
    }
    const position = CHAIN.indexOf(name);
    if (position <= 0) continue;
    for (let index = 0; index < position; index += 1) {
      const created = MIGRATION_CREATES[CHAIN[index]];
      if (!created) continue;
      for (const table of created.tables) tables.add(table);
      for (const key of created.indexes) indexes.add(key);
    }
  }
  return { tables: [...tables].sort(), indexes: [...indexes].sort() };
}

/** Read-only prerequisite check for the scoped migration chain; never issues a write. */
export function missingChainPrerequisites(scoped, existingTables, existingIndexes) {
  const required = transitivePrerequisites(scoped);
  return {
    tables: required.tables.filter((name) => !existingTables.has(name)),
    indexes: required.indexes.filter((name) => !existingIndexes.has(name))
  };
}

function trimmed(value) {
  return String(value ?? "").trim();
}

/** A stable, non-reversible target marker for evidence; the raw database id is never written. */
function targetEvidence(databaseId) {
  return {
    environment: "staging",
    databaseFingerprint: crypto.createHash("sha256").update(String(databaseId).toLowerCase()).digest("hex").slice(0, 16)
  };
}

/** Remove the raw database id from a lower-level report before it can reach the evidence file. */
function withoutDatabaseId(report) {
  const { databaseId, ...safe } = report || {};
  return safe;
}

function validate(env) {
  const accountId = trimmed(env.CLOUDFLARE_ACCOUNT_ID);
  const token = trimmed(env.HABITAT_D1_API_TOKEN) || trimmed(env.CLOUDFLARE_API_TOKEN);
  const databaseId = trimmed(env.STAGING_D1_DATABASE_ID);
  const productionId = trimmed(env.PRODUCTION_D1_DATABASE_ID);
  if (!accountId || !token || !databaseId) return { ok: false, code: "missing_configuration", error: "CLOUDFLARE_ACCOUNT_ID, a D1 API token and STAGING_D1_DATABASE_ID are required." };
  if (!ACCOUNT_ID.test(accountId)) return { ok: false, code: "malformed_account_id", error: "CLOUDFLARE_ACCOUNT_ID must be the 32-character account id." };
  if (!UUID.test(databaseId)) return { ok: false, code: "malformed_database_id", error: "The target database id must be a D1 UUID." };
  const pinned = validatePinnedStagingIdentity({
    accountId,
    stagingId: databaseId,
    productionId,
    token,
    requireToken: false
  });
  if (!pinned.ok) {
    if (pinned.code === "production_id_missing" || pinned.code === "production_id_malformed") {
      return { ok: false, code: "production_id_unavailable", error: "PRODUCTION_D1_DATABASE_ID must be the pinned production guard UUID; refusing without a verifiable isolation guard." };
    }
    if (pinned.code === "staging_is_production") {
      return { ok: false, code: "staging_is_production", error: "The target equals production. Nothing was sent." };
    }
    if (pinned.code === "account_id_not_pinned") {
      return { ok: false, code: "account_id_not_pinned", error: "CLOUDFLARE_ACCOUNT_ID does not match the pinned staging account; nothing was sent." };
    }
    if (pinned.code === "production_id_not_pinned") {
      return { ok: false, code: "production_id_not_pinned", error: "PRODUCTION_D1_DATABASE_ID does not match the pinned production guard; nothing was sent." };
    }
    if (pinned.code === "staging_id_not_pinned") {
      return { ok: false, code: "staging_id_not_pinned", error: "STAGING_D1_DATABASE_ID does not match the independently pinned staging database id; nothing was sent." };
    }
    return { ok: false, code: pinned.code, error: "Configured staging identity was refused before any request." };
  }
  return { ok: true, accountId, token, databaseId, productionId };
}

/** Resolve the nearest D1 Time Travel bookmark at/before the supplied ISO timestamp. */
async function verifyTimestampRestorePoint({ accountId, databaseId, token, fetchImpl, timestamp }) {
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/d1/database/" + databaseId + "/time_travel/bookmark?timestamp=" + encodeURIComponent(timestamp);
  let response;
  try {
    response = await fetchImpl(endpoint, { method: "GET", headers: { authorization: "Bearer " + token } });
  } catch (error) {
    return { ok: false, code: "backup_unavailable", error: String(error?.message || error).slice(0, 200) };
  }
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok || body?.success === false) {
    const detail = body?.errors?.map((item) => item?.message).filter(Boolean).join("; ") || "HTTP " + response.status;
    return { ok: false, code: "backup_unavailable", error: "Time Travel bookmark failed: " + String(detail).slice(0, 200) };
  }
  const bookmark = String(body?.result?.bookmark || "").trim();
  if (!bookmark) return { ok: false, code: "backup_unavailable", error: "Time Travel bookmark response had no bookmark." };
  return { ok: true };
}

export async function runStagingMigration({ env = process.env, fetchImpl = fetch, rootDir = process.cwd(), log = () => {} } = {}) {
  const target = validate(env);
  if (!target.ok) return { ...target, mode: "migrate" };

  // An explicit scope keeps a targeted apply from ever reaching a migration the operator did not
  // authorise: the file list is resolved and checked before the restore-point lookup and any SQL is sent.
  const targetIdentity = targetEvidence(target.databaseId);
  const from = trimmed(env.STAGING_MIGRATE_FROM) || FROM_MIGRATION;
  if (!/^\d{4}$/.test(from)) {
    return { ok: false, code: "invalid_migration_scope", error: "STAGING_MIGRATE_FROM must be a four-digit migration prefix.", mode: "migrate", target: targetIdentity };
  }
  const expected = trimmed(env.STAGING_MIGRATE_EXPECT)
    ? trimmed(env.STAGING_MIGRATE_EXPECT).split(",").map((name) => name.trim()).filter(Boolean)
    : null;
  // 0034, 0035, 0036, 0037 and 0038 are exact-scope approvals: the operator must state every file the
  // approval covers. Refuse an unstated scope rather than applying every later file that happens to
  // exist. An exact scope is capped at the newest file its own gate was written for.
  const exact = EXACT_SCOPES[from] || null;
  if (exact && !expected) {
    const required = exact.join(",");
    return {
      ok: false,
      code: "scope_violation",
      error: "STAGING_MIGRATE_FROM=" + from + " requires STAGING_MIGRATE_EXPECT=" + required + "; nothing was written.",
      mode: "migrate",
      target: targetIdentity,
      scope: { from, expected: null, selected: [] }
    };
  }
  const exactCeiling = exact ? Number(exact[exact.length - 1].slice(0, 4)) : null;
  const scoped = migrationFiles(rootDir).filter((name) => {
    const version = Number(name.slice(0, 4));
    return version >= Number(from) && (exactCeiling === null || version <= exactCeiling);
  });
  const scope = { from, expected: expected || null, selected: scoped };
  if (expected && (scoped.length !== expected.length || scoped.some((name, index) => name !== expected[index]))) {
    return {
      ok: false,
      code: "scope_violation",
      error: "the scoped list is " + (scoped.join(",") || "empty") + ", not the authorised " + expected.join(",") + "; nothing was written.",
      mode: "migrate",
      target: targetIdentity,
      scope,
      result: { ok: false, code: "scope_violation", applied: [] }
    };
  }
  // Read-only schema preflight must pass before taking a restore point or issuing any DDL.
  // The D1 query API uses HTTP POST even for SELECT; this call is strictly read-only SQL.
  const preflight = await runD1StagingVerification({ env, mode: "verify", fetchImpl, rootDir });
  if (!preflight.after) {
    return {
      ok: false,
      code: "preflight_unavailable",
      error: preflight.error || "Could not inspect the staging schema.",
      mode: "migrate",
      target: targetIdentity,
      scope,
      writesAttempted: false,
      result: { ok: false, code: "preflight_unavailable", applied: [] }
    };
  }
  const existingTables = new Set(preflight.after.tables || []);
  const existingIndexes = new Set(preflight.after.indexes || []);
  // Objects this run is authorised to create also satisfy the chain: 0026 and 0027 are applied in
  // order, so 0027's dependency on 0026 is met by the same run rather than by a prior deployment.
  const scopedCreatedTables = new Set(scoped.flatMap((name) => (MIGRATION_CREATES[name]?.tables) || []));
  const scopedCreatedIndexes = new Set(scoped.flatMap((name) => (MIGRATION_CREATES[name]?.indexes) || []));
  const chainMissing = missingChainPrerequisites(scoped, existingTables, existingIndexes);
  chainMissing.tables = chainMissing.tables.filter((name) => !scopedCreatedTables.has(name));
  chainMissing.indexes = chainMissing.indexes.filter((name) => !scopedCreatedIndexes.has(name));
  const missingTablesBeforeWrite = [...new Set([
    ...REQUIRED_PREMIGRATION_TABLES.filter((name) => !existingTables.has(name) && !scopedCreatedTables.has(name)),
    ...(preflight.after.missingP1Tables || []).filter((name) => !scopedCreatedTables.has(name)),
    ...chainMissing.tables
  ])];
  const missingIndexesBeforeWrite = [...new Set([
    ...REQUIRED_PREMIGRATION_INDEXES.filter((name) => !existingIndexes.has(name) && !scopedCreatedIndexes.has(name)),
    ...chainMissing.indexes
  ])];
  if (missingTablesBeforeWrite.length || missingIndexesBeforeWrite.length) {
    return {
      ok: false,
      code: "preflight_schema_incomplete",
      mode: "migrate",
      target: targetIdentity,
      scope,
      missing: { tables: missingTablesBeforeWrite, indexes: missingIndexesBeforeWrite },
      writesAttempted: false,
      result: { ok: false, code: "preflight_schema_incomplete", applied: [] },
      note: "Read-only preflight failed. No bookmark request or migration DDL was sent."
    };
  }

  // Persist only the timestamp in the workflow evidence. Cloudflare documents deterministic
  // timestamp-to-bookmark conversion and accepts timestamp directly for restore.
  const recoveryTimestamp = new Date().toISOString();
  const restorePoint = await verifyTimestampRestorePoint({ ...target, fetchImpl, timestamp: recoveryTimestamp });
  if (!restorePoint.ok) {
    return {
      ...restorePoint,
      mode: "migrate",
      target: targetIdentity,
      scope,
      restorePoint: { verified: false, timestamp: null },
      writesAttempted: false,
      result: { ok: false, code: restorePoint.code || "backup_unavailable", applied: [] },
      note: "Refused to migrate without a resolvable Time Travel restore point; nothing was written."
    };
  }
  log("Time Travel restore point verified at " + recoveryTimestamp + " (timestamp only; bookmark withheld)");
  const recovery = {
    timestamp: recoveryTimestamp,
    restore: "POST /accounts/{account_id}/d1/database/{database_id}/time_travel/restore?timestamp=" + encodeURIComponent(recoveryTimestamp),
    retention: "Cloudflare D1 Time Travel retention applies; execute restore within the account's retention window."
  };

  const report = await runD1StagingVerification({ env, mode: "migrate", fromMigration: from, migrationList: scoped, fetchImpl, rootDir, log });
  if (!report.ok) {
    return {
      ...withoutDatabaseId(report),
      target: targetIdentity,
      scope,
      recovery,
      restorePoint: { verified: true, timestamp: recoveryTimestamp },
      result: { ok: false, code: report.code || "migration_failed", applied: report.applied || [] }
    };
  }

  const tables = new Set(report.after?.tables || []);
  const indexes = new Set(report.after?.indexes || []);
  // Readiness is required for everything the authorised scope could have produced. Objects that only
  // a later, unauthorised migration creates are not demanded, so a deliberately scoped run is never
  // failed for not having applied work the operator did not authorise.
  const ceiling = scoped.reduce((max, name) => Math.max(max, Number(name.slice(0, 4))), 0);
  const laterTables = new Set();
  const laterIndexes = new Set();
  for (const [name, created] of Object.entries(MIGRATION_CREATES)) {
    if (Number(name.slice(0, 4)) <= ceiling) continue;
    for (const table of created.tables) laterTables.add(table);
    for (const index of created.indexes) laterIndexes.add(index);
  }
  const requiredTables = new Set([...EXPECTED_TABLES.filter((name) => !laterTables.has(name)), ...scopedCreatedTables]);
  const requiredIndexes = new Set([...EXPECTED_INDEXES.filter((name) => !laterIndexes.has(name)), ...scopedCreatedIndexes]);
  const missingTables = [...requiredTables].filter((name) => !tables.has(name));
  const missingIndexes = [...requiredIndexes].filter((name) => !indexes.has(name));
  const ok = missingTables.length === 0 && missingIndexes.length === 0;
  return {
    ok,
    code: ok ? null : "readiness_schema_incomplete",
    mode: "migrate",
    target: targetIdentity,
    scope,
    productionIdDiffers: true,
    fromMigration: from,
    applied: report.applied,
    before: report.before,
    after: report.after,
    missingTables,
    missingIndexes,
    recovery,
    restorePoint: { verified: true, timestamp: recoveryTimestamp },
    result: { ok, code: ok ? null : "readiness_schema_incomplete", applied: report.applied },
    note: "No token, header, encryption key or credential value appears in this report. Production was never targeted."
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const report = await runStagingMigration({ rootDir: path.resolve(process.cwd()), log: (line) => console.error(line) });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
