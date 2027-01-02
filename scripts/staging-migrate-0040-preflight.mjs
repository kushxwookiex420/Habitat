#!/usr/bin/env node
/**
 * Mission 068: read-only preflight for the fixed-scope staging migration 0040 workflow.
 *
 * Order is deliberate: every local guard (owner, confirmation, exact commit, exact 0040 scope,
 * pinned identity, expected owner device and credentials presence) runs before any network
 * request. Then the live staging /health and /system/status endpoints must prove the exact
 * approved commit, staging environment, active production-database guard, durable D1 storage,
 * disabled autonomy flags and configured owner device before any migration-capable path starts.
 * Finally a read-only SELECT proves the single active paired device matches the pinned owner
 * device identity. Nothing here writes to the database or prints a token or full device id.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_CLOUDFLARE_ACCOUNT_ID,
  STAGING_D1_DATABASE_ID,
  normalizeCloudflareId,
  validatePinnedStagingIdentity
} from "../staging-identity.mjs";
import { STAGING_EXACT_SCOPES } from "./schema-contract.mjs";

export const CONFIRMATION_PHRASE = "apply-staging-migration-0040";
export const EXPECTED_MIGRATION = "0040_ax_owner_device_rotation.sql";
export const EXPECTED_SCOPE_FROM = "0040";
export const EXPECTED_MIGRATION_SHA256 = "6dc3e40c2e56bf5df60e4805baa5e3b5dac8c875364a2393eb1aa2e9e1a3a92d";
export const STAGING_BASE_URL = "https://habitat-staging-e3ie.onrender.com";
export const EXPECTED_OWNER_DEVICE_ID = "android-b01dcf50-4053-41af-ac89-ebfc1260cb70";
export const EXPECTED_OWNER_DEVICE_MASKED = "android-b01dcf…cb70";
export const EXPECTED_OWNER_DEVICE_COUNT = 1;

const HEX40 = /^[0-9a-f]{40}$/;
const D1_QUERY_PATH = `/accounts/${STAGING_CLOUDFLARE_ACCOUNT_ID}/d1/database/${STAGING_D1_DATABASE_ID}/query`;
const D1_READONLY_DEVICE_SQL = "SELECT device_id FROM habitat_paired_devices WHERE revoked_at IS NULL ORDER BY device_id";

function trimmed(value) {
  return String(value ?? "").trim();
}

export function maskOwnerDeviceId(deviceId) {
  const value = trimmed(deviceId);
  if (value === EXPECTED_OWNER_DEVICE_ID) return EXPECTED_OWNER_DEVICE_MASKED;
  if (value.length <= 6) return "masked";
  return value.slice(0, 14) + "…" + value.slice(-4);
}

function databaseFingerprint(databaseId) {
  return createHash("sha256").update(normalizeCloudflareId(databaseId)).digest("hex").slice(0, 16);
}

function fail(code, extra = {}) {
  return { ok: false, code, mode: "preflight", writesAttempted: false, ...extra };
}

/** Pure local guard. Performs no network call and echoes no token or device value. */
export function validatePreflightConfig({ env = {}, headCommit = null } = {}) {
  const actor = trimmed(env.ACTOR);
  const owner = trimmed(env.OWNER);
  if (!actor || !owner || actor.toLowerCase() !== owner.toLowerCase()) {
    return { ok: false, code: "owner_required" };
  }

  const confirm = String(env.CONFIRM ?? "");
  if (!confirm) return { ok: false, code: "confirmation_missing" };
  if (confirm !== CONFIRMATION_PHRASE) return { ok: false, code: "confirmation_mismatch" };

  const expectedCommit = trimmed(env.EXPECTED_COMMIT);
  if (!HEX40.test(expectedCommit)) return { ok: false, code: "expected_commit_invalid" };
  const head = trimmed(headCommit);
  if (!head) return { ok: false, code: "head_commit_unavailable" };
  if (head !== expectedCommit) return { ok: false, code: "commit_mismatch" };

  const from = trimmed(env.STAGING_MIGRATE_FROM);
  const expect = trimmed(env.STAGING_MIGRATE_EXPECT);
  if (from !== EXPECTED_SCOPE_FROM) return { ok: false, code: "broad_migration_scope" };
  if (expect !== EXPECTED_MIGRATION) return { ok: false, code: "scope_violation" };
  const exactContract = STAGING_EXACT_SCOPES[EXPECTED_SCOPE_FROM];
  if (!Array.isArray(exactContract) || exactContract.length !== 1 || exactContract[0] !== EXPECTED_MIGRATION) {
    return { ok: false, code: "scope_contract_mismatch" };
  }

  const token = trimmed(env.HABITAT_D1_API_TOKEN);
  if (!token) return { ok: false, code: "missing_credentials" };

  const ownerDeviceId = trimmed(env.EXPECTED_OWNER_DEVICE_ID);
  if (ownerDeviceId !== EXPECTED_OWNER_DEVICE_ID) return { ok: false, code: "owner_device_pin_mismatch" };

  const accountId = trimmed(env.CLOUDFLARE_ACCOUNT_ID) || trimmed(env.ACCOUNT);
  const stagingId = trimmed(env.STAGING_D1_DATABASE_ID) || trimmed(env.TARGET);
  const productionId = trimmed(env.PRODUCTION_D1_DATABASE_ID) || trimmed(env.PRODUCTION);
  const normalizedStaging = normalizeCloudflareId(stagingId);
  const normalizedProduction = normalizeCloudflareId(productionId);
  if (normalizedStaging === normalizeCloudflareId(PRODUCTION_D1_DATABASE_ID) || (
    normalizedStaging && normalizedStaging === normalizedProduction
  )) {
    return { ok: false, code: "production_identity_rejected" };
  }
  const pinned = validatePinnedStagingIdentity({ accountId, stagingId, productionId, token, requireToken: true });
  if (!pinned.ok) {
    if (pinned.code === "production_id_not_pinned" || pinned.code === "production_id_missing" || pinned.code === "production_id_malformed") {
      return { ok: false, code: "production_guard_mismatch" };
    }
    if (pinned.code === "staging_id_not_pinned" || pinned.code === "staging_id_missing" || pinned.code === "staging_id_malformed") {
      return { ok: false, code: "staging_identity_mismatch" };
    }
    if (pinned.code === "account_id_not_pinned" || pinned.code === "account_id_missing" || pinned.code === "account_id_malformed") {
      return { ok: false, code: "account_identity_mismatch" };
    }
    if (pinned.code === "staging_is_production") return { ok: false, code: "production_identity_rejected" };
    return { ok: false, code: pinned.code || "identity_rejected" };
  }

  // Never return the token with the validated configuration; runPreflight reads it only for the
  // single read-only device SELECT call.
  return {
    ok: true,
    accountId,
    stagingId,
    productionId,
    expectedCommit,
    ownerDeviceId,
    confirmationPhrase: confirm
  };
}

