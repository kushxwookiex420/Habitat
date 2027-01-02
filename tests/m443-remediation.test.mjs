import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createOwnerAttestation,
  ownerVerifierFromEnv,
  OWNER_ATTESTATION_KEYS_ENV,
  OWNER_ATTESTATION_REVOKED_ENV
} from "../ax-owner-attestation.mjs";
import { runOwnerAckSign } from "../scripts/owner-ack-sign.mjs";
import { runD1StagingVerification } from "../scripts/d1-staging-verify.mjs";
import { runStagingMigration } from "../scripts/staging-migrate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY_OLD = "m443-test-old-owner-key-0123456789-abcdef";
const KEY_NEW = "m443-test-new-owner-key-0123456789-abcdef";
const FIXED_NOW = Date.parse("2026-12-27T12:00:00.000Z");
const STAGING = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const TOKEN = "m443-fake-d1-token-not-a-credential";
const RUN_ID = "tick_previous_overrun";

function statusDoc(nowMs = FIXED_NOW, durationMs = 90_000) {
  const startedAt = new Date(nowMs - 120_000).toISOString();
  const finishedAt = new Date(Date.parse(startedAt) + durationMs).toISOString();
  return { ok: true, maxTickDurationMs: 60_000, lastRun: { runId: RUN_ID, startedAt, finishedAt, outcome: "ok" } };
}

function capture() {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    writeStdout(text) { out.stdout += text; },
    writeStderr(text) { out.stderr += text; }
  };
}

function runCli(args, env, { stdin = null } = {}) {
  const io = capture();
  const result = runOwnerAckSign({
    argv: args,
    env,
    now: () => FIXED_NOW,
    readStdin: () => (stdin === null ? "" : stdin),
    writeStdout: io.writeStdout,
    writeStderr: io.writeStderr
  });
  return { result, ...io.out };
}

function keyringEnv(entries) {
  return { [OWNER_ATTESTATION_KEYS_ENV]: JSON.stringify(entries) };
}

function extractRunBlock(workflow, stepName) {
  const start = workflow.indexOf("- name: " + stepName);
  assert.notEqual(start, -1, "workflow step exists: " + stepName);
  const rest = workflow.slice(start);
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

test("M443-F01 staging tick workflow sends a signed owner proof to the acknowledgement-only route, then a separate tick", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "staging-scheduler-tick.yml"), "utf8");
  assert.match(workflow, /node scripts\/owner-ack-sign\.mjs --status "\$\{status_file\}" --device-id "\$\{HABITAT_OWNER_DEVICE_ID\}"/);
  assert.ok(workflow.includes('if [ "${ACK_OVERRUN}" = "true" ]; then'), "acknowledgement branch exists");
  assert.ok(workflow.includes('owner_headers=(-H "x-owner-device-id: ${HABITAT_OWNER_DEVICE_ID}" -H "x-owner-device-token: ${HABITAT_OWNER_DEVICE_TOKEN}")'));
  assert.ok(workflow.includes('"${owner_headers[@]}" \\'), "acknowledgement request includes owner device headers");
  assert.equal((workflow.match(/-X POST "\$\{base\}\/ax\/command\/scheduler\/overrun\/acknowledge"/g) || []).length, 1, "exactly one acknowledgement-only POST");
  assert.equal((workflow.match(/-X POST "\$\{base\}\/ax\/command\/scheduler\/tick"/g) || []).length, 1, "still exactly one tick POST");
  assert.match(workflow, /\.ok == true and \.acknowledged == true and \.ran == false/, "the acknowledgement response must prove no execution");
  assert.match(workflow, /no tick was sent/, "a failed acknowledgement stops before the tick");
  assert.match(workflow, /body="\$\(jq -nc --arg trigger github-actions-manual '\{trigger:\$trigger\}'\)"/, "the tick body never carries an acknowledgement flag");
  assert.equal(workflow.includes('acknowledgeOverrun'), true, "only the local signing helper output may contain acknowledgeOverrun");
  const tickBodyIndex = workflow.indexOf('body="$(jq -nc --arg trigger github-actions-manual');
  const tickPostIndex = workflow.indexOf('-X POST "${base}/ax/command/scheduler/tick"');
  assert.ok(tickBodyIndex > 0 && tickPostIndex > tickBodyIndex, "tick body is built independently of any acknowledgement proof");
  assert.ok(workflow.includes("HABITAT_OWNER_DEVICE_ID: ${{ vars.HABITAT_OWNER_DEVICE_ID }}"));
  assert.ok(workflow.includes("HABITAT_OWNER_DEVICE_TOKEN: ${{ secrets.HABITAT_OWNER_DEVICE_TOKEN }}"));
  assert.ok(workflow.includes("HABITAT_OWNER_ATTESTATION_KEY: ${{ secrets.HABITAT_OWNER_ATTESTATION_KEY }}"));
  assert.ok(workflow.includes("HABITAT_OWNER_ATTESTATION_KEYS: ${{ secrets.HABITAT_OWNER_ATTESTATION_KEYS }}"));
  assert.ok(workflow.includes("HABITAT_AX_BRIDGE_TOKEN: ${{ secrets.HABITAT_AX_BRIDGE_TOKEN }}"));
  assert.match(workflow, /the Ax command token cannot approve an overrun acknowledgement/);
  assert.match(workflow, /\/ax\/command\/scheduler\/status/);
  assert.equal(workflow.includes('echo "${HABITAT_OWNER_DEVICE_TOKEN'), false, "owner device token is never echoed");
  assert.equal(workflow.includes('echo "${HABITAT_OWNER_ATTESTATION_KEY'), false, "owner signing key is never echoed");
});

