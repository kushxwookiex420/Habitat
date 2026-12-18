import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateTaskWorkerGate,
  evaluateNexusWorkerGate,
  writeDefaultBranchGateOutputs,
  formatDefaultBranchGateSummary,
  EXPECTED_GITHUB_REPOSITORY,
  EXPECTED_GITHUB_REF
} from "../scripts/mission-209-default-branch-gate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const STAGING_ID = "11111111-1111-4111-8111-111111111111";
const PRODUCTION_ID = "22222222-2222-4222-8222-222222222222";
const COMMIT = "a".repeat(40);
const STAGING_URL = "https://habitat-staging-e3ie.onrender.com";

function readWorkflow(name) {
  return readFileSync(path.join(WORKFLOWS, name), "utf8");
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*#.*$/gm, "");
}

function jobNames(text) {
  const jobsStart = text.indexOf("\njobs:");
  assert.ok(jobsStart >= 0, "workflow has jobs");
  const jobsText = text.slice(jobsStart + 1);
  return [...jobsText.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)].map((match) => match[1]);
}

function jobBlock(text, jobName) {
  const jobsStart = text.indexOf("\njobs:");
  assert.ok(jobsStart >= 0, "workflow has jobs");
  const lines = text.slice(jobsStart + 1).split("\n");
  const start = lines.findIndex((line) => line === "  " + jobName + ":");
  assert.ok(start >= 0, "job exists: " + jobName);
  const block = [];
  for (let index = start; index < lines.length; index += 1) {
    if (index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(lines[index])) break;
    block.push(lines[index]);
  }
  return block.join("\n");
}

function validEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: EXPECTED_GITHUB_REPOSITORY,
    GITHUB_REF: EXPECTED_GITHUB_REF,
    GITHUB_EVENT_NAME: "schedule",
    HABITAT_STAGING_EXECUTION_ENABLED: "true",
    HABITAT_STAGING_OWNER_APPROVED: "true",
    HABITAT_ENVIRONMENT: "staging",
    STAGING_BASE_URL: STAGING_URL,
    HABITAT_STAGING_D1_DATABASE_ID: STAGING_ID,
    HABITAT_D1_DATABASE_ID: PRODUCTION_ID,
    HABITAT_EXPECTED_STAGING_COMMIT: COMMIT,
    ...overrides
  };
}

function validNexusEnv(overrides = {}) {
  return validEnv({
    NEXUS_SCHEDULER_EXECUTION_AUTHORIZED: "true",
    ...overrides
  });
}

function assertDenied(result, label) {
  assert.equal(result.execute, false, label + ": execute");
  assert.equal(result.ok, false, label + ": ok");
  assert.equal(result.runtimeEnabled, false, label + ": runtimeEnabled");
  assert.equal(result.activated, false, label + ": activated");
  assert.equal(result.mutationsPerformed, false, label + ": mutationsPerformed");
  assert.equal(result.networkUsed, false, label + ": networkUsed");
}

test("M209 task-worker gate denies default, missing, empty, incorrect and malformed values", () => {
  assertDenied(evaluateTaskWorkerGate({}), "default");
  assertDenied(evaluateTaskWorkerGate(validEnv({ GITHUB_REPOSITORY: "" })), "empty repository");
  assertDenied(evaluateTaskWorkerGate(validEnv({ GITHUB_REF: "" })), "empty ref");
  assertDenied(evaluateTaskWorkerGate(validEnv({ GITHUB_EVENT_NAME: "" })), "empty trigger");

  for (const key of ["HABITAT_STAGING_EXECUTION_ENABLED", "HABITAT_STAGING_OWNER_APPROVED"]) {
    for (const value of [undefined, "", " ", "true ", " true", "TRUE", "1", "yes", "on", "false", "garbage"]) {
      const env = validEnv({ [key]: value });
      if (value === undefined) delete env[key];
      assertDenied(evaluateTaskWorkerGate(env), key + "=" + JSON.stringify(value));
    }
  }

  for (const overrides of [
    { HABITAT_ENVIRONMENT: "production" },
    { HABITAT_ENVIRONMENT: "staging " },
    { STAGING_BASE_URL: "https://habitat-prod.example.com" },
    { STAGING_BASE_URL: "" },
    { HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_ID },
    { HABITAT_D1_DATABASE_ID: STAGING_ID },
    { HABITAT_STAGING_D1_DATABASE_ID: "not-a-uuid" },
    { HABITAT_D1_DATABASE_ID: "" },
    { HABITAT_EXPECTED_STAGING_COMMIT: "" },
    { HABITAT_EXPECTED_STAGING_COMMIT: "a".repeat(39) },
    { HABITAT_EXPECTED_STAGING_COMMIT: "g".repeat(40) },
    { GITHUB_REPOSITORY: "someone/else" },
    { GITHUB_REPOSITORY: "kushxwookiex420/Habitat " },
    { GITHUB_REF: "refs/heads/staging/integration" },
    { GITHUB_REF: "refs/heads/main-fork" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_EVENT_NAME: "workflow_run" },
    { NEXUS_RUNTIME_ENABLED: "true" },
    { NEXUS_RUNTIME_ENABLED: "1" }
  ]) {
    assertDenied(evaluateTaskWorkerGate(validEnv(overrides)), JSON.stringify(overrides));
  }
});

