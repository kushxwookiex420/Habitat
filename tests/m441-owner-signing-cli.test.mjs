import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runOwnerAckSign } from "../scripts/owner-ack-sign.mjs";
import { ownerVerifierFromEnv } from "../ax-owner-attestation.mjs";
import {
  ACK_TTL_MS,
  acknowledgementFields,
  acknowledgementStatement
} from "../ax-scheduler-overrun-ack.mjs";
import {
  ROOT,
  TEST_OWNER_ATTESTATION_KEY,
  TEST_OWNER_ID,
  createSqliteAckDatabase,
  makeAckHarness,
  makeTestOwnerVerifier,
  ownerSchedulerHeaders,
  schedulerHeaders,
  createSqliteAckClaimsDatabase
} from "./helpers/m441-ack-fixture.mjs";

const FIXED_NOW = Date.parse("2026-12-27T12:00:00.000Z");
const RUN_ID = "tick_previous_overrun";

function statusDoc(nowMs = FIXED_NOW, { runId = RUN_ID, maxTickDurationMs = 60_000, durationMs = 90_000 } = {}) {
  const startedAt = new Date(nowMs - 120_000).toISOString();
  const finishedAt = new Date(Date.parse(startedAt) + durationMs).toISOString();
  return { ok: true, maxTickDurationMs, lastRun: { runId, startedAt, finishedAt, outcome: "ok" } };
}

function capture() {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    writeStdout(text) { out.stdout += text; },
    writeStderr(text) { out.stderr += text; }
  };
}

function runCli(args, { env = { HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY }, nowMs = FIXED_NOW, stdin = null, readStdin = null } = {}) {
  const io = capture();
  let stdinCalls = 0;
  const result = runOwnerAckSign({
    argv: args,
    env,
    now: () => nowMs,
    readStdin: readStdin || (() => { stdinCalls += 1; return stdin === null ? "" : stdin; }),
    writeStdout: io.writeStdout,
    writeStderr: io.writeStderr
  });
  return { result, ...io.out, stdinCalls };
}

function expectedFacts(status, nowMs = FIXED_NOW) {
  return acknowledgementStatement({
    previousRunId: status.lastRun.runId,
    previousStartedAt: status.lastRun.startedAt,
    previousFinishedAt: status.lastRun.finishedAt,
    maxTickDurationMs: status.maxTickDurationMs,
    ownerDeviceId: TEST_OWNER_ID
  });
}