test("M443-F01 workflow shell blocks pass bash syntax check", () => {
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "staging-scheduler-tick.yml"), "utf8");
  for (const step of ["Check staging target, mode and credential", "One scheduler tick"]) {
    const script = extractRunBlock(workflow, step);
    const syntax = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    if (syntax.error?.code === "ENOENT") continue;
    assert.equal(syntax.status, 0, step + " shell syntax: " + syntax.stderr);
  }
});

test("M443-F02 keyring status validation accepts only explicit active signing keys", () => {
  // Active + retired: retired keeps verification, active signs.
  const rotated = ownerVerifierFromEnv({ env: keyringEnv([
    { keyId: "owner-old", secret: KEY_OLD, status: "retired" },
    { keyId: "owner-new", secret: KEY_NEW, status: "active" }
  ]), now: () => FIXED_NOW });
  assert.ok(rotated);
  assert.equal(rotated.rotation().activeKeyId, "owner-new");
  assert.equal(rotated.sign({ operation: "memory.put", project: "habitat", key: "k", kind: "verified_fact", statement: "s", tags: [], confidence: null }).attestation.keyId, "owner-new");

  // Active + revoked: the revoked key cannot sign or verify; the active key signs.
  const withRevoked = ownerVerifierFromEnv({ env: keyringEnv([
    { keyId: "owner-old", secret: KEY_OLD, status: "revoked" },
    { keyId: "owner-new", secret: KEY_NEW, status: "active" }
  ]), now: () => FIXED_NOW });
  assert.ok(withRevoked);
  assert.equal(withRevoked.rotation().activeKeyId, "owner-new");
  const oldSigner = createOwnerAttestation({ keyId: "owner-old", secret: KEY_OLD, now: () => FIXED_NOW });
  const fields = { operation: "memory.put", project: "habitat", key: "k", kind: "verified_fact", statement: "s", tags: [], confidence: null };
  const oldAttestation = oldSigner.sign(fields).attestation;
  assert.equal(withRevoked.verify(fields, oldAttestation).code, "owner_attestation_key_revoked");

  // Status states that must not yield a signing verifier.
  const refused = [
    ["revoked only", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: "revoked" }])],
    ["retired only", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: "retired" }])],
    ["unknown status", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: "enabled" }])],
    ["wrong case status", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: "ACTIVE" }])],
    ["empty status", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: "" }])],
    ["missing status", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW }])],
    ["two active", keyringEnv([{ keyId: "a", secret: KEY_OLD, status: "active" }, { keyId: "b", secret: KEY_NEW, status: "active" }])],
    ["no active with retired", keyringEnv([{ keyId: "a", secret: KEY_OLD, status: "retired" }, { keyId: "b", secret: KEY_NEW, status: "retired" }])],
    ["malformed JSON", { [OWNER_ATTESTATION_KEYS_ENV]: "{not json" }],
    ["not an array", { [OWNER_ATTESTATION_KEYS_ENV]: JSON.stringify({ keyId: "a", secret: KEY_NEW, status: "active" }) }],
    ["empty array", keyringEnv([])],
    ["null entry", { [OWNER_ATTESTATION_KEYS_ENV]: JSON.stringify([null]) }],
    ["array entry", { [OWNER_ATTESTATION_KEYS_ENV]: JSON.stringify([[]]) }],
    ["missing keyId", keyringEnv([{ secret: KEY_NEW, status: "active" }])],
    ["non-string keyId", keyringEnv([{ keyId: 7, secret: KEY_NEW, status: "active" }])],
    ["missing secret", keyringEnv([{ keyId: "owner-1", status: "active" }])],
    ["short secret", keyringEnv([{ keyId: "owner-1", secret: "short", status: "active" }])],
    ["non-string secret", keyringEnv([{ keyId: "owner-1", secret: 7, status: "active" }])],
    ["non-string status", keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: 1 }])],
    ["duplicate key ids", keyringEnv([{ keyId: "a", secret: KEY_OLD, status: "active" }, { keyId: " a ", secret: KEY_NEW, status: "retired" }])],
    ["missing key", {}],
    ["missing key with empty keyring", { [OWNER_ATTESTATION_KEYS_ENV]: "   " }]
  ];
  for (const [label, env] of refused) {
    assert.equal(ownerVerifierFromEnv({ env, now: () => FIXED_NOW }), null, label);
  }

  // Environment revocation of the only active key fails closed.
  const revokedActive = ownerVerifierFromEnv({
    env: {
      [OWNER_ATTESTATION_KEYS_ENV]: JSON.stringify([{ keyId: "owner-1", secret: KEY_NEW, status: "active" }]),
      [OWNER_ATTESTATION_REVOKED_ENV]: "owner-1"
    },
    now: () => FIXED_NOW
  });
  assert.equal(revokedActive, null, "a revoked active key cannot sign");

  // CLI refuses revoked-only and signs with active + revoked keyring.
  const refusedCli = runCli(["--status", "-", "--device-id", "owner-phone"], keyringEnv([{ keyId: "owner-1", secret: KEY_NEW, status: "revoked" }]), {
    stdin: JSON.stringify(statusDoc())
  });
  assert.equal(refusedCli.result.ok, false);
  assert.equal(refusedCli.result.exitCode, 2);
  assert.equal(refusedCli.result.code, "owner_attestation_not_configured");
  assert.equal(refusedCli.stdout, "");
  const acceptedCli = runCli(["--status", "-", "--device-id", "owner-phone"], keyringEnv([
    { keyId: "owner-old", secret: KEY_OLD, status: "revoked" },
    { keyId: "owner-new", secret: KEY_NEW, status: "active" }
  ]), { stdin: JSON.stringify(statusDoc()) });
  assert.equal(acceptedCli.result.ok, true, JSON.stringify(acceptedCli.result));
  assert.equal(acceptedCli.result.body.attestation.keyId, "owner-new");
});

