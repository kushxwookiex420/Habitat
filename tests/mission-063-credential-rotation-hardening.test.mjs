import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createD1DeviceCommandRepository } from "../d1-device-command-repository.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { createSecurityEventService } from "../ax-security-events.mjs";
import { createMemorySecurityEventRepository } from "../ax-security-event-repository.mjs";
import {
  OWNER_DEVICE_ROTATION_ROUTE,
  ownerDeviceRotationFields,
  ownerDeviceRotationStatement
} from "../ax-owner-device-rotation.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
const STAGING_ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const STAGING_COMMIT = "7be5332d5681221377422029eb9a53efb9032928";
const STAGING_URL = "https://habitat-staging-e3ie.onrender.com";
const OWNER_ID = "s26-ultra";
const ATTESTATION_KEY = "mission-063-test-only-attestation-key-0123456789";
const OPERATOR_TOKEN = "mission-063-operator-test-only";
const OLD_TOKEN = "mission-063-old-device-token-test-only";
const OLD_CREATED = "2026-12-01T00:00:00.000Z";
const OLD_SEEN = "2026-12-10T00:00:00.000Z";
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

function stagingEnv() {
  return {
    HABITAT_ENVIRONMENT: "staging",
    CLOUDFLARE_ACCOUNT_ID: STAGING_ACCOUNT,
    HABITAT_D1_DATABASE_ID: STAGING_DB,
    HABITAT_PRODUCTION_D1_DATABASE_ID: "3a906029-bc64-4e2a-b648-163e34a2d502",
    HABITAT_BASE_URL: STAGING_URL,
    HABITAT_EXPECTED_STAGING_COMMIT: STAGING_COMMIT,
    RENDER_GIT_COMMIT: STAGING_COMMIT,
    HABITAT_OWNER_DEVICE_ID: OWNER_ID,
    HABITAT_OPERATOR_TOKEN: OPERATOR_TOKEN,
    HABITAT_AX_BRIDGE_TOKEN: "mission-063-bridge-test-only"
  };
}

function makeApp() {
  const routes = new Map();
  return {
    routes,
    post(pathValue, ...handlers) { routes.set("POST " + pathValue, handlers); },
    get(pathValue, ...handlers) { routes.set("GET " + pathValue, handlers); }
  };
}

function recorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; }
  };
}

async function invoke(app, key, req) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route exists: " + key);
  const res = recorder();
  let index = 0;
  while (index < handlers.length) {
    let called = false;
    await handlers[index](req, res, () => { called = true; index += 1; });
    if (!called) break;
  }
  return res;
}

