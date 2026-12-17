#!/usr/bin/env node
/**
 * Mission 206 exact-file migration 0044 staging proposal.
 *
 * This script is a read-only proposal and validation tool. It never contacts D1, never runs
 * wrangler, never opens a network connection and never applies a migration. It binds the exact
 * migration path, file SHA-256, staging database identity, production exclusion and owner
 * authorization. Any broader or unintended scope is rejected.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const MIGRATION_0044_FILE = "0044_ax_approval_recovery_event_integrity.sql";
export const MIGRATION_0044_PATH = `migrations/${MIGRATION_0044_FILE}`;
export const MIGRATION_0044_SHA256 = "97e78c3a1b359b6f686857208989bd3621d39731b8623069a2a0aeb13021fc98";
export const MIGRATION_0044_CONFIRMATION = "apply-0044-staging";
export const PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function fingerprint(value) {
  return createHash("sha256").update(String(value).toLowerCase()).digest("hex").slice(0, 16);
}

function defaultMigrationPath() {
  return fileURLToPath(new URL(`../${MIGRATION_0044_PATH}`, import.meta.url));
}

/**
 * Validate and describe the exact 0044 proposal without any write or network action.
 */
export function buildStagingMigration0044Proposal({
  env = process.env,
  migrationPath = MIGRATION_0044_PATH,
  migrationBytes = null,
  actualMigrationPath = null
} = {}) {
  const reasons = [];
  const migrationEnabled = env.HABITAT_STAGING_MIGRATION_0044_ENABLED === "true";
  const ownerApproved = env.HABITAT_STAGING_OWNER_APPROVED === "true";
  const environment = env.HABITAT_ENVIRONMENT === "staging";
  const actor = clean(env.GITHUB_ACTOR);
  const repositoryOwner = clean(env.GITHUB_REPOSITORY_OWNER);
  const confirmation = clean(env.STAGING_MIGRATE_0044_CONFIRM);
  const scopeFrom = clean(env.STAGING_MIGRATE_FROM);
  const scopeExpect = clean(env.STAGING_MIGRATE_EXPECT);
  const stagingDb = clean(env.HABITAT_STAGING_D1_DATABASE_ID ?? env.STAGING_D1_DATABASE_ID).toLowerCase();
  const expectedDb = clean(env.HABITAT_STAGING_D1_EXPECTED_ID).toLowerCase();
  const productionDb = clean(env.HABITAT_D1_DATABASE_ID ?? env.PRODUCTION_D1_DATABASE_ID).toLowerCase();

  if (!migrationEnabled) reasons.push("migration_0044_gate_not_enabled");
  if (!ownerApproved) reasons.push("owner_approval_missing");
  if (!environment) reasons.push("environment_not_staging");
  if (!actor || !repositoryOwner) reasons.push("owner_identity_missing");
  else if (actor.toLowerCase() !== repositoryOwner.toLowerCase()) reasons.push("owner_identity_mismatch");
  if (confirmation !== MIGRATION_0044_CONFIRMATION) reasons.push("owner_confirmation_invalid");

  if (migrationPath !== MIGRATION_0044_PATH) reasons.push("migration_path_not_allowed");
  if (scopeFrom !== "0044") reasons.push("migration_scope_from_not_0044");
  if (scopeExpect !== MIGRATION_0044_FILE) reasons.push("migration_scope_not_exact_single_file");

  let actualSha256 = null;
  try {
    const bytes = migrationBytes ?? readFileSync(actualMigrationPath || defaultMigrationPath());
    actualSha256 = createHash("sha256").update(bytes).digest("hex");
  } catch {
    reasons.push("migration_file_unreadable");
  }
  if (actualSha256 && actualSha256 !== MIGRATION_0044_SHA256) reasons.push("migration_sha256_mismatch");

  if (!stagingDb) reasons.push("staging_database_id_missing");
  else if (!UUID_PATTERN.test(stagingDb)) reasons.push("staging_database_id_malformed");
  if (!productionDb) reasons.push("production_database_id_missing");
  else if (!UUID_PATTERN.test(productionDb)) reasons.push("production_database_id_malformed");
  if (stagingDb && productionDb && stagingDb === productionDb) reasons.push("staging_database_matches_production");
  if (stagingDb === PRODUCTION_D1_DATABASE_ID) reasons.push("staging_database_is_known_production");
  if (!expectedDb) reasons.push("staging_expected_database_id_missing");
  else if (!UUID_PATTERN.test(expectedDb)) reasons.push("staging_expected_database_id_malformed");
  else if (stagingDb && expectedDb !== stagingDb) reasons.push("staging_expected_database_id_mismatch");

  const uniqueReasons = [...new Set(reasons)];
  const ok = uniqueReasons.length === 0;
  return {
    ok,
    status: ok ? "ready_for_owner_review" : "rejected",
    proposal: {
      kind: "exact-single-file-migration",
      migration: {
        path: MIGRATION_0044_PATH,
        filename: MIGRATION_0044_FILE,
        expectedSha256: MIGRATION_0044_SHA256,
        actualSha256: actualSha256 || null,
        hashMatches: actualSha256 === MIGRATION_0044_SHA256
      },
      scope: {
        from: scopeFrom || null,
        expectedFiles: scopeExpect ? scopeExpect.split(",") : [],
        exactSingleFile: scopeFrom === "0044" && scopeExpect === MIGRATION_0044_FILE
      },
      target: {
        environment: environment ? "staging" : (env.HABITAT_ENVIRONMENT || null),
        stagingDatabaseFingerprint: stagingDb && UUID_PATTERN.test(stagingDb) ? fingerprint(stagingDb) : null,
        expectedDatabaseFingerprint: expectedDb && UUID_PATTERN.test(expectedDb) ? fingerprint(expectedDb) : null,
        databaseIdentityBound: Boolean(stagingDb && expectedDb && stagingDb === expectedDb),
        productionDatabaseExcluded: Boolean(
          stagingDb && productionDb && stagingDb !== productionDb && stagingDb !== PRODUCTION_D1_DATABASE_ID
        )
      },
      owner: {
        actor: actor || null,
        repositoryOwner: repositoryOwner || null,
        identityMatches: Boolean(actor && repositoryOwner && actor.toLowerCase() === repositoryOwner.toLowerCase()),
        confirmationMatched: confirmation === MIGRATION_0044_CONFIRMATION,
        approved: ownerApproved
      },
      preconditions: [
        "owner reviews this proposal and the exact migration diff",
        "verified staging backup or Time Travel restore point",
        "read-only legacy data preflight passes with zero unsafe findings",
        "all staging workers, schedulers, sweepers and Nexus paths are disabled",
        "separate explicit owner approval immediately before any apply action"
      ]
    },
    reasons: uniqueReasons,
    reason: uniqueReasons[0] || null,
    networkUsed: false,
    mutationsPerformed: false,
    applySupported: false,
    secretsLogged: false
  };
}

function runCli(args = process.argv.slice(2), env = process.env) {
  const allowed = new Set(["--proposal", "--strict", "--summary"]);
  const unknown = args.filter((arg) => !allowed.has(arg));
  if (unknown.length > 0) {
    console.error(JSON.stringify({ ok: false, code: "proposal_arguments_invalid", unknown }));
    process.exitCode = 1;
    return;
  }
  const result = buildStagingMigration0044Proposal({ env });
  console.log(JSON.stringify(result, null, 2));
  if (args.includes("--summary") && env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `Migration 0044 exact proposal: ${result.ok ? "READY FOR OWNER REVIEW" : "REJECTED"}`,
      `Migration: ${MIGRATION_0044_PATH}`,
      `Expected SHA-256: ${MIGRATION_0044_SHA256}`,
      `Reason: ${result.reason || "none"}`,
      "No network request, no D1 access and no migration apply occurred."
    ];
    appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }
  if (args.includes("--strict") && !result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runCli();
}