/** Reject missing, renamed, duplicate, later, modified or non-additive migration files. */
export function validateMigrationScope({ rootDir = process.cwd(), from = EXPECTED_SCOPE_FROM, expect = EXPECTED_MIGRATION } = {}) {
  if (trimmed(from) !== EXPECTED_SCOPE_FROM) return { ok: false, code: "broad_migration_scope" };
  if (trimmed(expect) !== EXPECTED_MIGRATION) return { ok: false, code: "scope_violation" };
  const exactContract = STAGING_EXACT_SCOPES[EXPECTED_SCOPE_FROM];
  if (!Array.isArray(exactContract) || exactContract.length !== 1 || exactContract[0] !== EXPECTED_MIGRATION) {
    return { ok: false, code: "scope_contract_mismatch" };
  }

  const migrationsDir = path.join(rootDir, "migrations");
  if (!existsSync(migrationsDir)) return { ok: false, code: "migrations_directory_missing" };
  const files = readdirSync(migrationsDir).filter((name) => /^\d{4}_.*\.sql$/.test(name));
  const expectedPath = path.join(migrationsDir, EXPECTED_MIGRATION);
  if (!existsSync(expectedPath)) return { ok: false, code: "migration_missing" };

  const sameVersion = files.filter((name) => name.slice(0, 4) === EXPECTED_SCOPE_FROM);
  if (sameVersion.length !== 1 || sameVersion[0] !== EXPECTED_MIGRATION) {
    return { ok: false, code: "unexpected_migration_file", found: sameVersion.slice(0, 5) };
  }
  const later = files.filter((name) => Number(name.slice(0, 4)) > Number(EXPECTED_SCOPE_FROM));
  if (later.length > 0) {
    return { ok: false, code: "unexpected_later_migration", found: later.slice(0, 5) };
  }

  const content = readFileSync(expectedPath, "utf8");
  const actualSha = createHash("sha256").update(content, "utf8").digest("hex");
  if (actualSha !== EXPECTED_MIGRATION_SHA256) {
    return { ok: false, code: "migration_checksum_mismatch" };
  }
  const sqlOnly = content.replace(/--[^\n]*/g, " ").toLowerCase();
  if (/\b(drop|alter|delete|update|insert|replace|vacuum|attach|detach)\b/.test(sqlOnly)) {
    return { ok: false, code: "migration_not_additive" };
  }
  if (
    !sqlOnly.includes("create table if not exists habitat_ax_owner_device_rotation_nonces") ||
    !sqlOnly.includes("create index if not exists habitat_ax_owner_device_rotation_device")
  ) {
    return { ok: false, code: "migration_contract_mismatch" };
  }
  return { ok: true, selected: [EXPECTED_MIGRATION], sha256: EXPECTED_MIGRATION_SHA256 };
}