function memoryRepo(faults = {}) {
  const devices = new Map();
  const nonces = new Map();
  const calls = [];
  const repo = {
    devices,
    nonces,
    calls,
    faults,
    durable: true,
    async initialize() {},
    async isDevicePaired(deviceId) { const row = devices.get(deviceId); return Boolean(row && !row.revoked); },
    async verifyDeviceToken(token, deviceId) { const row = devices.get(deviceId); return Boolean(row && !row.revoked && row.tokenHash === digest(token)); },
    async touchDevice(deviceId, seenAt) { const row = devices.get(deviceId); if (row && !row.revoked) row.lastSeenAt = seenAt; },
    async updateDeviceInfo(deviceId, seenAt, details) { const row = devices.get(deviceId); if (row && !row.revoked) { row.lastSeenAt = seenAt; row.deviceInfo = details; } },
    async listDevices() { return []; },
    async consumeRotationNonce(row) {
      calls.push({ type: "consume", ...row });
      if (faults.failNonce) throw new Error("simulated_nonce_storage_failure");
      const key = row.keyId + ":" + row.nonce;
      if (nonces.has(key)) return false;
      nonces.set(key, { ...row, outcome: "consumed", rotatedAt: null });
      return true;
    },
    async rotateDeviceToken({ deviceId, nextTokenHash, rotationId, rotatedAt }) {
      calls.push({ type: "rotate", deviceId, nextTokenHash, rotationId, rotatedAt });
      if (faults.throwBeforeRotate) throw new Error("simulated_batch_failure");
      const row = devices.get(deviceId);
      if (!row || row.revoked) return { ok: false, code: "device_not_paired" };
      const snapshot = row.tokenHash;
      if (faults.rotateGate) await faults.rotateGate;
      if (devices.get(deviceId)?.tokenHash !== snapshot) return { ok: false, code: "rotation_conflict" };
      const nonceRow = [...nonces.values()].find(item => item.rotationId === rotationId && item.outcome === "consumed");
      if (!nonceRow) return { ok: false, code: "rotation_conflict" };
      devices.set(deviceId, { ...row, tokenHash: nextTokenHash });
      nonceRow.outcome = "rotated_unaudited";
      nonceRow.rotatedAt = rotatedAt;
      if (faults.throwAfterRotate) throw new Error("simulated_response_loss_after_commit");
      return { ok: true };
    },
    async markRotationAudited({ rotationId }) {
      calls.push({ type: "audited", rotationId });
      if (faults.failMarkAudited || faults.failAllMarks) throw new Error("simulated_audited_mark_failure");
      const row = [...nonces.values()].find(item => item.rotationId === rotationId);
      if (!row || row.outcome !== "rotated_unaudited") return false;
      row.outcome = "audited";
      return true;
    },
    async markRotationAuditFailed({ rotationId }) {
      calls.push({ type: "audit_failed", rotationId });
      if (faults.failMarkAuditFailed || faults.failAllMarks) throw new Error("simulated_audit_failed_mark_failure");
      const row = [...nonces.values()].find(item => item.rotationId === rotationId);
      if (!row || row.outcome !== "rotated_unaudited") return false;
      row.outcome = "audit_failed";
      return true;
    }
  };
  return repo;
}

function seed(repo, token = OLD_TOKEN) {
  repo.devices.set(OWNER_ID, {
    deviceId: OWNER_ID,
    tokenHash: digest(token),
    createdAt: OLD_CREATED,
    lastSeenAt: OLD_SEEN,
    deviceInfo: { model: "SM-S948U1", androidRelease: "16" },
    revoked: false
  });
}

async function setup({ repo = memoryRepo(), securityRepository = createMemorySecurityEventRepository() } = {}) {
  const app = makeApp();
  const verifier = createOwnerAttestation({ secret: ATTESTATION_KEY });
  const bridge = registerDeviceCommandBridge(app, {
    env: stagingEnv(),
    repository: repo,
    ownerVerifier: verifier,
    securityRepository,
    log: { error() {}, warn() {}, log() {} }
  });
  await bridge.initialize();
  return { app, verifier, repo, securityRepository };
}

function signedRequest(verifier) {
  const fields = ownerDeviceRotationFields({ deviceId: OWNER_ID });
  const signed = verifier.sign(fields);
  return {
    params: { deviceId: OWNER_ID },
    headers: { authorization: "Bearer " + OPERATOR_TOKEN, "x-correlation-id": "corr-m063-test" },
    body: {
      deviceId: OWNER_ID,
      statement: ownerDeviceRotationStatement(OWNER_ID),
      attestation: signed.attestation
    }
  };
}

const rotate = (app, req) => invoke(app, "POST " + OWNER_DEVICE_ROTATION_ROUTE, req);

function assertNoSecrets(text, secrets, label) {
  for (const secret of secrets.filter(Boolean)) {
    assert.equal(String(text).includes(secret), false, label + " must not contain credential material");
  }
}

function captureLogs() {
  const logs = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => logs.push(args.map(String).join(" "));
  console.error = (...args) => logs.push(args.map(String).join(" "));
  return {
    logs,
    restore() { console.warn = originalWarn; console.error = originalError; }
  };
}

