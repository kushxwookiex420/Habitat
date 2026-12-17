import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../.github/workflows/habitat-staging-nexus-worker.yml", import.meta.url),
  "utf8"
);

function jobBlock(name) {
  const jobsStart = workflow.indexOf("\njobs:");
  const lines = workflow.slice(jobsStart + 1).split("\n");
  const start = lines.findIndex((line) => line === "  " + name + ":");
  assert.ok(start >= 0, "job exists: " + name);
  const block = [];
  for (let index = start; index < lines.length; index += 1) {
    if (index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(lines[index])) break;
    block.push(lines[index]);
  }
  return block.join("\n");
}

test("staging NEXUS worker is default-disabled and requires the Mission 209 gate for every trigger", () => {
  const gate = jobBlock("gate");
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /cron: ["']\*\/15 \* \* \* \*["']/);
  assert.match(gate, /mission-209-default-branch-gate\.mjs --kind nexus/);
  assert.match(gate, /NEXUS_SCHEDULER_EXECUTION_AUTHORIZED:/);
  assert.match(gate, /inputs\.confirm_staging == 'staging'/);
  assert.match(gate, /inputs\.run_once == true/);
  assert.doesNotMatch(workflow, /HABITAT_STAGING_AUTONOMY_ENABLED/);
  assert.doesNotMatch(workflow, /NEXUS_RUNTIME_ENABLED:\s*["']?true/i);
});

test("gated worker pins the expected staging commit and the exact staging service", () => {
  const tick = jobBlock("tick");
  assert.match(tick, /ref:\s*\$\{\{\s*vars\.HABITAT_EXPECTED_STAGING_COMMIT\s*\}\}/);
  assert.match(tick, /https:\/\/habitat-staging-e3ie\.onrender\.com/);
  assert.match(tick, /git rev-parse HEAD/);
  assert.match(tick, /EXPECTED_COMMIT:/);
});

test("gated worker excludes production and keeps runtime disabled at job and step level", () => {
  const tick = jobBlock("tick");
  assert.match(tick, /HABITAT_STAGING_D1_DATABASE_ID/);
  assert.match(tick, /HABITAT_D1_DATABASE_ID/);
  assert.match(tick, /staging and production database ids must both be present/);
  assert.match(tick, /NEXUS_RUNTIME_ENABLED:\s*"false"/);
  assert.ok((tick.match(/NEXUS_RUNTIME_ENABLED:\s*"false"/g) || []).length >= 2);
  assert.doesNotMatch(tick, /NEXUS_RUNTIME_ENABLED:\s*"true"/);
});

test("gated worker tick is unreachable without gate outputs and invokes the one-shot runner", () => {
  const tick = jobBlock("tick");
  assert.match(tick, /needs: gate/);
  assert.match(tick, /needs\.gate\.outputs\.execute == 'true'/);
  assert.match(tick, /needs\.gate\.outputs\.authorization_satisfied == 'true'/);
  assert.match(tick, /needs\.gate\.outputs\.runtime_enabled == 'true'/);
  assert.match(tick, /NEXUS_FREE_ONLY: "true"/);
  assert.match(tick, /node scripts\/nexus-tick\.mjs/);
  assert.match(workflow, /contents: read/);
  assert.doesNotMatch(workflow, /contents: write|actions: write|deploy-to-production|habitat-1-szzd/);
});