export function verifyLiveStagingIdentity({ fetchImpl = fetch, expectedCommit = null } = {}) {
  if (!HEX40.test(trimmed(expectedCommit))) return Promise.resolve({ ok: false, code: "expected_commit_invalid" });
  return (async () => {
    let healthResponse;
    let healthBody;
    try {
      healthResponse = await fetchImpl(STAGING_BASE_URL + "/health", { method: "GET", signal: AbortSignal.timeout(30_000) });
      healthBody = await healthResponse.json();
    } catch {
      return { ok: false, code: "health_unreachable" };
    }
    if (healthResponse?.status !== 200 || !healthBody || typeof healthBody !== "object") {
      return { ok: false, code: "health_identity_mismatch" };
    }
    if (healthBody.commit !== expectedCommit) return { ok: false, code: "health_commit_mismatch" };
    if (healthBody.nexus?.configured !== false) return { ok: false, code: "nexus_not_disabled" };

    let statusResponse;
    let statusBody;
    try {
      statusResponse = await fetchImpl(STAGING_BASE_URL + "/system/status", { method: "GET", signal: AbortSignal.timeout(30_000) });
      statusBody = await statusResponse.json();
    } catch {
      return { ok: false, code: "system_status_unreachable" };
    }
    if (statusResponse?.status !== 200 || !statusBody || typeof statusBody !== "object") {
      return { ok: false, code: "system_status_unavailable" };
    }
    if (statusBody.ok !== true) return { ok: false, code: "system_status_not_ok" };
    if (statusBody.secretsExposed !== false) return { ok: false, code: "secrets_exposure_assertion_failed" };
    if (statusBody.commit !== expectedCommit) return { ok: false, code: "system_status_commit_mismatch" };
    const environment = statusBody.environment || {};
    if (environment.name !== "staging" || environment.marked !== true) return { ok: false, code: "environment_not_marked_staging" };
    if (environment.databaseGuardActive !== true || environment.productionDatabaseRefused !== false) {
      return { ok: false, code: "database_guard_not_active" };
    }
    const storage = statusBody.storage || {};
    if (storage.state !== "ready" || storage.adapter !== "cloudflare-d1" || storage.durable !== true) {
      return { ok: false, code: "storage_not_ready" };
    }

    const required = statusBody.requiredConfiguration || {};
    const keys = Array.isArray(required.keys) ? required.keys : [];
    const ownerEntry = keys.find((entry) => entry?.key === "HABITAT_OWNER_DEVICE_ID");
    if (!ownerEntry || ownerEntry.configured !== true) return { ok: false, code: "owner_device_not_configured" };
    const authentication = statusBody.authentication || {};
    if (authentication.ownerDeviceConfigured !== true) return { ok: false, code: "owner_device_not_configured" };
    if (authentication.ownerDeviceCount !== EXPECTED_OWNER_DEVICE_COUNT) {
      return { ok: false, code: "owner_device_identity_mismatch" };
    }

    const flags = Array.isArray(required.flags) ? required.flags : [];
    for (const key of ["NEXUS_RUNTIME_ENABLED", "HABITAT_MISSIONS_ENABLED", "HABITAT_WORKFORCE_ENABLED"]) {
      const entry = flags.find((flag) => flag?.key === key);
      if (entry && entry.enabled === true) return { ok: false, code: "autonomy_flag_enabled" };
    }
    if (statusBody.missions?.enabled === true || statusBody.workforce?.enabled === true) {
      return { ok: false, code: "autonomy_flag_enabled" };
    }

    return {
      ok: true,
      health: { status: 200, commitMatched: true, nexusDisabled: true },
      systemStatus: {
        status: 200,
        environment: "staging",
        databaseGuardActive: true,
        storageReady: true,
        secretsExposed: false,
        commitMatched: true,
        ownerDeviceConfigured: true,
        ownerDeviceCount: EXPECTED_OWNER_DEVICE_COUNT
      }
    };
  })();
}