test("M063-S01 durable audit failure after token replacement refuses delivery, records audit_failed and blocks replay", async () => {
  const repo = memoryRepo();
  seed(repo);
  const base = createMemorySecurityEventRepository();
  let failAppend = true;
  const securityRepository = {
    ...base,
    async append(event) {
      if (failAppend) throw new Error("simulated_security_store_unavailable");
      return base.append(event);
    }
  };
  const { app, verifier } = await setup({ repo, securityRepository });
  const request = signedRequest(verifier);
  const oldMac = request.body.attestation.mac;
  const capture = captureLogs();
  let res;
  try {
    res = await rotate(app, request);
  } finally {
    capture.restore();
  }
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "rotation_audit_incomplete");
  assert.equal(Object.hasOwn(res.body, "token"), false);
  assert.equal(JSON.stringify(res.body || {}).includes("token"), false);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false, "token replacement already invalidated the old credential");
  const device = repo.devices.get(OWNER_ID);
  assert.equal(device.createdAt, OLD_CREATED);
  assert.equal(device.lastSeenAt, OLD_SEEN);
  assert.deepEqual(device.deviceInfo, { model: "SM-S948U1", androidRelease: "16" });
  const nonceRow = [...repo.nonces.values()][0];
  assert.equal(nonceRow.outcome, "audit_failed");
  assert.ok(nonceRow.rotatedAt, "token replacement time is durable");
  assert.equal(securityRepository._rows.length, 0, "no durable security event exists");
  assertNoSecrets(JSON.stringify(res.body), [OLD_TOKEN, digest(OLD_TOKEN), oldMac, ATTESTATION_KEY, OPERATOR_TOKEN], "audit failure response");
  assertNoSecrets(capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), oldMac, ATTESTATION_KEY, OPERATOR_TOKEN], "audit failure logs");
  assert.equal(JSON.stringify(nonceRow).toLowerCase().includes("token_hash"), false);
  assert.equal(JSON.stringify(nonceRow).toLowerCase().includes("audit_failed"), true);

  const replay = await rotate(app, request);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(JSON.stringify(replay.body || {}).includes("token"), false);
  assert.equal(repo.nonces.size, 1, "replay did not issue a second credential");
  assert.equal(repo.devices.size, 1);

  failAppend = false;
  const recovered = await rotate(app, signedRequest(verifier));
  assert.equal(recovered.statusCode, 200);
  assert.equal(typeof recovered.body.token, "string");
  assert.equal(await repo.verifyDeviceToken(recovered.body.token, OWNER_ID), true);
  assert.equal([...repo.nonces.values()].filter(row => row.outcome === "audited").length, 1);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 1);
});

test("M063-S02 incomplete audit completion cannot report success or deliver a credential", async () => {
  const repo = memoryRepo();
  seed(repo);
  repo.faults.failMarkAudited = true;
  const { app, verifier, securityRepository } = await setup({ repo });
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let res;
  try {
    res = await rotate(app, request);
  } finally {
    capture.restore();
  }
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "rotation_audit_incomplete");
  assert.equal(Object.hasOwn(res.body, "token"), false);
  assert.equal(JSON.stringify(res.body || {}).includes("token"), false);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  const nonceRow = [...repo.nonces.values()][0];
  assert.equal(nonceRow.outcome, "rotated_unaudited");
  assert.ok(nonceRow.rotatedAt);
  assert.equal(securityRepository._rows.length, 1, "event is durable even though final completion mark failed");
  assertNoSecrets(capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), request.body.attestation.mac, ATTESTATION_KEY], "completion failure logs");
  const replay = await rotate(app, request);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(JSON.stringify(replay.body || {}).includes("token"), false);

  delete repo.faults.failMarkAudited;
  const fresh = await rotate(app, signedRequest(verifier));
  assert.equal(fresh.statusCode, 200);
  assert.equal(typeof fresh.body.token, "string");
  assert.equal([...repo.nonces.values()].filter(row => row.outcome === "audited").length, 1);
  assert.equal([...repo.nonces.values()].filter(row => row.outcome === "rotated_unaudited").length, 1);

  // If both the security event and the audit_failed marker fail, the durable outcome is still
  // unambiguously rotated_unaudited, no credential is delivered, and replay/rotation stays fenced.
  const repo2 = memoryRepo({ failAllMarks: true });
  seed(repo2);
  const base = createMemorySecurityEventRepository();
  const failingSecurity = { ...base, async append() { throw new Error("simulated_security_store_unavailable"); } };
  const second = await setup({ repo: repo2, securityRepository: failingSecurity });
  const failedRequest = signedRequest(second.verifier);
  const failedBoth = await rotate(second.app, failedRequest);
  assert.equal(failedBoth.statusCode, 503);
  assert.equal(failedBoth.body.code, "rotation_audit_incomplete");
  assert.equal(Object.hasOwn(failedBoth.body, "token"), false);
  const row2 = [...repo2.nonces.values()][0];
  assert.equal(row2.outcome, "rotated_unaudited");
  assert.ok(row2.rotatedAt);
  assert.equal(await repo2.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  const replay2 = await rotate(second.app, failedRequest);
  assert.equal(replay2.statusCode, 403);
  assert.equal(replay2.body.code, "owner_attestation_replayed");
  assert.equal(repo2.nonces.size, 1);
  assert.equal(second.securityRepository._rows.length, 0);
});

