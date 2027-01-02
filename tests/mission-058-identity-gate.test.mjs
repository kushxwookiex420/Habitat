import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ACK_WORKFLOW = readFileSync(path.join(ROOT, ".github", "workflows", "staging-scheduler-overrun-ack-only.yml"), "utf8");
const NEXUS_WORKFLOW = readFileSync(path.join(ROOT, ".github", "workflows", "nexus-free-d1-scheduler.yml"), "utf8");

const PINNED_BASE_URL = "https://habitat-staging-e3ie.onrender.com";
const PINNED_ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const PINNED_STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PINNED_PROD_DB = "3a906029-bc64-4e2a-b648-163e34a2d502";
const EXPECTED_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PINNED_D1_URL = `https://api.cloudflare.com/client/v4/accounts/${PINNED_ACCOUNT}/d1/database/${PINNED_STAGING_DB}/query`;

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

const PREFLIGHT_STEP = "Verify owner intent, staging identity and non-production D1";
const ACK_STEP = "Sign and persist acknowledgement only (never tick)";
const NEXUS_GATE_STEP = "Check explicit execution gate and required secrets";
const preflightScript = extractRunBlock(ACK_WORKFLOW, PREFLIGHT_STEP);
const ackScript = extractRunBlock(ACK_WORKFLOW, ACK_STEP);
const nexusGateScript = extractRunBlock(NEXUS_WORKFLOW, NEXUS_GATE_STEP);

const CURL_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "\${STUB_CURL_LOG}"
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -X) shift 2 ;;
    -H|--data|--data-binary|--max-time) shift 2 ;;
    -w) shift 2 ;;
    -sS|-s|-S) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "\${url}" in
  */system/status)
    if [ -n "\${out}" ]; then cp "\${STUB_STATUS_FILE}" "\${out}"; fi
    printf '%s' "\${STUB_STATUS_CODE:-200}"
    exit 0
    ;;
  https://api.cloudflare.com/client/v4/accounts/*/d1/database/*/query)
    printf '%s' "\${STUB_D1_BODY}"
    exit 0
    ;;
  *)
    printf '{"ok":false,"unexpected":"%s"}' "\${url}"
    exit 0
    ;;
