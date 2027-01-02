import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_CLOUDFLARE_ACCOUNT_ID,
  STAGING_D1_DATABASE_ID,
  STAGING_D1_DATABASE_NAME
} from "../staging-identity.mjs";
import { parseStagingFlags } from "../scripts/staging-deploy-preflight.mjs";
import {
  EXPECTED_MIGRATION,
  EXPECTED_MIGRATION_SHA256,
  EXPECTED_OWNER_DEVICE_ID,
  STAGING_BASE_URL
} from "../scripts/staging-migrate-0040-preflight.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
const blueprint = read("render.staging.yaml");
const wrangler = read("workers/owner-credential-rotation/wrangler.toml");
const workflow = read(".github/workflows/staging-migrate-0040.yml");
const plan = read("docs/RENDER_STAGING_PLAN.md");

function parseEnvVars(yaml) {
  const after = yaml.split("envVars:")[1] ?? "";
  const entries = [];
  let current = null;
  for (const line of after.split("\n")) {
    const keyMatch = line.match(/^\s*-\s*key:\s*(\S+)\s*$/);
    if (keyMatch) {
      if (current) entries.push(current);
      current = { key: keyMatch[1], value: null, sync: null };
      continue;
    }
    if (!current) continue;
    const valueMatch = line.match(/^\s+value:\s*(.*?)\s*$/);
    if (valueMatch) current.value = valueMatch[1].replace(/^["']|["']$/g, "");
    const syncMatch = line.match(/^\s+sync:\s*(true|false)\s*$/);
    if (syncMatch) current.sync = syncMatch[1] === "true";
  }
  if (current) entries.push(current);
  return entries;
}

const envEntries = parseEnvVars(blueprint);
const envByKey = new Map(envEntries.map((entry) => [entry.key, entry]));

test("M068-B01 the root blueprint is the single canonical staging blueprint and the stale duplicate is gone", () => {
  assert.equal(existsSync(path.join(ROOT, "deploy", "render.staging.yaml")), false, "stale deploy/render.staging.yaml is removed");
  assert.equal(existsSync(path.join(ROOT, "render.yaml")), false, "no production render.yaml is added");
  assert.match(blueprint, /Canonical staging web service blueprint/);
  assert.match(blueprint, /deploy\/render\.staging\.yaml/);
  assert.match(blueprint, /retired/);
  assert.match(plan, /render\.staging\.yaml` at the repository root \(canonical/);
  assert.equal(plan.includes("Blueprint: `deploy/render.staging.yaml`"), false, "plan no longer points at the retired duplicate");
  assert.equal(plan.includes("plan: `starter`"), false, "plan no longer claims a paid starter plan");
});

test("M068-B02 staging identity, runtime, branch, deployment, health and zero-cost posture are preserved", () => {
  assert.match(blueprint, /name:\s*habitat-staging\b/);
  assert.equal(blueprint.includes("habitat-1-szzd.onrender.com"), false);
  assert.match(blueprint, /runtime:\s*docker/);
  assert.match(blueprint, /plan:\s*free/);
  assert.match(blueprint, /branch:\s*staging\/integration/);
  assert.match(blueprint, /autoDeploy:\s*false/);
  assert.match(blueprint, /dockerfilePath:\s*\.\/Dockerfile/);
  assert.match(blueprint, /dockerContext:\s*\./);
  assert.match(blueprint, /healthCheckPath:\s*\/health/);
  const effectiveBlueprint = blueprint.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  assert.equal(/starter|paid|region:\s*oregon|runtime:\s*node|HABITAT_ENV\b|CLOUDFLARE_API_TOKEN/.test(effectiveBlueprint), false, "no stale duplicate settings");
  assert.deepEqual(parseStagingFlags(blueprint), {
    environment: "staging",
    gateway: "true",
    heartbeat: "true",
    mcpEvents: "true",
    workforce: "false",
    missions: "false",
    nexus: "false"
  });
});

test("M068-B03 canonical blueprint pins public staging identifiers and never contains the production database id", () => {
  assert.equal(envByKey.get("NODE_ENV")?.value, "production");
  assert.equal(envByKey.get("HABITAT_ENVIRONMENT")?.value, "staging");
  assert.equal(envByKey.get("HABITAT_D1_DATABASE_ID")?.value, STAGING_D1_DATABASE_ID);
  assert.equal(envByKey.get("HABITAT_STAGING_D1_DATABASE_ID")?.value, STAGING_D1_DATABASE_ID);
  assert.equal(envByKey.get("CLOUDFLARE_ACCOUNT_ID")?.value, STAGING_CLOUDFLARE_ACCOUNT_ID);
  assert.equal(envByKey.get("HABITAT_BASE_URL")?.value, STAGING_BASE_URL);
  assert.equal(blueprint.includes(PRODUCTION_D1_DATABASE_ID), false, "production database UUID must never appear in the staging blueprint");
  assert.equal(blueprint.includes("habitat-1-szzd.onrender.com"), false, "production host must never appear");
  for (const key of ["HABITAT_GATEWAY_ENABLED", "HABITAT_HEARTBEAT_ENABLED", "HABITAT_MCP_EVENTS_ENABLED"]) {
    assert.equal(envByKey.get(key)?.value, "true", key + " stays enabled");
  }
  for (const key of ["HABITAT_WORKFORCE_ENABLED", "HABITAT_MISSIONS_ENABLED", "NEXUS_RUNTIME_ENABLED"]) {
    assert.equal(envByKey.get(key)?.value, "false", key + " stays disabled");
  }
});

test("M068-B04 every required rotation and service-auth key is declared with sync:false and no fake value", () => {
  const syncOnly = [
    "HABITAT_PRODUCTION_D1_DATABASE_ID",
    "HABITAT_D1_API_TOKEN",
    "HABITAT_EXPECTED_STAGING_COMMIT",
    "HABITAT_AX_BRIDGE_TOKEN",
    "HABITAT_OPERATOR_TOKEN",
    "HABITAT_OWNER_DEVICE_ID",
    "HABITAT_MCP_SECRET_KEY",
    "HABITAT_OWNER_ATTESTATION_KEY",
    "HABITAT_ROTATION_WORKER_URL",
    "HABITAT_ROTATION_WORKER_TOKEN"
  ];
  for (const key of syncOnly) {
    const entry = envByKey.get(key);
    assert.ok(entry, "missing required key: " + key);
    assert.equal(entry.sync, false, key + " must be prompted by Render using sync: false");
    assert.equal(entry.value, null, key + " must not contain a value or placeholder");
  }
  for (const entry of envEntries) {
    assert.ok((entry.sync === false) !== (entry.value !== null), `${entry.key}: exactly one of sync:false or a value is required`);
    assert.ok(entry.sync === false || entry.value !== null, `${entry.key}: missing sync:false or value`);
    if (entry.value !== null) {
      assert.ok(entry.value.length > 0, entry.key + " has an empty value");
      assert.equal(/placeholder|example|changeme|todo|your[-_ ]|^<.*>$/i.test(entry.value), false, entry.key + " must not contain a placeholder");
      assert.equal(/TOKEN|SECRET|ATTESTATION_KEY|D1_API_TOKEN/.test(entry.key), false, entry.key + " is secret-like and must use sync:false");
    }
  }
  assert.equal(envEntries.filter((entry) => entry.sync === false).every((entry) => entry.value === null), true);
  assert.equal(envEntries.length, new Set(envEntries.map((entry) => entry.key)).size, "no duplicate env key");
});

test("M068-B05 Render blueprint, Worker pins, staging identity and 0040 workflow constants agree", () => {
  assert.equal(STAGING_D1_DATABASE_NAME, "ax-nexus-habitat-nonprod");
  assert.match(wrangler, /name = "habitat-staging-owner-rotation"/);
  assert.match(wrangler, new RegExp(`account_id = "${STAGING_CLOUDFLARE_ACCOUNT_ID}"`));
  assert.equal((wrangler.match(/\[\[d1_databases\]\]/g) || []).length, 1);
  assert.match(wrangler, new RegExp(`database_name = "${STAGING_D1_DATABASE_NAME}"`));
  assert.match(wrangler, new RegExp(`database_id = "${STAGING_D1_DATABASE_ID}"`));
  assert.match(wrangler, new RegExp(`HABITAT_D1_DATABASE_ID = "${STAGING_D1_DATABASE_ID}"`));
  assert.match(wrangler, new RegExp(`HABITAT_STAGING_D1_DATABASE_ID = "${STAGING_D1_DATABASE_ID}"`));
  assert.match(wrangler, new RegExp(`HABITAT_PRODUCTION_D1_DATABASE_ID = "${PRODUCTION_D1_DATABASE_ID}"`));
  assert.equal(/\bpreview_database_id\s*=/.test(wrangler), false);
  assert.equal(/migrations_dir\s*=/.test(wrangler), false);
  assert.equal(/HABITAT_ROTATION_WORKER_TOKEN\s*=/.test(wrangler), false);
  assert.equal(workflow.includes(STAGING_CLOUDFLARE_ACCOUNT_ID), true);
  assert.equal(workflow.includes(STAGING_D1_DATABASE_ID), true);
  assert.equal(workflow.includes(PRODUCTION_D1_DATABASE_ID), true);
  assert.equal(workflow.includes(EXPECTED_OWNER_DEVICE_ID), true);
  assert.equal(workflow.includes(EXPECTED_MIGRATION), true);
  const digest = createHash("sha256").update(read(`migrations/${EXPECTED_MIGRATION}`), "utf8").digest("hex");
  assert.equal(digest, EXPECTED_MIGRATION_SHA256);
});

test("M068-B06 preflight reads the reconciled root blueprint with the same staging flags", () => {
  const preflight = read("scripts/staging-deploy-preflight.mjs");
  assert.ok(preflight.includes('readFile(new URL("../render.staging.yaml", import.meta.url), "utf8")'));
  const flags = parseStagingFlags(blueprint);
  assert.equal(flags.environment, "staging");
  assert.notEqual(flags.nexus, "true");
  assert.notEqual(flags.missions, "true");
  assert.notEqual(flags.workforce, "true");
});