test("M063-S03 D1 repository sends conditional replacement and final outcome transitions in one REST batch request (REST atomicity unproven, see M064)", async () => {
  const oldHash = digest("mission-063-old-hash-test-only");
  const nextHash = digest("mission-063-next-hash-test-only");
  const rotationId = "rot_mission_063_test";
  const rotatedAt = "2027-01-02T04:00:00.000Z";
  const calls = [];
  let mode = "normal";
  let batchRows = () => [{ results: [{ device_id: OWNER_ID }] }, { results: [{ rotation_id: rotationId }] }];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    if (body.batch) {
      if (mode === "batch_error") {
        return { ok: false, status: 500, async json() { return { success: false }; } };
      }
      return { ok: true, status: 200, async json() { return { success: true, result: batchRows(body.batch) }; } };
    }
    if (mode === "query_error") {
      return { ok: false, status: 503, async json() { return { success: false }; } };
    }
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: [{ token_hash: oldHash }] }] }; } };
  };
  const repo = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-063-test-only-d1-token",
    fetchImpl
  });

  calls.length = 0;
  const consumed = await repo.consumeRotationNonce({
    rotationId,
    keyId: "owner-1",
    nonce: "mission-063-test-nonce-0123456789",
    ownerDeviceId: OWNER_ID,
    operation: "owner.device.rotate",
    statementHash: digest("mission-063-statement"),
    issuedAt: rotatedAt,
    expiresAt: "2027-01-02T04:02:00.000Z",
    consumedAt: rotatedAt
  });
  assert.equal(consumed, true);
  assert.match(calls[0].sql, /INSERT INTO habitat_ax_owner_device_rotation_nonces \(key_id, nonce, .*rotation_id, outcome\)/);
  assert.match(calls[0].sql, /VALUES \(.*'consumed'\) ON CONFLICT\(key_id, nonce\) DO NOTHING RETURNING rotation_id/);
  assert.equal(calls[0].params.length, 9);

  calls.length = 0;
  const rotated = await repo.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: nextHash, rotationId, rotatedAt });
  assert.deepEqual(rotated, { ok: true });
  assert.match(calls[0].sql, /^SELECT token_hash FROM habitat_paired_devices WHERE device_id = \? AND revoked_at IS NULL/);
  assert.equal(Array.isArray(calls[1].batch), true, "replacement uses the D1 REST batch request body");
  assert.equal(calls[1].batch.length, 2);
  assert.equal(calls[1].sql, undefined);
  assert.match(calls[1].batch[0].sql, /UPDATE habitat_paired_devices SET token_hash = \? WHERE device_id = \? AND revoked_at IS NULL AND token_hash = \? RETURNING device_id/);
  assert.deepEqual(calls[1].batch[0].params, [nextHash, OWNER_ID, oldHash]);
  assert.match(calls[1].batch[1].sql, /SET outcome = 'rotated_unaudited', rotated_at = \? WHERE rotation_id = \? AND outcome = 'consumed' AND EXISTS/);
  assert.match(calls[1].batch[1].sql, /SELECT 1 FROM habitat_paired_devices WHERE device_id = \? AND revoked_at IS NULL AND token_hash = \?/);
  assert.deepEqual(calls[1].batch[1].params, [rotatedAt, rotationId, OWNER_ID, nextHash]);

  batchRows = () => [{ results: [] }, { results: [] }];
  assert.deepEqual(await repo.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: nextHash, rotationId, rotatedAt }), { ok: false, code: "rotation_conflict" });
  batchRows = () => [{ results: [{ device_id: OWNER_ID }] }, { results: [] }];
  assert.deepEqual(await repo.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: nextHash, rotationId, rotatedAt }), { ok: false, code: "rotation_outcome_not_recorded" });
  mode = "batch_error";
  await assert.rejects(repo.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: nextHash, rotationId, rotatedAt }), /batch failed/);
  mode = "normal";

  calls.length = 0;
  assert.equal(await repo.markRotationAudited({ rotationId }), true);
  assert.match(calls[0].sql, /SET outcome = 'audited' WHERE rotation_id = \? AND outcome = 'rotated_unaudited' RETURNING rotation_id/);
  assert.deepEqual(calls[0].params, [rotationId]);
  calls.length = 0;
  assert.equal(await repo.markRotationAuditFailed({ rotationId }), true);
  assert.match(calls[0].sql, /SET outcome = 'audit_failed' WHERE rotation_id = \? AND outcome = 'rotated_unaudited' RETURNING rotation_id/);
  assert.deepEqual(calls[0].params, [rotationId]);
});