test("M209 task-worker gate exact authorization never executes in this mission", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    const result = evaluateTaskWorkerGate(validEnv({ GITHUB_EVENT_NAME: event }));
    assert.equal(result.authorizationSatisfied, true, JSON.stringify(result.reasons));
    assert.equal(result.reasons[0], "mission_209_activation_disabled");
    assert.equal(result.status, "mission_209_activation_disabled");
    assert.equal(result.execute, false);
    assert.equal(result.runtimeEnabled, false);
    assert.equal(result.activated, false);
    assert.equal(result.expectedCommit, COMMIT);
    assert.equal(JSON.stringify(result).includes(STAGING_ID), false);
    assert.equal(JSON.stringify(result).includes(PRODUCTION_ID), false);
    assertDenied(result, event);
  }

  const wrongRepo = evaluateTaskWorkerGate(validEnv({ GITHUB_REPOSITORY: "other/Habitat" }));
  assert.equal(wrongRepo.authorizationSatisfied, false);
  assert.ok(wrongRepo.reasons.includes("repository_not_allowed"));
  assertDenied(wrongRepo, "wrong repository");

  const wrongBranch = evaluateTaskWorkerGate(validEnv({ GITHUB_REF: "refs/heads/staging/integration" }));
  assert.equal(wrongBranch.authorizationSatisfied, false);
  assert.ok(wrongBranch.reasons.includes("ref_not_allowed"));
  assertDenied(wrongBranch, "wrong branch");

  const runtimeAttempt = evaluateTaskWorkerGate(validEnv({ NEXUS_RUNTIME_ENABLED: "true" }));
  assert.equal(runtimeAttempt.authorizationSatisfied, false);
  assert.ok(runtimeAttempt.reasons.includes("runtime_enablement_implicit_rejected"));
  assertDenied(runtimeAttempt, "runtime attempt");
});

test("M209 task-worker gate outputs and summary stay disabled even after exact authorization", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "m209-task-gate-"));
  const out = path.join(dir, "github-output.txt");
  writeFileSync(out, "");
  const result = evaluateTaskWorkerGate(validEnv());
  writeDefaultBranchGateOutputs(result, out);
  const output = readFileSync(out, "utf8");
  assert.match(output, /^execute=false$/m);
  assert.match(output, /^authorization_satisfied=true$/m);
  assert.match(output, /^runtime_enabled=false$/m);
  assert.match(output, /^expected_commit=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa$/m);
  assert.match(output, /^gate_status=mission_209_activation_disabled$/m);
  assert.doesNotMatch(output, /execute=true/);
  assert.doesNotMatch(output, /runtime_enabled=true/);

  const summary = formatDefaultBranchGateSummary(result);
  assert.match(summary, /DISABLED/);
  assert.match(summary, /Execute: false/);
  assert.match(summary, /Runtime enabled: false/);
  assert.match(summary, /Activation is disabled in Mission 209/);
  assert.match(summary, /No worker, scheduler, D1 or runtime call was made/);
});

