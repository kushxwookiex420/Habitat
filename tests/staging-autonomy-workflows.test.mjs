import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const WORKFLOWS = new URL("../.github/workflows/", import.meta.url);
const PRODUCTION_HOST = "habitat-1-szzd.onrender.com";
const STAGING_HOST = "habitat-staging-e3ie.onrender.com";

function read(name) {
  return readFileSync(new URL(name, WORKFLOWS), "utf8").replace(/\r\n/g, "\n");
}

test("the 0031 migration is branch-pinned, confirmation-gated and cannot run on a schedule", () => {
  const text = read("staging-d1-0031-provider-executions.yml");
  // Mission 056 removed the request-file push trigger: a commit can no longer start a migration.
  // Only the owner may dispatch it, still pinned to the staging branch, with an explicit phrase.
  assert.equal(/^\s{2}schedule:/m.test(text), false);
  assert.equal(/^\s{2}push:/m.test(text), false);
  assert.match(text, /workflow_dispatch:/);
  assert.match(text, /inputs:\n\s+confirm:/);
  assert.match(text, /if: \(github\.actor == github\.repository_owner\) && \(github\.ref == 'refs\/heads\/staging\/integration'\)/);
  assert.match(text, /timeout-minutes: 15/);
  assert.match(text, /concurrency:\n\s+group: habitat-staging-d1-migration-0031/);
});

test("the 0031 migration proves staging identity and refuses production", () => {
  const text = read("staging-d1-0031-provider-executions.yml");
  assert.match(text, /TARGET: \$\{\{ vars\.HABITAT_STAGING_D1_DATABASE_ID \}\}/);
  assert.match(text, /PRODUCTION: \$\{\{ vars\.HABITAT_D1_DATABASE_ID \}\}/);
  assert.match(text, /EXPECTED: \$\{\{ vars\.HABITAT_STAGING_D1_EXPECTED_ID \}\}/);
  assert.match(text, /staging target equals production; refusing/);
  assert.match(text, /does not match the known non-production id; refusing/);
  assert.match(text, /Confirmation phrase did not match/);
  assert.equal(text.includes(PRODUCTION_HOST), false);
  assert.equal(text.includes("wrangler"), false);
});

test("the 0031 migration applies exactly one file and probes persistence", () => {
  const text = read("staging-d1-0031-provider-executions.yml");
  assert.match(text, /STAGING_MIGRATE_FROM: "0031"/);
  assert.match(text, /STAGING_MIGRATE_EXPECT: "0031_ax_provider_executions\.sql"/);
  assert.match(text, /\.applied == \["0031_ax_provider_executions\.sql"\]/);
  assert.match(text, /INSERT INTO habitat_ax_provider_executions/);
  assert.match(text, /SELECT state, provider_id, verified FROM habitat_ax_provider_executions/);
  assert.match(text, /DELETE FROM habitat_ax_provider_executions/);
  assert.match(text, /state == "dispatching" and \.provider_id == "staging-probe" and \.verified == 0/);
});

test("the recurring tick is staging-only, gated and bounded", () => {
  const text = read("staging-scheduler-recurring.yml");
  assert.match(text, /schedule:\n\s+- cron: "\*\/10 \* \* \* \*"/);
  assert.match(text, /HABITAT_STAGING_SCHEDULER_ENABLED/);
  assert.match(text, /Recurring staging scheduler is disabled/);
  assert.match(text, /confirmation must be exactly 'tick'/);
  assert.match(text, new RegExp(STAGING_HOST.replace(/\./g, "\\.")));
  assert.equal(text.includes(PRODUCTION_HOST), false);
  assert.match(text, /timeout-minutes: 6/);
  assert.match(text, /concurrency:\n\s+group: staging-scheduler-recurring\n\s+cancel-in-progress: false/);
  assert.match(text, /--max-time 90 --fail-with-body/);
  assert.equal(/NEXUS_RUNTIME_ENABLED: "true"/.test(text), false);
  assert.equal(/wrangler deploy|render deploy/.test(text), false);
});

test("the recurring tick requires the scheduler credential and has no Ax command-token fallback", () => {
  const text = read("staging-scheduler-recurring.yml");
  assert.match(text, /X-Scheduler-Token: \$\{AX_SCHEDULER_TOKEN\}/);
  // A manual dispatch of the recurring workflow must not perform a manual-class tick through the Ax
  // command credential: the scheduler secret is required, with no fallback of any kind.
  assert.equal(text.includes("HABITAT_AX_COMMAND_TOKEN"), false, "the recurring workflow must not read the Ax command token");
  // The only bearer headers left are the Cloudflare D1 read checks, which never reach staging
  // execution. No Ax bearer may remain on the tick path.
  assert.equal(/Bearer \$\{HABITAT_AX_COMMAND_TOKEN\}/.test(text), false);
  assert.equal((text.match(/X-Scheduler-Token/g) || []).length, 1, "exactly one scheduler-credential header");
  assert.match(text, /if \[\[ -z "\$\{AX_SCHEDULER_TOKEN:-\}" \]\]/);
  assert.match(text, /will not fall back to the Ax command token/);
});