test("M441-CLI-01 signs a valid overrun status from stdin and the body verifies", () => {
  const status = statusDoc();
  const env = { HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY };
  const { result, stdout, stderr, stdinCalls } = runCli(["--status", "-", "--device-id", TEST_OWNER_ID], {
    env,
    stdin: JSON.stringify(status)
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(result.code, null);
  assert.equal(stdinCalls, 1);
  assert.equal(stdout, JSON.stringify(result.body, null, 2) + "\n");
  assert.deepEqual(JSON.parse(stdout), result.body);
  assert.equal(result.body.acknowledgeOverrun, true);
  assert.equal(result.body.attestation.keyId, "owner-1");
  assert.equal(result.body.attestation.v, 1);
  assert.equal("statement" in result.body.attestation, false, "the envelope carries only the MAC; the statement is rebuilt by the verifier");
  assert.equal(JSON.parse(expectedFacts(status)).ownerDeviceId, TEST_OWNER_ID);
  assert.equal(result.expiresAt, new Date(FIXED_NOW + ACK_TTL_MS).toISOString());
  assert.match(stderr, /Signed overrun acknowledgement for run tick_previous_overrun \(90000ms > 60000ms\), device owner-phone/);
  assert.match(stderr, /No nonce was consumed/);
  assert.match(stderr, /POST the JSON body to \/ax\/command\/scheduler\/overrun\/acknowledge/);
  assert.doesNotMatch(stderr, /POST the JSON body to \/ax\/command\/scheduler\/tick/);
  assert.equal(stdout.includes(TEST_OWNER_ATTESTATION_KEY), false, "stdout never contains the key");
  assert.equal(stderr.includes(TEST_OWNER_ATTESTATION_KEY), false, "stderr never contains the key");
  assert.equal(JSON.stringify(result).includes(TEST_OWNER_ATTESTATION_KEY), false, "result never contains the key");

  const verifier = ownerVerifierFromEnv({ env, now: () => FIXED_NOW });
  assert.ok(verifier);
  const fields = acknowledgementFields({ previousRunId: RUN_ID, statement: expectedFacts(status) });
  const verified = verifier.verify(fields, result.body.attestation, { ttl: ACK_TTL_MS, consumeReplay: false });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.keyId, "owner-1");
});

test("M441-CLI-02 --status file and --out write the same body with mode 0600", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "m441-cli-"));
  try {
    const statusPath = path.join(dir, "status.json");
    const outPath = path.join(dir, "ack.json");
    writeFileSync(statusPath, JSON.stringify(statusDoc()), "utf8");
    const { result, stdout, stderr, stdinCalls } = runCli(
      ["--status", statusPath, "--device-id", TEST_OWNER_ID, "--out", outPath],
      { readStdin: () => { throw new Error("stdin must not be read for a file status"); } }
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(stdinCalls, 0);
    assert.equal(readFileSync(outPath, "utf8"), stdout);
    assert.deepEqual(JSON.parse(readFileSync(outPath, "utf8")), result.body);
    assert.equal(statSync(outPath).mode & 0o777, 0o600);
    assert.equal(stdout.includes(TEST_OWNER_ATTESTATION_KEY), false);
    assert.equal(stderr.includes(TEST_OWNER_ATTESTATION_KEY), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M441-CLI-03 keyring rotation signs with the active key and verifies", () => {
  const oldKey = "m441-test-old-retired-owner-key-0123456789";
  const newKey = "m441-test-new-active-owner-key-0123456789";
  const env = {
    HABITAT_OWNER_ATTESTATION_KEYS: JSON.stringify([
      { keyId: "owner-old", secret: oldKey, status: "retired" },
      { keyId: "owner-new", secret: newKey, status: "active" }
    ])
  };
  const { result, stdout, stderr } = runCli(["--status", "-", "--device-id", TEST_OWNER_ID], {
    env,
    stdin: JSON.stringify(statusDoc())
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.body.attestation.keyId, "owner-new");
  assert.equal(stdout.includes(oldKey), false);
  assert.equal(stdout.includes(newKey), false);
  assert.equal(stderr.includes(oldKey), false);
  assert.equal(stderr.includes(newKey), false);
  const verifier = ownerVerifierFromEnv({ env, now: () => FIXED_NOW });
  assert.ok(verifier);
  assert.equal(verifier.rotation().activeKeyId, "owner-new");
  const fields = acknowledgementFields({ previousRunId: RUN_ID, statement: expectedFacts(statusDoc()) });
  assert.equal(verifier.verify(fields, result.body.attestation, { ttl: ACK_TTL_MS, consumeReplay: false }).ok, true);
});

test("M441-CLI-04 revoking the active key refuses signing, and so do missing or malformed keys", () => {
  const cases = [
    {
      label: "revoked active key",
      env: {
        HABITAT_OWNER_ATTESTATION_KEYS: JSON.stringify([{ keyId: "owner-new", secret: "m441-test-active-owner-key-0123456789", status: "active" }]),
        HABITAT_OWNER_ATTESTATION_REVOKED: "owner-new"
      }
    },
    { label: "missing key", env: {} },
    { label: "short key", env: { HABITAT_OWNER_ATTESTATION_KEY: "too-short" } },
    { label: "malformed keyring", env: { HABITAT_OWNER_ATTESTATION_KEYS: "{not-json" } },
    { label: "two active keys", env: { HABITAT_OWNER_ATTESTATION_KEYS: JSON.stringify([{ keyId: "a", secret: "m441-test-active-owner-key-0123456789", status: "active" }, { keyId: "b", secret: "m441-test-active-owner-key-0123456788", status: "active" }]) } }
  ];
  for (const item of cases) {
    const { result, stdout, stderr } = runCli(["--status", "-", "--device-id", TEST_OWNER_ID], {
      env: item.env,
      stdin: JSON.stringify(statusDoc())
    });
    assert.equal(result.ok, false, item.label);
    assert.equal(result.exitCode, 2, item.label);
    assert.equal(result.code, "owner_attestation_not_configured", item.label);
    assert.equal(stdout, "", item.label + " prints no body");
    assert.equal(stderr.includes("m441-test-"), false, item.label + " never prints key material");
  }
});

test("M441-CLI-05 refuses arguments, status and output errors without leaking key material", () => {
  const env = { HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY };
  const cases = [
    { args: [], code: "status_required", exitCode: 2 },
    { args: ["--status", "-"], code: "device_id_required", exitCode: 2 },
    { args: ["--status", "-", "--device-id", "bad id!"], code: "invalid_device_id", exitCode: 2 },
    { args: ["--status"], code: "missing_argument_value", exitCode: 2 },
    { args: ["--status", "-", "--status", "-", "--device-id", TEST_OWNER_ID], code: "duplicate_argument", exitCode: 2 },
    { args: ["--status", "-", "--device-id", TEST_OWNER_ID, "--key", "SECRET-VALUE"], code: "unknown_argument", exitCode: 2 },
    { args: ["--status", "-", "--device-id", TEST_OWNER_ID], stdin: "{not-json", code: "status_invalid_json", exitCode: 1 },
    { args: ["--status", "-", "--device-id", TEST_OWNER_ID], stdin: JSON.stringify(statusDoc(FIXED_NOW, { durationMs: 10_000 })), code: "overrun_ack_not_applicable", exitCode: 1 },
    { args: ["--status", "-", "--device-id", TEST_OWNER_ID], stdin: JSON.stringify({ ok: true, maxTickDurationMs: 60_000, lastRun: null }), code: "overrun_ack_not_applicable", exitCode: 1 },
    { args: ["--status", "-", "--device-id", TEST_OWNER_ID], stdin: JSON.stringify({ ok: true, maxTickDurationMs: 60_000, lastRun: { runId: "", startedAt: new Date(FIXED_NOW).toISOString(), finishedAt: new Date(FIXED_NOW).toISOString() } }), code: "scheduler_status_malformed", exitCode: 1 },
    { args: ["--status", path.join(tmpdir(), "m441-no-such-status-" + process.pid + ".json"), "--device-id", TEST_OWNER_ID], code: "status_unreadable", exitCode: 1 }
  ];
  for (const item of cases) {
    const { result, stdout, stderr } = runCli(item.args, { env, stdin: item.stdin === undefined ? "{}" : item.stdin });
    assert.equal(result.ok, false, item.code);
    assert.equal(result.code, item.code);
    assert.equal(result.exitCode, item.exitCode, item.code);
    assert.equal(stdout, "", item.code + " prints no body");
    assert.equal(stderr.includes(TEST_OWNER_ATTESTATION_KEY), false, item.code + " never prints the key");
    assert.equal(stderr.includes("SECRET-VALUE"), false, "unknown argument values are not echoed");
  }

  const dir = mkdtempSync(path.join(tmpdir(), "m441-cli-out-"));
  try {
    const missingParent = path.join(dir, "missing", "ack.json");
    const { result, stdout, stderr } = runCli(["--status", "-", "--device-id", TEST_OWNER_ID, "--out", missingParent], {
      env,
      stdin: JSON.stringify(statusDoc())
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "output_unwritable");
    assert.equal(result.exitCode, 2);
    assert.equal(stdout, "", "no body is printed when the requested output file cannot be written");
    assert.equal(stderr.includes(TEST_OWNER_ATTESTATION_KEY), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M441-CLI-06 child process entrypoint returns real exit codes and never leaks the key", () => {
  const env = { ...process.env, HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY };
  delete env.HABITAT_OWNER_ATTESTATION_KEYS;
  delete env.HABITAT_OWNER_ATTESTATION_REVOKED;
  const script = path.join(ROOT, "scripts", "owner-ack-sign.mjs");
  const ok = spawnSync(process.execPath, [script, "--status", "-", "--device-id", TEST_OWNER_ID], {
    cwd: ROOT,
    env,
    input: JSON.stringify(statusDoc()),
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.includes(TEST_OWNER_ATTESTATION_KEY), false);
  assert.equal(ok.stderr.includes(TEST_OWNER_ATTESTATION_KEY), false);
  const body = JSON.parse(ok.stdout);
  assert.equal(body.acknowledgeOverrun, true);
  assert.equal(body.attestation.keyId, "owner-1");
  assert.equal(body.attestation.v, 1);
  assert.match(body.attestation.nonce, /^[a-f0-9]{16,64}$/);
  assert.match(ok.stderr, /Signed overrun acknowledgement/);

  const cleanEnv = { ...process.env };
  delete cleanEnv.HABITAT_OWNER_ATTESTATION_KEY;
  delete cleanEnv.HABITAT_OWNER_ATTESTATION_KEYS;
  delete cleanEnv.HABITAT_OWNER_ATTESTATION_REVOKED;
  const refused = spawnSync(process.execPath, [script, "--status", "-", "--device-id", TEST_OWNER_ID], {
    cwd: ROOT,
    env: cleanEnv,
    input: JSON.stringify(statusDoc()),
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /owner_attestation_not_configured/);
});

test("M441-CLI-07 CLI body round-trips through the real route, compat, bounded scheduler and SQLite", async () => {
  const liveNow = Date.now();
  const startedAt = new Date(liveNow - 120_000).toISOString();
  const finishedAt = new Date(liveNow - 30_000).toISOString();
  const status = statusDoc(liveNow, { durationMs: 90_000 });
  assert.equal(status.lastRun.startedAt, startedAt);
  assert.equal(status.lastRun.finishedAt, finishedAt);
  const env = { HABITAT_OWNER_ATTESTATION_KEY: TEST_OWNER_ATTESTATION_KEY };
  const { result, stderr } = runCli(["--status", "-", "--device-id", TEST_OWNER_ID], {
    env,
    nowMs: liveNow,
    stdin: JSON.stringify(status)
  });
  assert.equal(result.ok, true, stderr);
  const verifier = makeTestOwnerVerifier({ now: () => liveNow });
  const db = createSqliteAckClaimsDatabase();
  const h = await makeAckHarness({
    db,
    overrunTimes: { startedAt, finishedAt },
    ownerVerifier: verifier,
    routeNow: () => liveNow
  });
  const ack = await h.ackRequest({ headers: ownerSchedulerHeaders, body: result.body });
  assert.equal(ack.statusCode, 200, JSON.stringify(ack.body));
  assert.equal(ack.body.acknowledged, true);
  assert.equal(ack.body.confirmed, true);
  assert.equal(ack.body.ran, false);
  assert.equal(h.counters.runOnceCalls, 0, "acknowledgement alone executes nothing");
  assert.equal(h.counters.storeCalls, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_scheduler_overrun_ack_nonces").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_scheduler_overrun_ack_confirmations").get().n, 1);
  // The CLI body round-trips through the full 0036+0037+0038 chain, and the later tick claims once.
  const tick = await h.request({ headers: schedulerHeaders, body: {} });
  assert.equal(tick.statusCode, 200, JSON.stringify(tick.body));
  assert.equal(tick.body.ran, true);
  assert.equal(h.counters.runOnceCalls, 1);

  // Without the 0038 confirmation gate the same CLI body still fails closed and never executes.
  const legacyDb = createSqliteAckDatabase();
  const legacy = await makeAckHarness({
    db: legacyDb,
    overrunTimes: { startedAt, finishedAt },
    ownerVerifier: verifier,
    routeNow: () => liveNow
  });
  const legacyAck = await legacy.ackRequest({ headers: ownerSchedulerHeaders, body: result.body });
  assert.equal(legacyAck.statusCode, 503, JSON.stringify(legacyAck.body));
  assert.equal(legacyAck.body.code, "overrun_ack_confirmation_unavailable");
  assert.equal(legacyAck.body.confirmed, false);
  assert.equal(legacy.counters.runOnceCalls, 0);
  assert.equal(legacyDb.prepare("SELECT COUNT(*) AS n FROM habitat_ax_scheduler_overrun_ack_nonces").get().n, 1);
});
