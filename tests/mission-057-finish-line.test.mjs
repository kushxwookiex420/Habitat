import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "staging-scheduler-overrun-ack-only.yml");
const workflow = readFileSync(WORKFLOW, "utf8");

function extractRunBlock(source, stepName) {
  const start = source.indexOf("- name: " + stepName);
  assert.notEqual(start, -1, "workflow step exists: " + stepName);
  const rest = source.slice(start);
  const runMatch = /^        run: \|\n/m.exec(rest);
  assert.ok(runMatch, "run block exists for " + stepName);
  const lines = rest.slice(runMatch.index + runMatch[0].length).split("\n");
  const script = [];
  for (const line of lines) {
    if (line.startsWith("          ")) script.push(line.slice(10));
    else if (line.trim() === "") script.push("");
    else break;
  }
  return script.join("\n");
}

test("M057-W01 ack-only workflow is owner-dispatched, pinned to staging and never executes", () => {
  assert.match(workflow, /^name:/m);
  assert.match(workflow, /workflow_dispatch:/);
  assert.equal(/^\s{2}(push|schedule|pull_request|workflow_run|repository_dispatch):/m.test(workflow), false, "ack-only must be manual dispatch only");
  assert.match(workflow, /if: github\.actor == github\.repository_owner/);
  assert.match(workflow, /group: habitat-staging-d1-operations/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.equal(workflow.includes("/ax/command/scheduler/tick"), false, "must never POST a scheduler tick");
  assert.equal(workflow.includes("/ax/missions"), false, "must never submit or run a mission");
  assert.equal(workflow.includes("NEXUS_RUNTIME_ENABLED"), false, "must never enable Nexus");
  assert.equal(workflow.split('-X POST "${base}/ax/command/scheduler/overrun/acknowledge"').length - 1, 1, "exactly one acknowledgement POST");
  assert.match(workflow, /Type acknowledge exactly; nothing was sent/);
  assert.match(workflow, /https:\/\/habitat-staging-e3ie\.onrender\.com/);
});

test("M057-W02 ack-only workflow checks out and verifies the owner-pinned expected commit", () => {
  assert.match(workflow, /HABITAT_EXPECTED_STAGING_COMMIT/);
  assert.match(workflow, /ref: \$\{\{ vars\.HABITAT_EXPECTED_STAGING_COMMIT \}\}/);
  assert.equal(/ref: [0-9a-f]{40}/.test(workflow), false, "must not pin a stale literal commit");
  assert.match(workflow, /\.commit == \$expected/);
  assert.match(workflow, /\.components\.environment\.name == "staging"/);
  assert.match(workflow, /\.components\.environment\.databaseGuardActive == true/);
  assert.match(workflow, /\.components\.environment\.productionDatabaseRefused == false/);
  assert.match(workflow, /HABITAT_STAGING_D1_DATABASE_ID/);
  assert.match(workflow, /e43f2644d05e76ecbcf537d67480d607/);
  assert.match(workflow, /0fdf1ac9-65a3-4e83-8042-f3fa52282068/);
  assert.match(workflow, /3a906029-bc64-4e2a-b648-163e34a2d502/);
  assert.match(workflow, /Staging D1 database is not the approved staging database/);
  assert.match(workflow, /SELECT updated_at AS scheduler_row_at, revision FROM habitat_ax_scheduler/);
});

test("M057-W03 ack-only workflow requires owner proof and accepts only the exact confirmed run", () => {
  assert.match(workflow, /owner-ack-sign\.mjs --status "\$\{dir\}\/scheduler-status\.json" --device-id "\$\{HABITAT_OWNER_DEVICE_ID\}"/);
  assert.match(workflow, /x-owner-device-id: \$\{HABITAT_OWNER_DEVICE_ID\}/);
  assert.match(workflow, /x-owner-device-token: \$\{HABITAT_OWNER_DEVICE_TOKEN\}/);
  assert.match(workflow, /HABITAT_OWNER_ATTESTATION_KEY/);
  assert.match(workflow, /HABITAT_OWNER_ATTESTATION_KEYS/);
  assert.match(workflow, /Scheduler or bridge token missing; command token cannot approve/);
  assert.match(workflow, /\.ok == true and \.acknowledged == true and \.confirmed == true and \.ran == false and \.previousRunId == \$run_id/);
  assert.match(workflow, /No scheduler tick or mission execution was requested/);
  assert.equal(workflow.includes('echo "${HABITAT_OWNER_DEVICE_TOKEN'), false, "owner device token is never echoed");
  assert.equal(workflow.includes('echo "${HABITAT_OWNER_ATTESTATION_KEY'), false, "owner signing key is never echoed");
});

test("M057-W05 recovery NEXUS workflow is pinned to the exact staging identity, commit and production guard", () => {
  const source = readFileSync(path.join(ROOT, ".github", "workflows", "nexus-free-d1-scheduler.yml"), "utf8");
  assert.match(source, /https:\/\/habitat-staging-e3ie\.onrender\.com/);
  assert.match(source, /e43f2644d05e76ecbcf537d67480d607/);
  assert.match(source, /0fdf1ac9-65a3-4e83-8042-f3fa52282068/);
  assert.match(source, /3a906029-bc64-4e2a-b648-163e34a2d502/);
  assert.match(source, /HABITAT_EXPECTED_STAGING_COMMIT/);
  assert.match(source, /ref: \$\{\{ vars\.HABITAT_EXPECTED_STAGING_COMMIT \}\}/);
  assert.match(source, /git rev-parse HEAD/);
  assert.match(source, /HABITAT_PRODUCTION_D1_DATABASE_ID/);
  assert.match(source, /NEXUS_SCHEDULER_ENABLED/);
  assert.match(source, /execution gate passed|Execution gate passed/i);
});

test("M057-W04 ack-only workflow shell blocks pass bash syntax check", () => {
  for (const step of [
    "Require the owner-pinned expected staging commit",
    "Verify owner intent, staging identity and non-production D1",
    "Sign and persist acknowledgement only (never tick)"
  ]) {
    const script = extractRunBlock(workflow, step);
    const syntax = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    if (syntax.error?.code === "ENOENT") continue;
    assert.equal(syntax.status, 0, step + " shell syntax: " + syntax.stderr);
  }
});