esac
`;

const STATUS_OK = {
  ok: true,
  secretsExposed: false,
  commit: EXPECTED_COMMIT,
  components: {
    environment: {
      name: "staging",
      marked: true,
      databaseGuardActive: true,
      productionDatabaseRefused: false
    }
  }
};

const D1_OK = {
  success: true,
  result: [{ results: [{ scheduler_row_at: "2027-01-02T00:00:00.000Z", revision: 7 }] }]
};

const VALID_PREFLIGHT_ENV = {
  INPUT_CONFIRM: "acknowledge",
  HABITAT_BASE_URL: PINNED_BASE_URL,
  EXPECTED_STAGING_COMMIT: EXPECTED_COMMIT,
  HABITAT_AX_COMMAND_TOKEN: "stub-command-token",
  CF_ACCOUNT: PINNED_ACCOUNT,
  CF_TOKEN: "stub-cf-token",
  STAGING_DB: PINNED_STAGING_DB,
  PROD_DB: PINNED_PROD_DB
};

function runWithStubs(script, envOverrides = {}, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "m058-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "curl"), CURL_STUB, { mode: 0o755 });
    const statusFile = path.join(dir, "status.json");
    const statusBody = options.statusBody !== undefined ? options.statusBody : JSON.stringify(STATUS_OK);
    writeFileSync(statusFile, statusBody);
    const logFile = path.join(dir, "curl.log");
    writeFileSync(logFile, "");
    const scriptFile = path.join(dir, "script.sh");
    writeFileSync(scriptFile, options.composeAck ? `${script}\n${ackScript}\n` : script);
    const outputFile = path.join(dir, "github-output.txt");
    const summaryFile = path.join(dir, "github-summary.md");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");
    const result = spawnSync("bash", [scriptFile], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        HOME: dir,
        PATH: `${bin}:${process.env.PATH}`,
        STUB_CURL_LOG: logFile,
        STUB_STATUS_FILE: statusFile,
        STUB_STATUS_CODE: options.statusCode !== undefined ? String(options.statusCode) : "200",
        STUB_D1_BODY: options.d1Body !== undefined ? options.d1Body : JSON.stringify(D1_OK),
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        ...envOverrides
      }
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      log: readFileSync(logFile, "utf8"),
      githubOutput: readFileSync(outputFile, "utf8")
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("M058-I01 ack-only preflight compares configured identity to immutable approved constants", () => {
  for (const constant of [PINNED_BASE_URL, PINNED_ACCOUNT, PINNED_STAGING_DB, PINNED_PROD_DB]) {
    assert.ok(preflightScript.includes(constant), "preflight pins constant: " + constant);
  }
  assert.match(preflightScript, /PINNED_STAGING_CLOUDFLARE_ACCOUNT_ID="e43f2644d05e76ecbcf537d67480d607"/);
  assert.match(preflightScript, /PINNED_STAGING_D1_DATABASE_ID="0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.match(preflightScript, /PINNED_PRODUCTION_D1_DATABASE_ID="3a906029-bc64-4e2a-b648-163e34a2d502"/);
  assert.match(preflightScript, /\[ "\$\{HABITAT_BASE_URL:-\}" = "\$\{PINNED_STAGING_BASE_URL\}" \]/);
  assert.match(preflightScript, /\[ "\$\{CF_ACCOUNT:-\}" = "\$\{PINNED_STAGING_CLOUDFLARE_ACCOUNT_ID\}" \]/);
  assert.match(preflightScript, /\[ "\$\{STAGING_DB:-\}" = "\$\{PINNED_STAGING_D1_DATABASE_ID\}" \]/);
  assert.match(preflightScript, /\[ "\$\{PROD_DB:-\}" = "\$\{PINNED_PRODUCTION_D1_DATABASE_ID\}" \]/);
  assert.match(preflightScript, /\[ "\$\{PINNED_STAGING_D1_DATABASE_ID\}" != "\$\{PINNED_PRODUCTION_D1_DATABASE_ID\}" \]/);
  assert.ok(preflightScript.includes(`/accounts/\${PINNED_STAGING_CLOUDFLARE_ACCOUNT_ID}/d1/database/\${PINNED_STAGING_D1_DATABASE_ID}/query`));
  assert.equal(preflightScript.includes("/accounts/${CF_ACCOUNT}/"), false, "D1 URL never uses configurable account");
  assert.equal(preflightScript.includes("/d1/database/${db}/"), false, "D1 URL never uses configurable database");
  assert.match(preflightScript, /\.commit == \$expected/);
  assert.match(preflightScript, /\.components\.environment\.name == "staging"/);
  assert.match(preflightScript, /\.components\.environment\.marked == true/);
  assert.match(preflightScript, /\.components\.environment\.databaseGuardActive == true/);
  assert.match(preflightScript, /\.components\.environment\.productionDatabaseRefused == false/);
  assert.match(ackScript, /\[ "\$\{HABITAT_BASE_URL:-\}" = "\$\{PINNED_STAGING_BASE_URL\}" \]/);
  assert.match(ackScript, /base="\$\{PINNED_STAGING_BASE_URL\}"/);
});

test("M058-I02 correct staging identity passes and queries only the pinned staging account and database", () => {
  const result = runWithStubs(preflightScript, VALID_PREFLIGHT_ENV);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(result.log.includes(`${PINNED_BASE_URL}/system/status`), "checks pinned staging status");
  assert.ok(result.log.includes(PINNED_D1_URL), "reads pinned staging D1 target");
  assert.equal(result.log.includes("/ax/command/scheduler/overrun/acknowledge"), false, "preflight never acknowledges");
  assert.equal(result.log.includes("/ax/command/scheduler/tick"), false, "preflight never ticks");
  assert.match(result.stdout, /Staging identity, production guard and non-production D1 row verified/);
});

test("M058-I03 wrong, missing or malformed identity fails closed before any network call or acknowledgement", () => {
  const cases = [
    ["wrong Cloudflare account", { CF_ACCOUNT: "c7bcf5a3d0000000000000000000000000" }],
    ["wrong staging database", { STAGING_DB: "11111111-1111-4111-8111-111111111111" }],
    ["production database used as staging", { STAGING_DB: PINNED_PROD_DB }],
    ["wrong production guard", { PROD_DB: "22222222-2222-4222-8222-222222222222" }],
    ["missing account", { CF_ACCOUNT: "" }],
    ["missing staging database", { STAGING_DB: "" }],
    ["missing production guard", { PROD_DB: "" }],
    ["missing service URL", { HABITAT_BASE_URL: "" }],
    ["production host URL", { HABITAT_BASE_URL: "https://habitat-1.onrender.com" }],
    ["trailing slash URL", { HABITAT_BASE_URL: PINNED_BASE_URL + "/" }],
    ["malformed account whitespace", { CF_ACCOUNT: " " + PINNED_ACCOUNT }],
    ["malformed staging database uppercase", { STAGING_DB: PINNED_STAGING_DB.toUpperCase() }],
    ["malformed production guard whitespace", { PROD_DB: PINNED_PROD_DB + " " }],
    ["short commit", { EXPECTED_STAGING_COMMIT: "abc123" }],
    ["uppercase commit", { EXPECTED_STAGING_COMMIT: EXPECTED_COMMIT.toUpperCase() }],
    ["missing commit", { EXPECTED_STAGING_COMMIT: "" }],
    ["missing command token", { HABITAT_AX_COMMAND_TOKEN: "" }],
    ["missing D1 token", { CF_TOKEN: "" }],
    ["wrong confirmation", { INPUT_CONFIRM: "tick" }],
    ["empty confirmation", { INPUT_CONFIRM: "" }]
  ];
  for (const [label, override] of cases) {
    const result = runWithStubs(preflightScript, { ...VALID_PREFLIGHT_ENV, ...override }, { composeAck: true });
    assert.notEqual(result.status, 0, label + " must fail");
    assert.equal(result.log.trim(), "", label + " must stop before any curl call");
    assert.equal(result.log.includes("/overrun/acknowledge"), false, label + " must not acknowledge");
    assert.equal(result.log.includes("/scheduler/status"), false, label + " must not read acknowledgement state");
  }
});

test("M058-I04 live staging environment or deployed commit mismatch rejects before D1 read and never acknowledges", () => {
  const statusCases = [
    ["HTTP failure", { statusCode: 500 }],
    ["malformed JSON", { statusBody: "not-json" }],
    ["wrong commit", { statusBody: JSON.stringify({ ...STATUS_OK, commit: "f".repeat(40) }) }],
    ["production environment", { statusBody: JSON.stringify({ ...STATUS_OK, components: { environment: { ...STATUS_OK.components.environment, name: "production" } } }) }],
    ["staging marker missing", { statusBody: JSON.stringify({ ...STATUS_OK, components: { environment: { ...STATUS_OK.components.environment, marked: false } } }) }],
    ["database guard inactive", { statusBody: JSON.stringify({ ...STATUS_OK, components: { environment: { ...STATUS_OK.components.environment, databaseGuardActive: false } } }) }],
    ["production not refused", { statusBody: JSON.stringify({ ...STATUS_OK, components: { environment: { ...STATUS_OK.components.environment, productionDatabaseRefused: true } } }) }]
  ];
  for (const [label, options] of statusCases) {
    const result = runWithStubs(preflightScript, VALID_PREFLIGHT_ENV, { ...options, composeAck: true });
    assert.notEqual(result.status, 0, label + " must fail");
    assert.ok(result.log.includes(`${PINNED_BASE_URL}/system/status`), label + " reads staging status");
    assert.equal(result.log.includes("api.cloudflare.com"), false, label + " must not query D1 after status mismatch");
    assert.equal(result.log.includes("/overrun/acknowledge"), false, label + " must not acknowledge");
  }
});

test("M058-I05 failed or malformed staging D1 read rejects and never acknowledges", () => {
  for (const d1Body of [
    JSON.stringify({ success: false }),
    JSON.stringify({ success: true, result: [{ results: [{}] }] }),
    "not-json"
  ]) {
    const result = runWithStubs(preflightScript, VALID_PREFLIGHT_ENV, { d1Body, composeAck: true });
    assert.notEqual(result.status, 0, "D1 failure must fail: " + d1Body);
    assert.ok(result.log.includes(PINNED_D1_URL), "only pinned staging D1 target was queried");
    assert.equal(result.log.includes("/overrun/acknowledge"), false, "no acknowledgement after D1 failure");
    assert.equal(result.log.includes("/ax/command/scheduler/tick"), false, "no tick after D1 failure");
  }
});

test("M058-I06 ack-only workflow never invokes a scheduler tick, mission, deployment or Nexus", () => {
  assert.equal(ACK_WORKFLOW.includes("/ax/command/scheduler/tick"), false);
  assert.equal(ACK_WORKFLOW.includes("/ax/missions"), false);
  assert.equal(ACK_WORKFLOW.includes("staging-first-mission"), false);
  assert.equal(ACK_WORKFLOW.includes("NEXUS_RUNTIME_ENABLED"), false);
  assert.equal(ACK_WORKFLOW.includes("render.com/deploy"), false);
  assert.equal(ACK_WORKFLOW.split('-X POST "${base}/ax/command/scheduler/overrun/acknowledge"').length - 1, 1);
  assert.match(ACK_WORKFLOW, /workflow_dispatch:/);
  assert.equal(/^\s{2}(push|schedule|pull_request|workflow_run|repository_dispatch):/m.test(ACK_WORKFLOW), false);
});

test("M058-I07 NEXUS recovery workflow pins the same immutable staging identity and checks live staging identity", () => {
  for (const constant of [PINNED_BASE_URL, PINNED_ACCOUNT, PINNED_STAGING_DB, PINNED_PROD_DB]) {
    assert.ok(nexusGateScript.includes(constant), "NEXUS gate pins constant: " + constant);
  }
  assert.match(nexusGateScript, /\[ "\$\{HABITAT_BASE_URL:-\}" = "\$\{PINNED_STAGING_BASE_URL\}" \]/);
  assert.match(nexusGateScript, /\[ "\$\{CLOUDFLARE_ACCOUNT_ID:-\}" = "\$\{PINNED_STAGING_CLOUDFLARE_ACCOUNT_ID\}" \]/);
  assert.match(nexusGateScript, /\[ "\$\{HABITAT_D1_DATABASE_ID:-\}" = "\$\{PINNED_STAGING_D1_DATABASE_ID\}" \]/);
  assert.match(nexusGateScript, /\[ "\$\{HABITAT_D1_DATABASE_ID:-\}" != "\$\{PINNED_PRODUCTION_D1_DATABASE_ID\}" \]/);
  assert.match(nexusGateScript, /\.components\.environment\.name == "staging"/);
  assert.match(nexusGateScript, /\.components\.environment\.databaseGuardActive == true/);
  assert.match(nexusGateScript, /\.components\.environment\.productionDatabaseRefused == false/);
  assert.ok(NEXUS_WORKFLOW.includes('HABITAT_PRODUCTION_D1_DATABASE_ID: "' + PINNED_PROD_DB + '"'));
  assert.match(NEXUS_WORKFLOW, /ref: \$\{\{ vars\.HABITAT_EXPECTED_STAGING_COMMIT \}\}/);
  assert.match(NEXUS_WORKFLOW, /git rev-parse HEAD/);
  assert.match(NEXUS_WORKFLOW, /\[ "\$\{actual\}" = "\$\{EXPECTED_STAGING_COMMIT\}" \]/);
});

function validNexusEnv(overrides = {}) {
  return {
    EVENT_NAME: "workflow_dispatch",
    MANUAL_RUN_TICK: "true",
    SCHEDULER_ENABLED: "false",
    HABITAT_BASE_URL: PINNED_BASE_URL,
    EXPECTED_STAGING_COMMIT: EXPECTED_COMMIT,
    AX_SCHEDULER_TOKEN: "stub-scheduler-token",
    CLOUDFLARE_ACCOUNT_ID: PINNED_ACCOUNT,
    HABITAT_D1_DATABASE_ID: PINNED_STAGING_DB,
    HABITAT_D1_API_TOKEN: "stub-d1-token",
    ...overrides
  };
}

test("M058-I08 NEXUS recovery gate rejects wrong identity and accepts only the pinned staging identity", () => {
  const accepted = runWithStubs(nexusGateScript, validNexusEnv());
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.match(accepted.githubOutput, /execute=true/);
  assert.ok(accepted.log.includes(`${PINNED_BASE_URL}/system/status`));

  const rejected = [
    ["wrong account", { CLOUDFLARE_ACCOUNT_ID: "c7bcf5a3d0000000000000000000000000" }],
    ["wrong staging database", { HABITAT_D1_DATABASE_ID: "11111111-1111-4111-8111-111111111111" }],
    ["production database", { HABITAT_D1_DATABASE_ID: PINNED_PROD_DB }],
    ["missing account", { CLOUDFLARE_ACCOUNT_ID: "" }],
    ["missing staging database", { HABITAT_D1_DATABASE_ID: "" }],
    ["missing service URL", { HABITAT_BASE_URL: "" }],
    ["production host URL", { HABITAT_BASE_URL: "https://habitat-1.onrender.com" }],
    ["malformed database whitespace", { HABITAT_D1_DATABASE_ID: " " + PINNED_STAGING_DB }],
    ["short commit", { EXPECTED_STAGING_COMMIT: "abc123" }],
    ["missing commit", { EXPECTED_STAGING_COMMIT: "" }],
    ["missing scheduler token", { AX_SCHEDULER_TOKEN: "" }],
    ["missing D1 token", { HABITAT_D1_API_TOKEN: "" }]
  ];
  for (const [label, override] of rejected) {
    const result = runWithStubs(nexusGateScript, validNexusEnv(override));
    assert.equal(result.status, 3, label + " must fail closed");
    assert.equal(result.githubOutput.includes("execute=true"), false, label + " must not enable execution");
    assert.equal(result.log.trim(), "", label + " must stop before any network call");
  }

  for (const [label, options] of [
    ["wrong deployed commit", { statusBody: JSON.stringify({ ...STATUS_OK, commit: "f".repeat(40) }) }],
    ["production environment", { statusBody: JSON.stringify({ ...STATUS_OK, components: { environment: { ...STATUS_OK.components.environment, name: "production" } } }) }],
    ["status HTTP failure", { statusCode: 503 }],
    ["malformed status JSON", { statusBody: "not-json" }]
  ]) {
    const result = runWithStubs(nexusGateScript, validNexusEnv(), options);
    assert.equal(result.status, 3, label + " must fail closed");
    assert.equal(result.githubOutput.includes("execute=true"), false, label + " must not enable execution");
  }
});

test("M058-I09 corrected workflow shell blocks pass bash syntax check", () => {
  for (const [label, script] of [
    [PREFLIGHT_STEP, preflightScript],
    [ACK_STEP, ackScript],
    [NEXUS_GATE_STEP, nexusGateScript]
  ]) {
    const syntax = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    if (syntax.error?.code === "ENOENT") continue;
    assert.equal(syntax.status, 0, label + " shell syntax: " + syntax.stderr);
  }
});