/** Read-only SELECT proving exactly one active paired device matches the pinned owner device. */
export function verifyReadOnlyDeviceIdentity({ fetchImpl = fetch, accountId, stagingId, token, expectedOwnerDeviceId = EXPECTED_OWNER_DEVICE_ID } = {}) {
  return (async () => {
    if (
      normalizeCloudflareId(accountId) !== STAGING_CLOUDFLARE_ACCOUNT_ID ||
      normalizeCloudflareId(stagingId) !== STAGING_D1_DATABASE_ID
    ) {
      return { ok: false, code: "staging_identity_mismatch" };
    }
    if (!trimmed(token)) return { ok: false, code: "missing_credentials" };
    if (trimmed(expectedOwnerDeviceId) !== EXPECTED_OWNER_DEVICE_ID) {
      return { ok: false, code: "owner_device_pin_mismatch" };
    }
    let response;
    let payload;
    try {
      response = await fetchImpl("https://api.cloudflare.com/client/v4" + D1_QUERY_PATH, {
        method: "POST",
        headers: { Authorization: "Bearer " + trimmed(token), "Content-Type": "application/json" },
        body: JSON.stringify({ sql: D1_READONLY_DEVICE_SQL, params: [] }),
        signal: AbortSignal.timeout(30_000)
      });
      payload = await response.json();
    } catch {
      return { ok: false, code: "device_query_unavailable" };
    }
    if (response?.status !== 200 || payload?.success !== true) return { ok: false, code: "device_query_unavailable" };
    const rows = payload?.result?.[0]?.results;
    if (!Array.isArray(rows)) return { ok: false, code: "device_query_unavailable" };
    if (rows.length !== EXPECTED_OWNER_DEVICE_COUNT) return { ok: false, code: "owner_device_identity_mismatch" };
    if (trimmed(rows[0]?.device_id) !== EXPECTED_OWNER_DEVICE_ID) {
      return { ok: false, code: "owner_device_identity_mismatch" };
    }
    return {
      ok: true,
      activePairedDevices: EXPECTED_OWNER_DEVICE_COUNT,
      maskedDeviceId: maskOwnerDeviceId(rows[0].device_id)
    };
  })();
}

export async function runPreflight({ env = process.env, fetchImpl = fetch, rootDir = process.cwd(), headCommit = null } = {}) {
  const config = validatePreflightConfig({ env, headCommit });
  if (!config.ok) return fail(config.code);

  const scope = validateMigrationScope({
    rootDir,
    from: trimmed(env.STAGING_MIGRATE_FROM),
    expect: trimmed(env.STAGING_MIGRATE_EXPECT)
  });
  if (!scope.ok) return fail(scope.code, scope.found ? { found: scope.found } : {});

  const live = await verifyLiveStagingIdentity({ fetchImpl, expectedCommit: config.expectedCommit });
  if (!live.ok) return fail(live.code);

  const device = await verifyReadOnlyDeviceIdentity({
    fetchImpl,
    accountId: config.accountId,
    stagingId: config.stagingId,
    token: trimmed(env.HABITAT_D1_API_TOKEN),
    expectedOwnerDeviceId: config.ownerDeviceId
  });
  if (!device.ok) return fail(device.code);

  return {
    ok: true,
    mode: "preflight",
    target: {
      environment: "staging",
      databaseFingerprint: databaseFingerprint(config.stagingId)
    },
    expectedCommit: config.expectedCommit,
    scope: {
      from: EXPECTED_SCOPE_FROM,
      expected: [EXPECTED_MIGRATION],
      selected: scope.selected,
      sha256: scope.sha256
    },
    checks: {
      ownerDispatch: true,
      confirmation: true,
      checkoutCommit: true,
      credentialsPresent: true,
      migrationScope: true,
      health: live.health,
      systemStatus: live.systemStatus,
      ownerDevice: {
        configured: true,
        activePairedDevices: device.activePairedDevices,
        maskedDeviceId: device.maskedDeviceId
      }
    },
    writesAttempted: false,
    note: "Read-only preflight. No migration SQL, D1 write, token or full owner-device id appears in this report."
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  let headCommit = null;
  try {
    headCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: process.cwd() }).trim();
  } catch {
    headCommit = null;
  }
  const report = await runPreflight({ rootDir: path.resolve(process.cwd()), headCommit });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