test("M063-S04 missing audit-completion methods fail closed; duplicate, concurrent and disclosure cases stay safe", async () => {
  const incompleteRepo = memoryRepo();
  delete incompleteRepo.markRotationAudited;
  seed(incompleteRepo);
  const pre = await setup({ repo: incompleteRepo });
  const refused = await rotate(pre.app, signedRequest(pre.verifier));
  assert.equal(refused.statusCode, 503);
  assert.equal(refused.body.code, "owner_rotation_unavailable");
  assert.equal(incompleteRepo.calls.length, 0, "missing durable audit methods refuse before any mutation");
  assert.equal(await incompleteRepo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), true);

  const repo = memoryRepo();
  seed(repo, "mission-063-old-device-token-test-only");
  const { app, verifier, securityRepository } = await setup({ repo });
  const capture = captureLogs();
  let duplicate;
  let raced;
  try {
    const duplicateRequest = signedRequest(verifier);
    duplicate = await Promise.all([rotate(app, duplicateRequest), rotate(app, duplicateRequest)]);
    let release;
    repo.faults.rotateGate = new Promise(resolve => { release = resolve; });
    const pending = [rotate(app, signedRequest(verifier)), rotate(app, signedRequest(verifier))];
    await new Promise(resolve => setTimeout(resolve, 25));
    release();
    raced = await Promise.all(pending);
    delete repo.faults.rotateGate;
  } finally {
    capture.restore();
  }
  const duplicateStatuses = duplicate.map(res => res.statusCode).sort();
  assert.deepEqual(duplicateStatuses, [200, 403]);
  const winner = duplicate.find(res => res.statusCode === 200);
  const replay = duplicate.find(res => res.statusCode === 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(typeof winner.body.token, "string");
  assert.equal(JSON.stringify(replay.body || {}).includes(winner.body.token), false);
  const raceStatuses = raced.map(res => res.statusCode).sort();
  assert.deepEqual(raceStatuses, [200, 409]);
  const raceWinner = raced.find(res => res.statusCode === 200);
  const raceLoser = raced.find(res => res.statusCode === 409);
  assert.equal(raceLoser.body.code, "rotation_conflict");
  assert.equal(Object.hasOwn(raceLoser.body, "token"), false);
  assert.equal(JSON.stringify(raceLoser.body || {}).includes(raceWinner.body.token), false);
  assert.equal(repo.nonces.size, 3, "duplicate replay did not consume a second nonce; racing proofs each spent one");
  const rows = [...repo.nonces.values()];
  assert.equal(rows.filter(row => row.outcome === "audited").length, 2);
  assert.equal(rows.filter(row => row.outcome === "consumed").length, 1);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 2);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(raceWinner.body.token, OWNER_ID), true);
  assert.equal(repo.devices.size, 1);
  assert.equal(repo.devices.get(OWNER_ID).createdAt, OLD_CREATED);
  assert.deepEqual(repo.devices.get(OWNER_ID).deviceInfo, { model: "SM-S948U1", androidRelease: "16" });
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), winner.body.token, digest(winner.body.token), raceWinner.body.token, digest(raceWinner.body.token), ATTESTATION_KEY, OPERATOR_TOKEN, duplicate[0].body.attestation?.mac].filter(Boolean);
  assertNoSecrets(capture.logs.join("\n"), sensitive, "concurrency logs");
  assertNoSecrets(JSON.stringify(securityRepository._rows), sensitive, "security events");
  assertNoSecrets(JSON.stringify(rows), [winner.body.token, raceWinner.body.token, digest(winner.body.token), digest(raceWinner.body.token)], "nonce rows");
});