test("M209 default-branch task-worker workflow gates both triggers and blocks downstream bypasses", () => {
  const text = readWorkflow("habitat-task-worker.yml");
  const executable = stripComments(text);
  assert.deepEqual(jobNames(text), ["gate", "worker"]);
  const gate = jobBlock(text, "gate");
  const worker = jobBlock(text, "worker");

  assert.match(text, /schedule:/);
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(executable, /workflow_call:/);
  assert.doesNotMatch(text, /^\s+uses:\s*\.\/\.github\/workflows/m);
  assert.doesNotMatch(text, /^\s+uses:\s*[^\s]*\.github\/workflows\/[^\s]*@/m);

  assert.match(gate, /mission-209-default-branch-gate\.mjs --kind task --github-output --summary/);
  assert.match(gate, /ref:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(gate, /persist-credentials:\s*false/);
  assert.match(gate, /git rev-parse HEAD/);
  assert.match(gate, /EXPECTED_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(gate, /GITHUB_REPOSITORY:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.match(gate, /GITHUB_REF:\s*\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(gate, /GITHUB_EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
  assert.match(gate, /HABITAT_STAGING_EXECUTION_ENABLED:/);
  assert.match(gate, /HABITAT_STAGING_OWNER_APPROVED:/);
  assert.match(gate, /HABITAT_STAGING_D1_DATABASE_ID:/);
  assert.match(gate, /HABITAT_D1_DATABASE_ID:/);
  assert.match(gate, /HABITAT_EXPECTED_STAGING_COMMIT:/);
  assert.doesNotMatch(gate, /habitat-worker\.mjs/);
  assert.doesNotMatch(gate, /worker-alert\.mjs/);
  assert.doesNotMatch(gate, /habitat-worker-preflight\.mjs/);
  assert.doesNotMatch(gate, /issues:\s*write/);

  assert.match(worker, /needs:\s*gate/);
  assert.match(worker, /^    if: needs\.gate\.outputs\.execute == 'true' && needs\.gate\.outputs\.authorization_satisfied == 'true'$/m);
  assert.match(worker, /ref:\s*staging\/integration/);
  assert.match(worker, /persist-credentials:\s*false/);
  assert.match(worker, /EXPECTED_COMMIT:\s*\$\{\{\s*needs\.gate\.outputs\.expected_commit\s*\}\}/);
  assert.match(worker, /git rev-parse HEAD/);
  assert.match(worker, /node scripts\/habitat-worker-preflight\.mjs/);
  assert.match(worker, /node scripts\/habitat-worker\.mjs/);
  assert.match(worker, /node scripts\/worker-alert\.mjs/);
  assert.match(worker, /issues:\s*write/);
  assert.match(worker, /if:\s*failure\(\)/);
  assert.doesNotMatch(text, /if:\s*always\(\)/);
  assert.doesNotMatch(worker, /!= 'false'/);
  assert.doesNotMatch(worker, /execute != /);

  assert.doesNotMatch(executable, /NEXUS_RUNTIME_ENABLED\s*[:=]\s*["']?(?:true|1|yes|on)\b/i);
  assert.doesNotMatch(executable, /HABITAT_STAGING_EXECUTION_ENABLED:\s*["']?true["']?/i);
  assert.doesNotMatch(executable, /HABITAT_STAGING_OWNER_APPROVED:\s*["']?true["']?/i);
});

test("M209 Nexus gate denies default, missing, invalid, implicit runtime and legacy autonomy", () => {
  assertDenied(evaluateNexusWorkerGate({}), "default");
  assertDenied(evaluateNexusWorkerGate(validEnv()), "missing nexus authorization");

  for (const key of [
    "HABITAT_STAGING_EXECUTION_ENABLED",
    "HABITAT_STAGING_OWNER_APPROVED",
    "NEXUS_SCHEDULER_EXECUTION_AUTHORIZED"
  ]) {
    for (const value of [undefined, "", " ", "true ", " true", "TRUE", "1", "yes", "on", "false", "garbage"]) {
      const env = validNexusEnv({ [key]: value });
      if (value === undefined) delete env[key];
      assertDenied(evaluateNexusWorkerGate(env), key + "=" + JSON.stringify(value));
    }
  }

  for (const overrides of [
    { HABITAT_ENVIRONMENT: "production" },
    { STAGING_BASE_URL: "https://habitat-prod.example.com" },
    { HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_ID },
    { HABITAT_D1_DATABASE_ID: STAGING_ID },
    { HABITAT_STAGING_D1_DATABASE_ID: "bad" },
    { HABITAT_D1_DATABASE_ID: "" },
    { HABITAT_EXPECTED_STAGING_COMMIT: "" },
    { HABITAT_EXPECTED_STAGING_COMMIT: "g".repeat(40) },
    { GITHUB_REPOSITORY: "wrong/repo" },
    { GITHUB_REF: "refs/heads/staging/integration" },
    { GITHUB_EVENT_NAME: "push" },
    { NEXUS_MANUAL_RUN_TICK: "true" }
  ]) {
    assertDenied(evaluateNexusWorkerGate(validNexusEnv(overrides)), JSON.stringify(overrides));
  }

  for (const value of ["true", "1", "yes", "on", "TRUE", " true", "garbage"]) {
    const result = evaluateNexusWorkerGate(validNexusEnv({ NEXUS_RUNTIME_ENABLED: value }));
    assertDenied(result, "NEXUS_RUNTIME_ENABLED=" + value);
    assert.ok(result.reasons.includes("runtime_enablement_implicit_rejected"));
  }

  const legacy = evaluateNexusWorkerGate(validNexusEnv({ HABITAT_STAGING_AUTONOMY_ENABLED: "true" }));
  assertDenied(legacy, "legacy autonomy");
  assert.ok(legacy.reasons.includes("legacy_autonomy_flag_rejected"));

  const legacyOnly = evaluateNexusWorkerGate({
    HABITAT_STAGING_AUTONOMY_ENABLED: "true",
    GITHUB_EVENT_NAME: "schedule"
  });
  assertDenied(legacyOnly, "legacy autonomy only");

  const manualMissingTick = evaluateNexusWorkerGate(validNexusEnv({
    GITHUB_EVENT_NAME: "workflow_dispatch",
    NEXUS_MANUAL_RUN_TICK: "false"
  }));
  assertDenied(manualMissingTick, "manual without run tick");
  assert.ok(manualMissingTick.reasons.includes("manual_run_tick_not_authorized"));
});

test("M209 Nexus gate keeps runtime disabled with exact authorization and safe output", () => {
  for (const overrides of [
    { GITHUB_EVENT_NAME: "schedule" },
    { GITHUB_EVENT_NAME: "workflow_dispatch", NEXUS_MANUAL_RUN_TICK: "true" },
    { GITHUB_EVENT_NAME: "schedule", NEXUS_RUNTIME_ENABLED: "false" }
  ]) {
    const result = evaluateNexusWorkerGate(validNexusEnv(overrides));
    assert.equal(result.authorizationSatisfied, true, JSON.stringify(result.reasons));
    assert.equal(result.status, "mission_209_activation_disabled");
    assert.equal(result.reasons[0], "mission_209_activation_disabled");
    assert.equal(result.execute, false);
    assert.equal(result.runtimeEnabled, false);
    assert.equal(result.activated, false);
    assert.equal(result.activationBlocked, true);
    assert.equal(result.expectedCommit, COMMIT);
    assert.equal(JSON.stringify(result).includes(STAGING_ID), false);
    assert.equal(JSON.stringify(result).includes(PRODUCTION_ID), false);
    assertDenied(result, JSON.stringify(overrides));
  }

  const dir = mkdtempSync(path.join(tmpdir(), "m209-nexus-gate-"));
  const out = path.join(dir, "github-output.txt");
  writeFileSync(out, "");
  writeDefaultBranchGateOutputs(evaluateNexusWorkerGate(validNexusEnv()), out);
  const output = readFileSync(out, "utf8");
  assert.match(output, /^execute=false$/m);
  assert.match(output, /^runtime_enabled=false$/m);
  assert.match(output, /^authorization_satisfied=true$/m);
  assert.doesNotMatch(output, /execute=true/);
  assert.doesNotMatch(output, /runtime_enabled=true/);
});

test("M209 Nexus worker workflow removes runtime true and gates every execution-capable job", () => {
  const text = readWorkflow("habitat-staging-nexus-worker.yml");
  const executable = stripComments(text);
  assert.deepEqual(jobNames(text), ["gate", "tick"]);
  const gate = jobBlock(text, "gate");
  const tick = jobBlock(text, "tick");

  assert.match(text, /schedule:/);
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(executable, /workflow_call:/);
  assert.doesNotMatch(text, /^\s+uses:\s*\.\/\.github\/workflows/m);
  assert.doesNotMatch(text, /^\s+uses:\s*[^\s]*\.github\/workflows\/[^\s]*@/m);

  assert.match(gate, /mission-209-default-branch-gate\.mjs --kind nexus --github-output --summary/);
  assert.match(gate, /ref:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(gate, /persist-credentials:\s*false/);
  assert.match(gate, /EXPECTED_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/);
  assert.match(gate, /git rev-parse HEAD/);
  assert.match(gate, /GITHUB_REPOSITORY:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.match(gate, /GITHUB_REF:\s*\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(gate, /GITHUB_EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
  assert.match(gate, /NEXUS_SCHEDULER_EXECUTION_AUTHORIZED:/);
  assert.match(gate, /NEXUS_MANUAL_RUN_TICK:/);
  assert.match(gate, /Preserve read-only gate diagnostics/);
  assert.doesNotMatch(gate, /NEXUS_RUNTIME_ENABLED/);
  assert.doesNotMatch(gate, /nexus-tick\.mjs/);
  assert.doesNotMatch(gate, /curl\s/);

  assert.match(tick, /needs:\s*gate/);
  assert.match(tick, /^    if: needs\.gate\.outputs\.execute == 'true' && needs\.gate\.outputs\.authorization_satisfied == 'true' && needs\.gate\.outputs\.runtime_enabled == 'true'$/m);
  assert.match(tick, /NEXUS_RUNTIME_ENABLED:\s*"false"/);
  assert.ok((tick.match(/NEXUS_RUNTIME_ENABLED:\s*"false"/g) || []).length >= 2);
  assert.match(tick, /ref:\s*\$\{\{\s*vars\.HABITAT_EXPECTED_STAGING_COMMIT\s*\}\}/);
  assert.match(tick, /git rev-parse HEAD/);
  assert.match(tick, /node scripts\/nexus-tick\.mjs/);
  assert.match(tick, /STAGING_SERVICE_URL:\s*"https:\/\/habitat-staging-e3ie\.onrender\.com"/);
  assert.doesNotMatch(tick, /HABITAT_STAGING_D1_DATABASE_ID:\s*\$\{\{\s*vars\.HABITAT_D1_DATABASE_ID/);

  assert.doesNotMatch(executable, /HABITAT_STAGING_AUTONOMY_ENABLED/);
  assert.doesNotMatch(executable, /NEXUS_RUNTIME_ENABLED\s*[:=]\s*["']?(?:true|1|yes|on)\b/i);
  assert.doesNotMatch(executable, /NEXUS_RUNTIME_ENABLED\s*=\s*true/i);
  assert.doesNotMatch(executable, /secrets\.HABITAT_BASE_URL/);
  assert.doesNotMatch(executable, /habitat-1-szzd/);
});

test("M209 no workflow or script assigns a truthy NEXUS_RUNTIME_ENABLED value", () => {
  const files = [
    ...readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml")).map((name) => path.join(WORKFLOWS, name)),
    ...readdirSync(path.join(ROOT, "scripts")).filter((name) => name.endsWith(".mjs")).map((name) => path.join(ROOT, "scripts", name))
  ];
  for (const file of files) {
    const code = stripComments(readFileSync(file, "utf8"));
    assert.doesNotMatch(
      code,
      /NEXUS_RUNTIME_ENABLED\s*[:=]\s*["']?(?:true|1|yes|on)\b/i,
      path.relative(ROOT, file)
    );
  }
});

test("M209 gate module and CLI fail closed without network or runtime side effects", () => {
  const source = readFileSync(path.join(ROOT, "scripts", "mission-209-default-branch-gate.mjs"), "utf8");
  const code = stripComments(source);
  assert.doesNotMatch(code, /\bfetch\s*\(/);
  assert.doesNotMatch(code, /node:child_process/);
  assert.doesNotMatch(code, /node:net/);
  assert.doesNotMatch(code, /node:http/);
  assert.doesNotMatch(code, /api\.cloudflare\.com/);
  assert.doesNotMatch(code, /wrangler/);
  assert.match(code, /const execute = false;/);
  assert.match(code, /const runtimeEnabled = false;/);

  const script = path.join(ROOT, "scripts", "mission-209-default-branch-gate.mjs");
  const invalid = spawnSync(process.execPath, [script, "--kind", "unknown"], { encoding: "utf8" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stdout, /"execute": false/);
  assert.doesNotMatch(invalid.stdout, /"execute": true/);

  const dir = mkdtempSync(path.join(tmpdir(), "m209-cli-"));
  const out = path.join(dir, "github-output.txt");
  const summary = path.join(dir, "summary.md");
  writeFileSync(out, "");
  writeFileSync(summary, "");
  const env = {
    ...validNexusEnv(),
    GITHUB_OUTPUT: out,
    GITHUB_STEP_SUMMARY: summary
  };
  const output = execFileSync(process.execPath, [script, "--kind", "nexus", "--github-output", "--summary"], {
    env,
    encoding: "utf8"
  });
  assert.match(output, /"execute": false/);
  assert.match(output, /"runtimeEnabled": false/);
  assert.match(readFileSync(out, "utf8"), /^execute=false$/m);
  assert.match(readFileSync(out, "utf8"), /^runtime_enabled=false$/m);
  assert.match(readFileSync(summary, "utf8"), /DISABLED/);
});