test("M443-F03 CLI output is atomic and enforces 0600 on new and existing files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "m443-cli-out-"));
  const env = { HABITAT_OWNER_ATTESTATION_KEY: "m443-test-single-owner-key-0123456789" };
  try {
    const statusPath = path.join(dir, "status.json");
    writeFileSync(statusPath, JSON.stringify(statusDoc()), "utf8");

    const newPath = path.join(dir, "new.json");
    const created = runCli(["--status", statusPath, "--device-id", "owner-phone", "--out", newPath], env);
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    assert.equal(statSync(newPath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(newPath, "utf8")), created.result.body);

    const existingPath = path.join(dir, "existing.json");
    writeFileSync(existingPath, "old content", "utf8");
    chmodSync(existingPath, 0o644);
    assert.equal(statSync(existingPath).mode & 0o777, 0o644);
    const replaced = runCli(["--status", statusPath, "--device-id", "owner-phone", "--out", existingPath], env);
    assert.equal(replaced.result.ok, true, JSON.stringify(replaced.result));
    assert.equal(statSync(existingPath).mode & 0o777, 0o600, "existing target becomes 0600");
    assert.deepEqual(JSON.parse(readFileSync(existingPath, "utf8")), replaced.result.body);
    assert.notEqual(readFileSync(existingPath, "utf8"), "old content");
    assert.deepEqual(readdirSync(dir).sort(), ["existing.json", "new.json", "status.json"], "no temporary files remain");

    const targetIsDirectory = path.join(dir, "target-dir");
    // A directory target makes rename fail after the temporary file was created and fsynced.
    writeFileSync(path.join(dir, "sentinel.txt"), "keep", "utf8");
    const makeDir = spawnSync(process.execPath, ["-e", "require('fs').mkdirSync(process.argv[1])", targetIsDirectory], { encoding: "utf8" });
    assert.equal(makeDir.status, 0, makeDir.stderr);
    const failed = runCli(["--status", statusPath, "--device-id", "owner-phone", "--out", targetIsDirectory], env);
    assert.equal(failed.result.ok, false);
    assert.equal(failed.result.exitCode, 2);
    assert.equal(failed.result.code, "output_unwritable");
    assert.equal(failed.stdout, "");
    assert.deepEqual(readdirSync(dir).sort(), ["existing.json", "new.json", "sentinel.txt", "status.json", "target-dir"], "temporary file removed on failure");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M443-F04 staging verification logs and reports contain no database identifier", async () => {
  const source = readFileSync(path.join(ROOT, "scripts", "d1-staging-verify.mjs"), "utf8");
  assert.equal(source.includes("databaseId.slice(0, 8)"), false);
  const logs = [];
  const fakeFetch = async () => new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
  const env = {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_API_TOKEN: TOKEN,
    STAGING_D1_DATABASE_ID: STAGING,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION
  };
  await runD1StagingVerification({ env, fetchImpl: fakeFetch, mode: "verify", log: line => logs.push(String(line)) });
  assert.ok(logs.length > 0, "verification emits a progress line");
  const logText = logs.join("\n");
  for (const value of [STAGING, STAGING.slice(0, 8), PRODUCTION, PRODUCTION.slice(0, 8), ACCOUNT, ACCOUNT.slice(0, 8), TOKEN]) {
    assert.equal(logText.includes(value), false, "log omits " + value);
  }

  const migrationLogs = [];
  const report = await runStagingMigration({
    env: { ...env, STAGING_MIGRATE_FROM: "0036", STAGING_MIGRATE_EXPECT: "0036_ax_scheduler_overrun_ack_nonces.sql" },
    fetchImpl: async () => { throw new Error("synthetic offline D1"); },
    rootDir: ROOT,
    log: line => migrationLogs.push(String(line))
  });
  assert.equal(report.ok, false);
  assert.equal(report.code, "preflight_unavailable");
  const migrationLogText = migrationLogs.join("\n") + "\n" + JSON.stringify(report);
  for (const value of [STAGING, STAGING.slice(0, 8), PRODUCTION, PRODUCTION.slice(0, 8), ACCOUNT, ACCOUNT.slice(0, 8), TOKEN]) {
    assert.equal(migrationLogText.includes(value), false, "migration log/report omits " + value);
  }
});