test("M063-A01 Android import verifies before commit, serializes writers, preserves the existing pairing and never exposes the credential", () => {
  const bridge = read("app/src/main/java/com/habitat/AndroidDeviceBridge.kt");
  const main = read("app/src/main/java/com/habitat/MainActivity.kt");
  const helper = read("app/src/main/java/com/habitat/OwnerCredentialImport.kt");
  const helperTest = read("app/src/test/java/com/habitat/OwnerCredentialImportTest.kt");
  const manifest = read("app/src/main/AndroidManifest.xml");

  const verifyStart = bridge.indexOf("private fun verifyRotatedCredential");
  const importStart = bridge.indexOf("fun importRotatedCredential(token: String): Boolean");
  const clearStart = bridge.indexOf("@Synchronized\n    fun clearCredentials()");
  const storeStart = bridge.indexOf("private fun storeToken(token: String): Boolean");
  assert.ok(storeStart > -1 && storeStart < verifyStart && importStart > verifyStart && clearStart > importStart);
  const verifyBlock = bridge.slice(verifyStart, importStart);
  const importBlock = bridge.slice(importStart, clearStart);
  const storeBlock = bridge.slice(storeStart, verifyStart);
  const clearBlock = bridge.slice(clearStart, bridge.indexOf("fun start()", clearStart));

  assert.match(helper, /fun existingDeviceId\(input: String\?\): String\?/);
  assert.match(helper, /fun isPinnedStagingBaseUrl\(url: String\?\): Boolean/);
  assert.match(helper, /GatewayHeartbeatCredential\.isStagingBaseUrl\(url\)/);
  assert.equal(helper.includes("https://"), false, "Kotlin helper reuses the central staging-origin validator without hardcoding an origin");
  assert.match(helperTest, /requiresExistingPairedDeviceIdAndNeverCreatesIdentity/);
  assert.match(helperTest, /verificationIsPinnedToExactStagingHttpsOrigin/);

  assert.match(bridge, /private val CREDENTIAL_STORE_LOCK = Any\(\)/);
  assert.match(verifyBlock, /OwnerCredentialImport\.isPinnedStagingBaseUrl\(BASE_URL\)/);
  assert.match(verifyBlock, /request\(\s*"POST",\s*"\/device\/credential\/verify",\s*candidate,\s*JSONObject\(\)\.put\("deviceId", existingDeviceId\)/);
  assert.equal(verifyBlock.includes("details"), false, "verification sends no heartbeat metadata");
  assert.equal(verifyBlock.includes("deviceDetails()"), false, "verification does not read device heartbeat details");
  assert.match(verifyBlock, /response\.optBoolean\("ok", false\) &&\s*response\.optBoolean\("verified", false\) &&\s*response\.optString\("deviceId", ""\) == existingDeviceId/);
  assert.equal(/Log\.[a-z]+\(|println\(|printStackTrace\(|ClipboardManager|Toast/.test(verifyBlock), false, "verification never logs or displays the credential");
  assert.match(verifyBlock, /catch \(_: Throwable\) \{\s*false\s*\}/, "verification fails closed on network or server errors");

  assert.match(importBlock, /prefs\.getString\("device_id", null\)/);
  assert.match(importBlock, /OwnerCredentialImport\.existingDeviceId/);
  assert.equal(/putString\(\s*"device_id"|remove\(\s*"device_id"/.test(importBlock), false, "import never changes device identity");
  assert.match(importBlock, /if \(!OwnerCredentialImport\.isPinnedStagingBaseUrl\(BASE_URL\)\) return false/);
  assert.match(importBlock, /previousSnapshot = prefs\.getString\("encrypted_token", null\)/);
  assert.match(importBlock, /if \(!verifyRotatedCredential\(clean, existingDeviceId\)\) return false/);
  assert.ok(importBlock.indexOf("verifyRotatedCredential(clean, existingDeviceId)") < importBlock.indexOf("synchronized(CREDENTIAL_STORE_LOCK)"), "server verification happens before the replacement commit");
  assert.ok(importBlock.indexOf("verifyRotatedCredential(clean, existingDeviceId)") < importBlock.indexOf('.putString("encrypted_token"'), "credential is not stored before verification");
  assert.match(importBlock, /synchronized\(CREDENTIAL_STORE_LOCK\)/);
  assert.match(importBlock, /prefs\.getString\("encrypted_token", null\) != previousSnapshot/, "concurrent writer changes are detected before commit");
  assert.match(importBlock, /Cipher\.getInstance\("AES\/GCM\/NoPadding"\)/);
  assert.match(importBlock, /cipher\.init\(Cipher\.ENCRYPT_MODE, getOrCreateKey\(\)\)/);
  assert.match(importBlock, /prefs\.edit\(\)\s*\n\s*\.putString\("encrypted_token", Base64\.encodeToString\(packed, Base64\.NO_WRAP\)\)\s*\n\s*\.commit\(\)/);
  assert.match(importBlock, /if \(!committed\)/);
  assert.match(importBlock, /restore\.putString\("encrypted_token", previousSnapshot\)/);
  assert.match(importBlock, /restore\.remove\("encrypted_token"\)/);
  assert.equal(importBlock.includes("clearCredentials"), false, "failed import never clears pairing");
  assert.equal(/Log\.[a-z]+\(|println\(|printStackTrace\(|ClipboardManager|Toast/.test(importBlock), false, "import never logs, copies or displays the credential");
  assert.match(storeBlock, /synchronized\(CREDENTIAL_STORE_LOCK\)/);
  assert.match(storeBlock, /\.commit\(\)/);
  assert.match(clearBlock, /synchronized\(CREDENTIAL_STORE_LOCK\)/);
  assert.equal(/putString\(\s*"device_id"|remove\(\s*"device_id"/.test(clearBlock), false, "clearing credential never removes device identity");

  assert.match(main, /paste the new one-time value here\. The phone verifies it with a read-only staging credential check before storing it/);
  assert.match(main, /importButton\.isEnabled = false\s*\n\s*importStatus\.text = "Verifying with pinned staging \(read-only\), then encrypting and storing\.\.\."/);
  assert.match(main, /if \(OwnerCredentialImport\.normalizeToken\(candidate\) == null\)/);
  const uiStart = main.indexOf("Owner credential rotation (staging only)");
  const uiEnd = main.indexOf("Heartbeat (phone-owned", uiStart);
  const uiBlock = main.slice(uiStart, uiEnd);
  assert.match(uiBlock, /TYPE_TEXT_VARIATION_PASSWORD/);
  assert.match(uiBlock, /isLongClickable = false/);
  assert.match(uiBlock, /setTextIsSelectable\(false\)/);
  assert.match(uiBlock, /IMPORTANT_FOR_AUTOFILL_NO/);
  assert.equal(uiBlock.includes("ClipboardManager"), false);
  assert.match(main, /dialog\.window\?\.setFlags\(WindowManager\.LayoutParams\.FLAG_SECURE/);
  const handlerStart = main.indexOf("importButton.setOnClickListener");
  const handlerBlock = main.slice(handlerStart, handlerStart + 2200);
  assert.match(handlerBlock, /importCredential\.setText\(""\)/);
  assert.match(handlerBlock, /OwnerCredentialImport\.successMessage\(\)/);
  assert.match(handlerBlock, /OwnerCredentialImport\.failureMessage\(\)/);
  assert.equal(handlerBlock.includes("Toast.makeText(this, candidate"), false);
  assert.equal(/Log\.[a-z]+\([^)]*candidate/i.test(handlerBlock), false);
  assert.equal(/println\(/.test(helper + helperTest + main), false, "owner import code and tests never print credential material");
  assert.match(manifest, /android:allowBackup="false"/);
});

test("M063-C01 Android CI runs JVM tests and a staging debug build without secrets, releases or artifacts", () => {
  const unit = read(".github/workflows/android-unit-tests.yml");
  const apk = read(".github/workflows/android-apk.yml");
  assert.match(unit, /permissions:\s*\n\s*contents: read\s*\n/);
  assert.equal(unit.includes("secrets."), false, "Android JVM workflow uses no signing keys or secrets");
  assert.equal(unit.includes("upload-artifact"), false, "Android JVM workflow distributes no APK");
  assert.equal(unit.includes("assembleRelease"), false, "Android JVM workflow builds no release");
  assert.equal(unit.includes("workflow_dispatch"), false, "Android JVM workflow is push/PR only, not dispatched");
  assert.match(unit, /actions\/checkout@[0-9a-f]{40}/);
  assert.match(unit, /actions\/setup-java@[0-9a-f]{40}/);
  assert.match(unit, /gradle\/actions\/setup-gradle@[0-9a-f]{40}/);
  assert.match(unit, /persist-credentials: false/);
  assert.match(unit, /java-version: "17"/);
  assert.match(unit, /gradle-version: "8\.10\.2"/);
  assert.match(unit, /platforms;android-35/);
  assert.match(unit, /build-tools;34\.0\.0/);
  assert.match(unit, /gradle :app:testDebugUnitTest :app:assembleDebug/);
  assert.match(unit, /HABITAT_STAGING_BASE_URL: https:\/\/habitat-staging-e3ie\.onrender\.com/);
  assert.match(apk, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(apk, /^\s{2}push:/m, "the APK artifact workflow must not run automatically on push");
  assert.equal(apk.includes("gradle :app:testDebugUnitTest --no-daemon --console=plain"), true);
});

test("M063-M01 migration 0040 records explicit outcomes and contains no credential material", () => {
  const sql = read("migrations/0040_ax_owner_device_rotation.sql").replace(/--.*$/gm, "");
  assert.match(sql, /outcome TEXT NOT NULL CHECK \(outcome IN \('consumed', 'rotated_unaudited', 'audited', 'audit_failed'\)\)/);
  assert.match(sql, /PRIMARY KEY \(key_id, nonce\)/);
  for (const forbidden of ["token_hash", "device_token", "raw_token", "attestation_mac", "secret_key"]) {
    assert.equal(sql.includes(forbidden), false, "migration stores no credential material: " + forbidden);
  }
  const columns = [...sql.matchAll(/^\s{2}([a-z_]+)\s+(?:TEXT|INTEGER)/gm)].map(match => match[1]);
  assert.deepEqual(columns.sort(), [
    "consumed_at", "expires_at", "issued_at", "key_id", "nonce", "operation", "outcome",
    "owner_device_id", "rotated_at", "rotation_id", "statement_hash"
  ]);
});