test("the recurring tick verifies durable freshness and reports failures", () => {
  const text = read("staging-scheduler-recurring.yml");
  assert.match(text, /issues: write/);
  assert.match(text, /SELECT updated_at, revision FROM habitat_ax_scheduler WHERE id = 'primary'/);
  assert.match(text, /scheduler row is not fresh after the tick/);
  assert.match(text, /last-success\.json/);
  assert.match(text, /gh issue list --state open --search/);
  assert.match(text, /gh issue create/);
  assert.match(text, /actions\/upload-artifact@v4/);
});

test("the independent health check covers both the row and the tick history", () => {
  const text = read("staging-scheduler-health.yml");
  assert.match(text, /workflow_run:\n\s+workflows: \["Staging scheduler recurring tick"\]\n\s+types: \[completed\]/);
  assert.match(text, /schedule:\n\s+- cron: "\*\/30 \* \* \* \*"/);
  assert.match(text, /actions: read/);
  assert.match(text, /issues: write/);
  assert.match(text, /node scripts\/scheduler-health\.mjs/);
  assert.match(text, /SCHEDULER_WORKFLOW_FILE: staging-scheduler-recurring\.yml/);
  assert.match(text, /SCHEDULER_MAX_AGE_MS: "900000"/);
  assert.match(text, /SCHEDULER_SUCCESS_MAX_AGE_MS: "1500000"/);
  assert.match(text, /Staging scheduler is stale or not recurring/);
  assert.match(text, /timeout-minutes: 5/);
});

test("the 0032 artifact migration is manual-dispatch only with no push, schedule or request-file activation", () => {
  const text = read("staging-d1-0032-artifacts.yml");
  const triggers = text.split(/^on:\s*$/m)[1]?.split(/^permissions:/m)[0] || "";
  assert.match(triggers, /^  workflow_dispatch:/m);
  assert.doesNotMatch(triggers, /^  (push|schedule|workflow_run|repository_dispatch):/m);
  assert.doesNotMatch(text, /EVENT_NAME|staging-d1-0032\.request|cat \.github\//);
  assert.match(text, /CONFIRM: \$\{\{ inputs\.confirm \}\}/);
  assert.match(text, /ACTOR: \$\{\{ github\.actor \}\}/);
  assert.match(text, /OWNER: \$\{\{ github\.repository_owner \}\}/);
  assert.match(text, /run: node scripts\/staging-d1-0032-gate\.mjs/);
  assert.match(text, /apply-0032-staging/);
  assert.match(text, /if: steps\.gate\.outputs\.execute == 'true'/);
  assert.match(text, /Apply exactly 0032 and verify schema/);
  assert.match(text, /Prove artifact persistence against staging D1/);
  assert.equal((text.match(/if: steps\.gate\.outputs\.execute == 'true'/g) || []).length, 3);
  assert.match(text, /concurrency:\n\s+group: habitat-staging-d1-migration-0032/);
  assert.match(text, /if: github\.ref == 'refs\/heads\/staging\/integration'/);
});

test("the 0032 gate proves owner dispatch, staging identity and refuses production", () => {
  const text = read("staging-d1-0032-artifacts.yml");
  assert.match(text, /TARGET: \$\{\{ vars\.HABITAT_STAGING_D1_DATABASE_ID \}\}/);
  assert.match(text, /PRODUCTION: \$\{\{ vars\.HABITAT_D1_DATABASE_ID \}\}/);
  assert.match(text, /staging-preflight\.mjs/);
  const gate = readFileSync(new URL("../scripts/staging-d1-0032-gate.mjs", import.meta.url), "utf8");
  assert.match(gate, /owner_dispatch_required/);
  assert.match(gate, /staging_target_equals_production/);
  assert.match(gate, /staging_database_id_missing_or_malformed/);
  assert.match(gate, /production_database_id_missing_or_malformed/);
  assert.match(gate, /cloudflare_account_id_missing_or_malformed/);
  assert.match(gate, /d1_api_token_missing/);
  assert.match(gate, /confirmation_required/);
  assert.doesNotMatch(gate, /fetch\(|https?:\/\//);
});

test("post-deploy verification reads the authoritative autonomy model", () => {
  const text = read("staging-post-deploy-verify.yml");
  assert.match(text, /\/system\/autonomy/);
  assert.match(text, /\(\.subsystems \| length\) == 13/);
  assert.match(text, /\(\.loop\.steps \| length\) == 13/);
  assert.match(text, /artifact_store/);
  assert.match(text, /ownerActionRequired/);
});

test("the 0032 migration applies exactly one file and probes artifact persistence", () => {
  const text = read("staging-d1-0032-artifacts.yml");
  assert.match(text, /STAGING_MIGRATE_FROM: "0032"/);
  assert.match(text, /STAGING_MIGRATE_EXPECT: "0032_ax_artifacts\.sql"/);
  assert.match(text, /\.applied == \["0032_ax_artifacts\.sql"\]/);
  assert.match(text, /habitat_ax_artifact_objects/);
  assert.match(text, /habitat_ax_artifact_chunks/);
  assert.match(text, /habitat_ax_artifact_manifests/);
  assert.match(text, /habitat_ax_artifact_verifications/);
  assert.match(text, /DELETE FROM habitat_ax_artifact_manifests/);
  assert.match(text, /DELETE FROM habitat_ax_artifact_verifications/);
  assert.match(text, /actions\/upload-artifact@v4/);
});
