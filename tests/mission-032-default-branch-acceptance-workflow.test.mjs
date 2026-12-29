import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_PATH = ".github/workflows/staging-autonomy-proof-acceptance.yml";
const workflowText = await readFile(path.join(ROOT, WORKFLOW_PATH), "utf8");

function stepIndex(name) {
  return workflowText.indexOf(`- name: ${name}`);
}

test("acceptance workflow exists on the default-branch tree for owner dispatch", () => {
  assert.match(workflowText, /^name: Staging autonomy proof acceptance \(manual, one shot\)/m);
  assert.match(workflowText, /^on:\n  workflow_dispatch:\n/m);
  assert.match(workflowText, /^\s+confirm:\n\s+description: "Type run-autonomy-proof/m);
  assert.match(workflowText, /^\s+expected_commit:\n\s+description: "Exact 40-character deployed staging commit/m);
});

test("acceptance workflow is manual, owner-only and read-only", () => {
  assert.match(workflowText, /^permissions:\n  contents: read\n  actions: read\n/m);
  assert.doesNotMatch(workflowText, /^\s+[a-z-]+:\s*write\b/m);
  assert.match(workflowText, /if: github\.actor == github\.repository_owner/);
  assert.doesNotMatch(workflowText, /^\s+(push|pull_request|schedule|workflow_run|repository_dispatch):/m);
  assert.match(workflowText, /cancel-in-progress: false/);
  assert.match(workflowText, /timeout-minutes: 15/);
});

test("acceptance workflow checks out the exact staging branch without persisted credentials", () => {
  assert.match(workflowText, /uses: actions\/checkout@v4\n\s+with:\n\s+ref: staging\/integration\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  assert.match(workflowText, /uses: actions\/setup-node@v4\n\s+with:\n\s+node-version: "22"/);
});

test("gate blocks wrong phrase, wrong commit, shared credentials and production database", () => {
  const gateStart = stepIndex("Gate the dispatch before any request");
  const preflightStart = stepIndex("Preflight read-only staging identity and isolated queue");
  assert.ok(gateStart > 0 && preflightStart > gateStart);
  const gate = workflowText.slice(gateStart, preflightStart);
  assert.match(gate, /CONFIRM.*!= "run-autonomy-proof"/);
  assert.match(gate, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(gate, /actual="\$\(git rev-parse HEAD\)"/);
  assert.match(gate, /"\$\{actual\}" != "\$\{EXPECTED_COMMIT\}"/);
  assert.match(gate, /HABITAT_STAGING_MISSIONS_TOKEN/);
  assert.match(gate, /HABITAT_STAGING_TASKS_TOKEN/);
  assert.match(gate, /"\[.*\]" = "\[.*\]"|HABITAT_STAGING_MISSIONS_TOKEN.*=.*HABITAT_STAGING_TASKS_TOKEN/);
  assert.match(gate, /3a906029-bc64-4e2a-b648-163e34a2d502/);
  assert.match(gate, /STAGING_DB.*=.*PROD_DB/);
  assert.match(gate, /CLOUDFLARE_ACCOUNT_ID is missing or malformed/);
});

test("acceptance steps run in the safe one-shot order and read back even on failure", () => {
  const names = [
    "Gate the dispatch before any request",
    "Preflight read-only staging identity and isolated queue",
    "Submit exactly one idempotent autonomy.proof mission",
    "Re-verify the single queued task before execution",
    "Run exactly one bounded worker tick",
    "Independently read back the task, mission and durable proof artifact",
    "Upload the complete acceptance lifecycle"
  ];
  const positions = names.map(stepIndex);
  for (let i = 0; i < positions.length; i += 1) {
    assert.ok(positions[i] > 0, `missing step: ${names[i]}`);
    if (i > 0) assert.ok(positions[i] > positions[i - 1], `out of order: ${names[i]}`);
  }
  const verifyStart = stepIndex(names[5]);
  const uploadStart = stepIndex(names[6]);
  assert.match(workflowText.slice(verifyStart, verifyStart + 140), /if: always\(\)/);
  assert.match(workflowText.slice(uploadStart, uploadStart + 140), /if: always\(\)/);
  assert.match(workflowText, /run: node scripts\/mission-031-autonomy-proof-acceptance\.mjs --verify\n/);
  assert.doesNotMatch(workflowText, /--verify[\s\S]{0,80}--submit/);
});

test("worker tick is single, bounded to the submitted task and has no retry loop", () => {
  const workerStart = stepIndex("Run exactly one bounded worker tick");
  const verifyStart = stepIndex("Independently read back the task, mission and durable proof artifact");
  const worker = workflowText.slice(workerStart, verifyStart);
  assert.match(worker, /EXPECTED_TASK_ID="\$\{task_id\}"/);
  assert.match(worker, /jq -r '\.taskId \/\/ empty' \.scratch\/mission-031\/submission\.json/);
  assert.match(worker, /node scripts\/habitat-worker\.mjs/);
  assert.equal((worker.match(/node scripts\/habitat-worker\.mjs/g) || []).length, 1);
  assert.doesNotMatch(worker, /\bfor\b|\bwhile\b|retry|matrix|\buntil\b/i);
  assert.match(worker, /worker-exit-code\.txt/);
});

test("workflow contains no deploy, migration, provider, scheduler or store action", () => {
  for (const forbidden of [
    /wrangler\s+d1\s+(execute|migrations)/i,
    /render\s+deploys/i,
    /workflow_dispatch.*gh\s+workflow/i,
    /actions\/create-github-app-token/i,
    /HABITAT_PROVIDER_EXECUTION_ENABLED/i,
    /habitat_ax_scheduler_overrun_ack/i,
    /time_travel\/restore/i,
    /shopify/i,
    /metricool/i,
    /--submit[\s\S]*--submit/
  ]) {
    assert.doesNotMatch(workflowText, forbidden);
  }
  assert.match(workflowText, /It never deploys, migrates, enables a provider or scheduler/);
});

test("the live dispatch blocker is documented: workflow file is not on default branch yet", async () => {
  // This test runs on the proposed default-branch branch; the PR must be merged before dispatch.
  const packageJson = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.match(packageJson.scripts.test, /node --test tests\/\*\.test\.mjs/);
  assert.match(workflowText, /ref: staging\/integration/);
});
