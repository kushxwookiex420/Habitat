#!/usr/bin/env node
/**
 * Authorization gate for the manual-only 0032 staging migration workflow.
 *
 * This file performs no network access and writes no D1 rows. It only decides whether the following
 * workflow steps may run. Only the repository owner may pass, a missing or incorrect confirmation
 * returns `execute=false` with a zero exit code, so a manual dispatch cannot accidentally touch the
 * database. Once the phrase is correct, missing or malformed staging identity values fail closed with
 * a non-zero exit code.
 *
 * Values are never printed. Only stable reason codes are emitted.
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CONFIRMATION = "apply-0032-staging";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[0-9a-f]{32}$/i;

export function evaluateStagingGate(env = {}) {
  const value = name => String(env[name] || "").trim();
  const actor = value("ACTOR");
  const owner = value("OWNER");
  if (!actor || !owner || actor.toLowerCase() !== owner.toLowerCase()) {
    return { ok: false, execute: false, code: "owner_dispatch_required", reasons: ["owner_dispatch_required"] };
  }
  // The phrase is exact: no trimming, case folding or prefix matching.
  if (String(env.CONFIRM ?? "") !== CONFIRMATION) {
    return { ok: true, execute: false, code: "confirmation_required", reasons: [] };
  }

  const target = value("TARGET");
  const production = value("PRODUCTION");
  const account = value("ACCOUNT");
  const token = value("TOKEN");
  const reasons = [];

  if (!UUID.test(target)) reasons.push("staging_database_id_missing_or_malformed");
  if (!UUID.test(production)) reasons.push("production_database_id_missing_or_malformed");
  if (UUID.test(target) && UUID.test(production) && target.toLowerCase() === production.toLowerCase()) {
    reasons.push("staging_target_equals_production");
  }
  if (!ACCOUNT.test(account)) reasons.push("cloudflare_account_id_missing_or_malformed");
  if (!token) reasons.push("d1_api_token_missing");

  if (reasons.length) {
    return { ok: false, execute: false, code: reasons[0], reasons };
  }
  return { ok: true, execute: true, code: "authorized", reasons: [] };
}

function appendOutput(name, value) {
  const file = String(process.env.GITHUB_OUTPUT || "").trim();
  if (!file) return;
  // GITHUB_OUTPUT is provided by the runner; this is a fixed name/value, never a credential.
  appendFileSync(file, name + "=" + value + "\n", "utf8");
}

async function main() {
  const result = evaluateStagingGate(process.env);
  appendOutput("execute", result.execute ? "true" : "false");
  if (!result.ok) {
    console.error("::error::0032 staging identity gate refused: " + result.reasons.join(","));
    process.exitCode = 1;
    return;
  }
  if (!result.execute) {
    console.log("Confirmation phrase did not match; no database access occurred.");
    return;
  }
  console.log("Owner dispatch confirmation accepted; staging identity differs from production.");
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invoked) {
  await main();
}
