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

function stepBlock(name, nextName) {
  const start = stepIndex(name);
  const end = nextName ? stepIndex(nextName) : workflowText.length;
  assert.ok(start > 0 && end > start, `missing or unordered step: ${name}`);
  return workflowText.slice(start, end);
}

test("acceptance workflow is manual, owner-only, read-only and serialized with staging D1 operations", () => {
  assert.match(workflowText, /^name: Staging autonomy proof acceptance \(manual, one shot\)/m);
  assert.match(workflowText, /^on:\n  workflow_dispatch:\n/m);
  assert.match(workflowText, /^\s+confirm:\n\s+description: "Type run-autonomy-proof/m);
  assert.match(workflowText, /^\s+expected_commit:\n\s+description: "Exact 40-character deployed staging commit/m);
  assert.match(workflowText, /^permissions:\n  contents: read\n  actions: read\n/m);
  assert.doesNotMatch(workflowText, /^\s+[a-z-]+:\s*write\b/m);
  assert.match(workflowText, /if: github\.actor == github\.repository_owner/);
  assert.doesNotMatch(workflowText, /^\s+(push|pull_request|schedule|workflow_run|repository_dispatch):/m);
  assert.match(workflowText, /group: habitat-staging-d1-operations\n  cancel-in-progress: false/);
  assert.match(workflowText, /timeout-minutes: 15/);
});

test("workflow checks out the exact staging branch and pins actions to commit SHAs", () => {
  assert.match(workflowText, /uses: actions\/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\.4\.0/);
  assert.match(workflowText, /uses: actions\/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4/);
  assert.match(workflowText, /uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4/);
  assert.match(workflowText, /ref: staging\/integration\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  assert.match(workflowText, /node-version: "22"/);
  assert.doesNotMatch(workflowText, /uses: actions\/[a-z-]+@v\d+/);
});

test("gate blocks wrong phrase, wrong commit, shared credentials, unpinned staging or production database", () => {
  const gate = stepBlock("Gate the dispatch before any request", "Verify staging D1 restore point before any write");
  const expected = [
    /CONFIRM.*!= "run-autonomy-proof"/,
    /\^\[0-9a-f\]\{40\}\$/,
    /actual="\$\(git rev-parse HEAD\)"/,
    /"\$\{actual\}" != "\$\{EXPECTED_COMMIT\}"/,
    /HABITAT_STAGING_MISSIONS_TOKEN/,
    /HABITAT_STAGING_TASKS_TOKEN/,
    /HABITAT_STAGING_MISSIONS_TOKEN.*=.*HABITAT_STAGING_TASKS_TOKEN/s,
    /STAGING_DB.*!= "0fdf1ac9-65a3-4e83-8042-f3fa52282068"/,
    /3a906029-bc64-4e2a-b648-163e34a2d502/,
    /STAGING_DB.*=.*PROD_DB/,
    /CLOUDFLARE_ACCOUNT_ID is missing or malformed/
  ];
  for (const regex of expected) assert.match(gate, regex);
});

test("restore point is read-only, checked before any write, never exposes or stores the bookmark ID", () => {
  const restore = stepBlock("Verify staging D1 restore point before any write", "Preflight read-only staging identity and isolated queue");
  assert.match(restore, /time_travel\/bookmark\?timestamp=/);
  assert.match(restore, /method: "GET"/);
  assert.match(restore, /bookmarkPresent: true, bookmarkIdStored: false/);
  assert.match(restore, /restore-point\.json/);
  assert.match(restore, /if \(!bookmarkPresent\) throw new Error\("restore point missing; refusing to write"\)/);
  assert.match(restore, /staging !== STAGING \|\| production !== PRODUCTION/);
  assert.doesNotMatch(restore, /bookmark\s*[,:]/);
  assert.doesNotMatch(restore, /method: "POST"|method: "PUT"|method: "PATCH"|method: "DELETE"/);
});

test("acceptance steps run in the safe one-shot order and read back even on failure", () => {
  const names = [
    "Gate the dispatch before any request",
    "Verify staging D1 restore point before any write",
    "Preflight read-only staging identity and isolated queue",
    "Submit exactly one idempotent autonomy.proof mission",
    "Re-verify the single queued task before execution",
    "Run exactly one bounded worker tick",
    "Independently read back the task, mission and durable proof artifact",
    "Upload the complete acceptance lifecycle"
  ];
  const positions = names.map(stepIndex);
  positions.forEach((position, index) => {
    assert.ok(position > 0, `missing step: ${names[index]}`);
    if (index > 0) assert.ok(position > positions[index - 1], `out of order: ${names[index]}`);
  });
  for (const step of ["Independently read back the task, mission and durable proof artifact", "Upload the complete acceptance lifecycle"]) {
    assert.match(workflowText.slice(stepIndex(step), stepIndex(step) + 140), /if: always\(\)/);
  }
  assert.match(workflowText, /run: node scripts\/mission-031-autonomy-proof-acceptance\.mjs --verify\n/);
  assert.equal((workflowText.match(/--submit/g) || []).length, 1);
});

test("worker tick is single, bounded to the submitted task and has no retry loop", () => {
  const worker = stepBlock("Run exactly one bounded worker tick", "Independently read back the task, mission and durable proof artifact");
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
    /gh\s+workflow/i,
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
