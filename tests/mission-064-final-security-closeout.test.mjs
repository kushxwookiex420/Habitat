import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createD1DeviceCommandRepository } from "../d1-device-command-repository.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { createMemorySecurityEventRepository } from "../ax-security-event-repository.mjs";
import {
  OWNER_CREDENTIAL_VERIFY_LIMIT,
  OWNER_CREDENTIAL_VERIFY_ROUTE,
  OWNER_DEVICE_ROTATION_ROUTE,
  createOwnerCredentialVerifyLimiter,
  ownerDeviceRotationFields,
  ownerDeviceRotationStatement
} from "../ax-owner-device-rotation.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
const STAGING_ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DB = "3a906029-bc64-4e2a-b648-163e34a2d502";
const STAGING_COMMIT = "7be5332d5681221377422029eb9a53efb9032928";
const STAGING_URL = "https://habitat-staging-e3ie.onrender.com";
const OWNER_ID = "s26-ultra";
const OTHER_ID = "other-phone";
const ATTESTATION_KEY = "mission-064-test-only-attestation-key-0123456789";
const OPERATOR_TOKEN = "mission-064-operator-test-only";
const OLD_TOKEN = "mission-064-old-device-token-test-only";
const OLD_CREATED = "2026-12-01T00:00:00.000Z";
const OLD_SEEN = "2026-12-10T00:00:00.000Z";
const OLD_INFO = { model: "SM-S948U1", androidRelease: "16" };
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

function stagingEnv(overrides = {}) {
  return {
    HABITAT_ENVIRONMENT: "staging",
    CLOUDFLARE_ACCOUNT_ID: STAGING_ACCOUNT,
    HABITAT_D1_DATABASE_ID: STAGING_DB,
    HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB,
    HABITAT_BASE_URL: STAGING_URL,
    HABITAT_EXPECTED_STAGING_COMMIT: STAGING_COMMIT,
    RENDER_GIT_COMMIT: STAGING_COMMIT,
    HABITAT_OWNER_DEVICE_ID: OWNER_ID,
    HABITAT_OPERATOR_TOKEN: OPERATOR_TOKEN,
    HABITAT_AX_BRIDGE_TOKEN: "mission-064-bridge-test-only",
    ...overrides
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
    verifyCalls: 0,
    touchCalls: 0,
    updateInfoCalls: 0,
    durable: true,
    async initialize() {},
    async isDevicePaired(deviceId) { const row = devices.get(deviceId); return Boolean(row && !row.revoked); },
    async verifyDeviceToken(token, deviceId) {
      this.verifyCalls += 1;
      if (faults.failVerify) throw new Error("simulated_verify_storage_failure");
      const row = devices.get(deviceId);
      return Boolean(row && !row.revoked && row.tokenHash === digest(token));
    },
    async touchDevice(deviceId, seenAt) {
      this.touchCalls += 1;
      const row = devices.get(deviceId);
      if (row && !row.revoked) row.lastSeenAt = seenAt;
    },
    async updateDeviceInfo(deviceId, seenAt, details) {
      this.updateInfoCalls += 1;
      const row = devices.get(deviceId);
      if (row && !row.revoked) { row.lastSeenAt = seenAt; row.deviceInfo = details; }
    },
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
      if (faults.throwBeforeRotate) throw new Error("simulated_batch_rejection");
      const row = devices.get(deviceId);
      if (!row || row.revoked) return { ok: false, code: "device_not_paired" };
      const snapshot = row.tokenHash;
      if (faults.rotateGate) await faults.rotateGate;
      if (devices.get(deviceId)?.tokenHash !== snapshot) return { ok: false, code: "rotation_conflict" };
      const nonceRow = [...nonces.values()].find(item => item.rotationId === rotationId && item.outcome === "consumed");
      if (!nonceRow) return { ok: false, code: "rotation_conflict" };
      if (faults.partialCommitRotate) {
        // Simulates a non-atomic REST batch where only the device UPDATE commits.
        devices.set(deviceId, { ...row, tokenHash: nextTokenHash });
        throw new Error("simulated_partial_rest_batch_commit");
      }
      devices.set(deviceId, { ...row, tokenHash: nextTokenHash });
      nonceRow.outcome = "rotated_unaudited";
      nonceRow.rotatedAt = rotatedAt;
      if (faults.throwAfterRotate) throw new Error("simulated_response_loss_after_commit");
      return { ok: true };
    },
    async markRotationAudited({ rotationId }) {
      calls.push({ type: "audited", rotationId });
      if (faults.failMarkAudited) throw new Error("simulated_audited_mark_failure");
      const row = [...nonces.values()].find(item => item.rotationId === rotationId);
      if (!row || row.outcome !== "rotated_unaudited") return false;
      row.outcome = "audited";
      return true;
    },
    async markRotationAuditFailed({ rotationId }) {
      calls.push({ type: "audit_failed", rotationId });
      if (faults.failMarkAuditFailed) throw new Error("simulated_audit_failed_mark_failure");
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
    deviceInfo: { ...OLD_INFO },
    revoked: false
  });
}

async function setup({ repo = memoryRepo(), securityRepository = createMemorySecurityEventRepository(), env = stagingEnv() } = {}) {
  const app = makeApp();
  const verifier = createOwnerAttestation({ secret: ATTESTATION_KEY });
  const bridge = registerDeviceCommandBridge(app, {
    env,
    repository: repo,
    ownerVerifier: verifier,
    securityRepository,
    log: { error() {}, warn() {}, log() {} }
  });
  await bridge.initialize();
  return { app, bridge, verifier, repo, securityRepository };
}

function signedRequest(verifier) {
  const fields = ownerDeviceRotationFields({ deviceId: OWNER_ID });
  const signed = verifier.sign(fields);
  return {
    params: { deviceId: OWNER_ID },
    headers: { authorization: "Bearer " + OPERATOR_TOKEN, "x-correlation-id": "corr-m064-test" },
    body: {
      deviceId: OWNER_ID,
      statement: ownerDeviceRotationStatement(OWNER_ID),
      attestation: signed.attestation
    }
  };
}

const rotate = (app, req) => invoke(app, "POST " + OWNER_DEVICE_ROTATION_ROUTE, req);

function verifyRequest({ ip = "198.51.100.10", token = OLD_TOKEN, body = { deviceId: OWNER_ID } } = {}) {
  const headers = {};
  if (token !== null && token !== undefined) headers.authorization = "Bearer " + token;
  return { ip, headers, body };
}

const verifyCredential = (app, req) => invoke(app, "POST " + OWNER_CREDENTIAL_VERIFY_ROUTE, req);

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

test("M064-D01 REST batch contract is not proven atomic; batch rejection fails closed and the adapter claims no guarantee", async () => {
  const adapterSource = read("d1-device-command-repository.mjs");
  const migrationSource = read("migrations/0040_ax_owner_device_rotation.sql");
  assert.match(adapterSource, /Do not treat REST batch atomicity as proven/);
  assert.match(adapterSource, /documented only for the Workers/);
  assert.match(migrationSource, /actual Cloudflare D1 REST/);
  assert.match(migrationSource, /not proven/);

  const oldHash = digest("mission-064-old-hash-test-only");
  const nextHash = digest("mission-064-next-hash-test-only");
  const rotationId = "rot_mission_064_d01";
  const calls = [];
  let batchBody = null;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    if (!body.batch) {
      return { ok: true, status: 200, async json() { return { success: true, result: [{ results: [{ token_hash: oldHash }] }] }; } };
    }
    batchBody = body.batch;
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: [{ device_id: OWNER_ID }] }, { results: [{ rotation_id: rotationId }] }] }; } };
  };
  const adapter = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-064-test-only-d1-token",
    fetchImpl
  });
  assert.deepEqual(await adapter.rotateDeviceToken({
    deviceId: OWNER_ID,
    nextTokenHash: nextHash,
    rotationId,
    rotatedAt: "2027-01-02T05:00:00.000Z"
  }), { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(Array.isArray(batchBody), true, "adapter still sends the D1 REST batch body");
  assert.equal(batchBody.length, 2);

  const repo = memoryRepo({ throwBeforeRotate: true });
  seed(repo);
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
  assert.equal(res.body.code, "owner_rotation_unavailable");
  assert.equal(Object.hasOwn(res.body, "token"), false);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), true, "batch rejection left the old credential valid");
  assert.equal(repo.devices.get(OWNER_ID).lastSeenAt, OLD_SEEN);
  assert.deepEqual(repo.devices.get(OWNER_ID).deviceInfo, OLD_INFO);
  const row = [...repo.nonces.values()][0];
  assert.equal(row.outcome, "consumed");
  assert.equal(securityRepository._rows.length, 0);
  const replay = await rotate(app, request);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assertNoSecrets(JSON.stringify(res.body) + "\n" + capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN, request.body.attestation.mac], "batch rejection evidence");
});

test("M064-D02 REST batch partial commit is not atomic and leaves the durable nonce outcome ambiguous (blocker)", async () => {
  const oldHash = digest("mission-064-partial-old-hash");
  const nextHash = digest("mission-064-partial-next-hash");
  const rotationId = "rot_mission_064_d02";
  const state = { tokenHash: oldHash, outcome: "consumed" };
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (!body.batch) {
      return { ok: true, status: 200, async json() { return { success: true, result: [{ results: [{ token_hash: state.tokenHash }] }] }; } };
    }
    // Deliberately non-atomic REST behavior: first UPDATE commits, second UPDATE does not, response fails.
    const [next, , expectedOld] = body.batch[0].params;
    if (state.tokenHash === expectedOld) state.tokenHash = next;
    return { ok: false, status: 500, async json() { return { success: false }; } };
  };
  const adapter = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-064-test-only-d1-token",
    fetchImpl
  });
  await assert.rejects(adapter.rotateDeviceToken({
    deviceId: OWNER_ID,
    nextTokenHash: nextHash,
    rotationId,
    rotatedAt: "2027-01-02T05:10:00.000Z"
  }), /batch failed/);
  assert.equal(state.tokenHash, nextHash, "simulated partial commit replaced the token hash");
  assert.equal(state.outcome, "consumed", "simulated partial commit left the nonce outcome ambiguous");

  const repo = memoryRepo({ partialCommitRotate: true });
  seed(repo);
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
  assert.equal(res.body.code, "owner_rotation_unavailable");
  assert.equal(Object.hasOwn(res.body, "token"), false, "no credential delivered after partial commit");
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false, "old credential was invalidated by the partial commit");
  const firstRow = [...repo.nonces.values()][0];
  assert.equal(firstRow.outcome, "consumed", "BLOCKER: nonce says consumed while the device token changed");
  assert.equal(firstRow.rotatedAt, null);
  assert.equal(securityRepository._rows.length, 0);
  const replay = await rotate(app, request);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");

  delete repo.faults.partialCommitRotate;
  const fresh = await rotate(app, signedRequest(verifier));
  assert.equal(fresh.statusCode, 200);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(fresh.body.token, OWNER_ID), true);
  assert.equal([...repo.nonces.values()].filter(item => item.outcome === "audited").length, 1);
  assert.equal([...repo.nonces.values()].filter(item => item.outcome === "consumed").length, 1);
  assertNoSecrets(JSON.stringify(res.body) + "\n" + capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN, request.body.attestation.mac, fresh.body.token], "partial commit evidence");
});

test("M064-D03 ambiguous transport loss after commit does not replay or issue a second credential for the same proof", async () => {
  const repo = memoryRepo({ throwAfterRotate: true });
  seed(repo);
  const { app, verifier, securityRepository } = await setup({ repo });
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let lost;
  try {
    lost = await rotate(app, request);
  } finally {
    capture.restore();
  }
  assert.equal(lost.statusCode, 503);
  assert.equal(lost.body.code, "owner_rotation_unavailable");
  assert.equal(Object.hasOwn(lost.body, "token"), false);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  const row = [...repo.nonces.values()][0];
  assert.equal(row.outcome, "rotated_unaudited");
  assert.ok(row.rotatedAt);
  assert.equal(securityRepository._rows.length, 0);
  const replay = await rotate(app, request);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(Object.hasOwn(replay.body, "token"), false);

  delete repo.faults.throwAfterRotate;
  const fresh = await rotate(app, signedRequest(verifier));
  assert.equal(fresh.statusCode, 200);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(fresh.body.token, OWNER_ID), true);
  assert.equal([...repo.nonces.values()].filter(item => item.outcome === "rotated_unaudited").length, 1);
  assert.equal([...repo.nonces.values()].filter(item => item.outcome === "audited").length, 1);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 1);
  assertNoSecrets(JSON.stringify(lost.body) + JSON.stringify(replay.body) + "\n" + capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN, fresh.body.token, digest(fresh.body.token)], "ambiguous transport evidence");
});

test("M064-D04 replayed attestation and concurrent rotation attempts produce one winner per proof and no duplicate credential", async () => {
  const repo = memoryRepo();
  seed(repo);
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
  assert.deepEqual(duplicate.map(res => res.statusCode).sort(), [200, 403]);
  const duplicateWinner = duplicate.find(res => res.statusCode === 200);
  const duplicateReplay = duplicate.find(res => res.statusCode === 403);
  assert.equal(duplicateReplay.body.code, "owner_attestation_replayed");
  assert.equal(Object.hasOwn(duplicateReplay.body, "token"), false);
  assert.deepEqual(raced.map(res => res.statusCode).sort(), [200, 409]);
  const raceWinner = raced.find(res => res.statusCode === 200);
  const raceLoser = raced.find(res => res.statusCode === 409);
  assert.equal(raceLoser.body.code, "rotation_conflict");
  assert.equal(Object.hasOwn(raceLoser.body, "token"), false);
  assert.equal(repo.nonces.size, 3, "replay consumed no extra nonce; each racing fresh proof spent one");
  const rows = [...repo.nonces.values()];
  assert.equal(rows.filter(row => row.outcome === "audited").length, 2);
  assert.equal(rows.filter(row => row.outcome === "consumed").length, 1);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 2);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(duplicateWinner.body.token, OWNER_ID), false, "an earlier winning credential is invalid after another rotation");
  assert.equal(await repo.verifyDeviceToken(raceWinner.body.token, OWNER_ID), true);
  assert.equal(repo.devices.size, 1);
  assert.equal(repo.devices.get(OWNER_ID).createdAt, OLD_CREATED);
  assert.equal(repo.devices.get(OWNER_ID).lastSeenAt, OLD_SEEN);
  assert.deepEqual(repo.devices.get(OWNER_ID).deviceInfo, OLD_INFO);
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), duplicateWinner.body.token, digest(duplicateWinner.body.token), raceWinner.body.token, digest(raceWinner.body.token), ATTESTATION_KEY, OPERATOR_TOKEN];
  assert.equal(JSON.stringify(duplicateReplay.body).includes(duplicateWinner.body.token), false);
  assert.equal(JSON.stringify(raceLoser.body).includes(raceWinner.body.token), false);
  assertNoSecrets(capture.logs.join("\n"), sensitive, "concurrency logs");
  assertNoSecrets(JSON.stringify(securityRepository._rows), sensitive, "security events");
  assertNoSecrets(JSON.stringify(rows), sensitive, "nonce rows");
});

test("M064-D05 audit persistence and audit completion failures never deliver a credential and keep replay refused", async () => {
  const repo = memoryRepo();
  seed(repo);
  const base = createMemorySecurityEventRepository();
  const failingSecurity = { ...base, async append() { throw new Error("simulated_security_store_unavailable"); } };
  const first = await setup({ repo, securityRepository: failingSecurity });
  const failedRequest = signedRequest(first.verifier);
  const capture = captureLogs();
  let auditFailed;
  try {
    auditFailed = await rotate(first.app, failedRequest);
  } finally {
    capture.restore();
  }
  assert.equal(auditFailed.statusCode, 503);
  assert.equal(auditFailed.body.code, "rotation_audit_incomplete");
  assert.equal(Object.hasOwn(auditFailed.body, "token"), false);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal([...repo.nonces.values()][0].outcome, "audit_failed");
  const replayOne = await rotate(first.app, failedRequest);
  assert.equal(replayOne.statusCode, 403);
  assert.equal(replayOne.body.code, "owner_attestation_replayed");
  assert.equal(failingSecurity._rows.length, 0);

  const repo2 = memoryRepo({ failMarkAudited: true });
  seed(repo2);
  const second = await setup({ repo: repo2 });
  const request2 = signedRequest(second.verifier);
  const markFailed = await rotate(second.app, request2);
  assert.equal(markFailed.statusCode, 503);
  assert.equal(markFailed.body.code, "rotation_audit_incomplete");
  assert.equal(Object.hasOwn(markFailed.body, "token"), false);
  assert.equal(await repo2.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal([...repo2.nonces.values()][0].outcome, "rotated_unaudited");
  assert.equal(second.securityRepository._rows.length, 1);
  const replayTwo = await rotate(second.app, request2);
  assert.equal(replayTwo.statusCode, 403);
  assert.equal(replayTwo.body.code, "owner_attestation_replayed");
  assert.equal(Object.hasOwn(replayTwo.body, "token"), false);
  assertNoSecrets(JSON.stringify(auditFailed.body) + JSON.stringify(markFailed.body) + "\n" + capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN, request2.body.attestation.mac], "audit failure evidence");
});

test("M064-D06 normal rotation issues one new credential, invalidates the old one, preserves identity and leaks no material", async () => {
  const repo = memoryRepo();
  seed(repo);
  const { app, verifier, securityRepository } = await setup({ repo });
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let res;
  try {
    res = await rotate(app, request);
  } finally {
    capture.restore();
  }
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["pragma"], "no-cache");
  assert.equal(typeof res.body.token, "string");
  assert.ok(res.body.token.length >= 40);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(res.body.token, OWNER_ID), true);
  assert.equal(repo.devices.size, 1);
  const device = repo.devices.get(OWNER_ID);
  assert.equal(device.createdAt, OLD_CREATED);
  assert.equal(device.lastSeenAt, OLD_SEEN);
  assert.deepEqual(device.deviceInfo, OLD_INFO);
  const nonceRow = [...repo.nonces.values()][0];
  assert.equal(nonceRow.outcome, "audited");
  assert.ok(nonceRow.rotatedAt);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 1);
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), res.body.token, digest(res.body.token), ATTESTATION_KEY, OPERATOR_TOKEN, request.body.attestation.mac, nonceRow.nonce];
  assertNoSecrets(capture.logs.join("\n"), sensitive, "rotation logs");
  assertNoSecrets(JSON.stringify(securityRepository._rows), sensitive, "rotation security events");
  assertNoSecrets(JSON.stringify(nonceRow), sensitive.filter(value => value !== nonceRow.nonce), "rotation nonce row");
  assert.equal(JSON.stringify(nonceRow).toLowerCase().includes("token_hash"), false);
});

test("M064-A01 read-only credential verification authenticates without any device write and gives one uniform auth refusal", async () => {
  const repo = memoryRepo();
  seed(repo);
  repo.devices.set("revoked-phone", {
    deviceId: "revoked-phone",
    tokenHash: digest(OLD_TOKEN),
    createdAt: OLD_CREATED,
    lastSeenAt: OLD_SEEN,
    deviceInfo: { ...OLD_INFO },
    revoked: true
  });
  const { app, securityRepository } = await setup({ repo });
  const capture = captureLogs();
  let ok;
  let wrongToken;
  let unknownDevice;
  let revokedDevice;
  let invalidId;
  let missingToken;
  let malformedExtra;
  let malformedBody;
  let malformedMissing;
  let malformedType;
  try {
    ok = await verifyCredential(app, verifyRequest({ ip: "198.51.100.21" }));
    wrongToken = await verifyCredential(app, verifyRequest({ ip: "198.51.100.22", token: "wrong-token-test-only" }));
    unknownDevice = await verifyCredential(app, verifyRequest({ ip: "198.51.100.23", token: OLD_TOKEN, body: { deviceId: OTHER_ID } }));
    revokedDevice = await verifyCredential(app, verifyRequest({ ip: "198.51.100.24", token: OLD_TOKEN, body: { deviceId: "revoked-phone" } }));
    invalidId = await verifyCredential(app, verifyRequest({ ip: "198.51.100.25", token: OLD_TOKEN, body: { deviceId: "bad id" } }));
    missingToken = await verifyCredential(app, verifyRequest({ ip: "198.51.100.26", token: null }));
    malformedExtra = await verifyCredential(app, verifyRequest({ ip: "198.51.100.27", body: { deviceId: OWNER_ID, details: { model: "x" } } }));
    malformedBody = await verifyCredential(app, invokeRequest({ ip: "198.51.100.28", headers: {}, body: null }));
    malformedMissing = await verifyCredential(app, invokeRequest({ ip: "198.51.100.29", headers: {}, body: {} }));
    malformedType = await verifyCredential(app, invokeRequest({ ip: "198.51.100.30", headers: {}, body: { deviceId: 123 } }));
  } finally {
    capture.restore();
  }
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body, { ok: true, verified: true, deviceId: OWNER_ID });
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(ok.headers["pragma"], "no-cache");
  assert.equal(repo.verifyCalls, 4, "only valid-shape requests with a token call the store");
  assert.equal(repo.touchCalls, 0, "verification never updates last_seen_at");
  assert.equal(repo.updateInfoCalls, 0, "verification never updates device_json or heartbeat state");
  assert.equal(repo.nonces.size, 0, "verification never consumes or records a rotation nonce");
  assert.equal(repo.calls.length, 0, "verification performs no rotation or audit write");
  assert.equal(securityRepository._rows.length, 0, "verification records no security event");
  assert.equal(repo.devices.get(OWNER_ID).lastSeenAt, OLD_SEEN);
  assert.deepEqual(repo.devices.get(OWNER_ID).deviceInfo, OLD_INFO);
  assert.equal(repo.devices.get("revoked-phone").lastSeenAt, OLD_SEEN);

  const refusal = { ok: false, error: "Paired device authentication required." };
  for (const res of [wrongToken, unknownDevice, revokedDevice, invalidId, missingToken]) {
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, refusal, "all authentication failures are indistinguishable");
  }
  for (const res of [malformedExtra, malformedBody, malformedMissing, malformedType]) {
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { ok: false, error: "A deviceId is required." });
  }
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN];
  assertNoSecrets(capture.logs.join("\n"), sensitive, "credential verification logs");
  assertNoSecrets(JSON.stringify([ok.body, wrongToken.body, unknownDevice.body, revokedDevice.body, invalidId.body, missingToken.body]), sensitive, "credential verification responses");

  const productionRepo = memoryRepo();
  seed(productionRepo);
  const production = await setup({ repo: productionRepo, env: stagingEnv({ HABITAT_ENVIRONMENT: "production" }) });
  const prodRes = await verifyCredential(production.app, verifyRequest({
    ip: "198.51.100.31",
    token: OLD_TOKEN,
    body: { deviceId: OWNER_ID }
  }));
  assert.equal(prodRes.statusCode, 403);
  assert.equal(prodRes.body.code, "staging_environment_required");
  assert.equal(productionRepo.verifyCalls, 0);
  assert.equal(productionRepo.touchCalls + productionRepo.updateInfoCalls + productionRepo.calls.length, 0);
  assert.equal(productionRepo.devices.get(OWNER_ID).lastSeenAt, OLD_SEEN);
});

function invokeRequest(req) { return req; }

test("M064-A02 read-only verification is rate limited per client and the bounded limiter fails closed", async () => {
  const repo = memoryRepo();
  seed(repo);
  const { app } = await setup({ repo });
  for (let index = 0; index < OWNER_CREDENTIAL_VERIFY_LIMIT; index += 1) {
    const res = await verifyCredential(app, verifyRequest({ ip: "198.51.100.77", token: null }));
    assert.equal(res.statusCode, 401, "attempt " + (index + 1) + " is authenticated as missing before the limit");
  }
  const limited = await verifyCredential(app, verifyRequest({ ip: "198.51.100.77", token: null }));
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.body.ok, false);
  assert.match(limited.headers["retry-after"], /^\d+$/);
  assert.equal(repo.verifyCalls, 0, "missing-token requests never reach the credential store");
  const otherClient = await verifyCredential(app, verifyRequest({ ip: "198.51.100.78", token: OLD_TOKEN }));
  assert.equal(otherClient.statusCode, 200, "the limiter is per client and another client is not blocked");
  assert.equal(repo.verifyCalls, 1);

  let now = 10_000;
  const limiter = createOwnerCredentialVerifyLimiter({ limit: 3, windowMs: 1_000, maxKeys: 2, now: () => now });
  assert.equal(limiter.consume("client-a").allowed, true);
  assert.equal(limiter.consume("client-b").allowed, true);
  const full = limiter.consume("client-c");
  assert.equal(full.allowed, false, "new client is refused while the bounded map is full of live buckets");
  assert.equal(limiter.consume("client-a").allowed, true);
  assert.equal(limiter.consume("client-a").allowed, true);
  const over = limiter.consume("client-a");
  assert.equal(over.allowed, false);
  assert.ok(over.retryAfterMs > 0);
  now = 11_001;
  assert.equal(limiter.consume("client-c").allowed, true, "expired buckets are pruned and capacity is reused");
  assert.ok(limiter.size() <= 2);
  assert.equal(JSON.stringify(limiter.consume("client-d")).includes("client"), false, "limiter results contain no client identifier");
});

test("M064-A03 Android import uses the read-only verification route and keeps local credential safeguards", () => {
  const bridge = read("app/src/main/java/com/habitat/AndroidDeviceBridge.kt");
  const main = read("app/src/main/java/com/habitat/MainActivity.kt");
  const helper = read("app/src/main/java/com/habitat/OwnerCredentialImport.kt");
  const helperTest = read("app/src/test/java/com/habitat/OwnerCredentialImportTest.kt");
  const manifest = read("app/src/main/AndroidManifest.xml");
  const backupRules = read("app/src/main/res/xml/backup_rules.xml");
  const extractionRules = read("app/src/main/res/xml/data_extraction_rules.xml");
  const policy = read("ax-route-policy.mjs");
  const serverBridge = read("device-command-bridge.mjs");

  assert.match(policy, /\{ method: "POST", pattern: "\/device\/credential\/verify", level: "authenticated"/);

  const verifyStart = bridge.indexOf("private fun verifyRotatedCredential");
  const importStart = bridge.indexOf("fun importRotatedCredential(token: String): Boolean");
  const clearStart = bridge.indexOf("@Synchronized\n    fun clearCredentials()");
  const storeStart = bridge.indexOf("private fun storeToken(token: String): Boolean");
  assert.ok(storeStart > -1 && storeStart < verifyStart && importStart > verifyStart && clearStart > importStart);
  const verifyBlock = bridge.slice(verifyStart, importStart);
  const importBlock = bridge.slice(importStart, clearStart);
  const storeBlock = bridge.slice(storeStart, verifyStart);
  const clearBlock = bridge.slice(clearStart, bridge.indexOf("fun start()", clearStart));
  const heartbeatStart = bridge.indexOf("private fun sendHeartbeat(token: String)");
  const heartbeatBlock = bridge.slice(heartbeatStart, bridge.indexOf("private fun pollOnce()", heartbeatStart));

  assert.match(verifyBlock, /OwnerCredentialImport\.isPinnedStagingBaseUrl\(BASE_URL\)/);
  assert.match(verifyBlock, /request\(\s*"POST",\s*"\/device\/credential\/verify",\s*candidate,\s*JSONObject\(\)\.put\("deviceId", existingDeviceId\)\s*\)/);
  assert.equal(verifyBlock.includes("/device/heartbeat"), false, "verification no longer calls the mutating heartbeat route");
  assert.equal(verifyBlock.includes("details"), false, "verification sends no heartbeat metadata");
  assert.equal(verifyBlock.includes("deviceDetails()"), false, "verification reads no device heartbeat state");
  assert.match(verifyBlock, /response\.optBoolean\("ok", false\) &&\s*response\.optBoolean\("verified", false\) &&\s*response\.optString\("deviceId", ""\) == existingDeviceId/);
  assert.match(verifyBlock, /catch \(_: Throwable\) \{\s*false\s*\}/);
  assert.equal(/Log\.[a-z]+\(|println\(|printStackTrace\(|ClipboardManager|Toast/.test(verifyBlock), false);
  assert.match(heartbeatBlock, /request\("POST", "\/device\/heartbeat", token, JSONObject\(\)\.put\("deviceId", deviceId\)\.put\("details", deviceDetails\(\)\)\)/, "heartbeat keeps its existing metadata behavior for normal polling");

  assert.match(importBlock, /prefs\.getString\("device_id", null\)/);
  assert.match(importBlock, /OwnerCredentialImport\.existingDeviceId/);
  assert.equal(/putString\(\s*"device_id"|remove\(\s*"device_id"/.test(importBlock), false);
  assert.match(importBlock, /previousSnapshot = prefs\.getString\("encrypted_token", null\)/);
  assert.ok(importBlock.indexOf("verifyRotatedCredential(clean, existingDeviceId)") < importBlock.indexOf("synchronized(CREDENTIAL_STORE_LOCK)"));
  assert.ok(importBlock.indexOf("verifyRotatedCredential(clean, existingDeviceId)") < importBlock.indexOf('.putString("encrypted_token"'));
  assert.match(importBlock, /prefs\.getString\("encrypted_token", null\) != previousSnapshot/);
  assert.match(importBlock, /Cipher\.getInstance\("AES\/GCM\/NoPadding"\)/);
  assert.match(importBlock, /cipher\.init\(Cipher\.ENCRYPT_MODE, getOrCreateKey\(\)\)/);
  assert.match(importBlock, /\.commit\(\)/);
  assert.match(importBlock, /if \(!committed\)/);
  assert.match(importBlock, /restore\.putString\("encrypted_token", previousSnapshot\)/);
  assert.match(importBlock, /restore\.remove\("encrypted_token"\)/);
  assert.equal(importBlock.includes("clearCredentials"), false);
  assert.equal(/Log\.[a-z]+\(|println\(|printStackTrace\(|ClipboardManager|Toast/.test(importBlock), false);
  assert.match(storeBlock, /synchronized\(CREDENTIAL_STORE_LOCK\)/);
  assert.match(clearBlock, /synchronized\(CREDENTIAL_STORE_LOCK\)/);
  assert.equal(/putString\(\s*"device_id"|remove\(\s*"device_id"/.test(clearBlock), false);

  assert.match(helper, /fun existingDeviceId\(input: String\?\): String\?/);
  assert.match(helper, /fun isPinnedStagingBaseUrl\(url: String\?\): Boolean/);
  assert.equal(helper.includes("https://"), false);
  assert.match(helperTest, /requiresExistingPairedDeviceIdAndNeverCreatesIdentity/);
  assert.match(helperTest, /verificationIsPinnedToExactStagingHttpsOrigin/);

  assert.match(main, /paste the new one-time value here\. The phone verifies it with a read-only staging credential check before storing it/);
  assert.match(main, /importStatus\.text = "Verifying with pinned staging \(read-only\), then encrypting and storing\.\.\."/);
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
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(backupRules, /exclude domain="sharedpref" path="habitat_ax_device_bridge\.xml"/);
  assert.match(extractionRules, /exclude domain="sharedpref" path="habitat_ax_device_bridge\.xml"/);

  const verifyRouteStart = serverBridge.indexOf("const requireCredentialVerifyDevice = markAuth");
  const verifyRouteEnd = serverBridge.indexOf("app.get(\"/ax/device/devices\"", verifyRouteStart);
  assert.ok(verifyRouteStart > -1 && verifyRouteEnd > verifyRouteStart);
  const verifyRoute = serverBridge.slice(verifyRouteStart, verifyRouteEnd);
  assert.match(verifyRoute, /store\.verifyDeviceToken\(token, deviceId\)/);
  assert.match(verifyRoute, /AUTH_LEVELS\.AUTHENTICATED, "requireCredentialVerifyDevice"/);
  assert.equal(verifyRoute.includes("touchDevice"), false);
  assert.equal(verifyRoute.includes("updateDeviceInfo"), false);
  assert.equal(verifyRoute.includes("securityEvents"), false);
  assert.equal(verifyRoute.includes("consumeRotationNonce"), false);
  assert.match(verifyRoute, /app\.post\(OWNER_CREDENTIAL_VERIFY_ROUTE, requireOwnerRotationStaging, requireOwnerCredentialVerifyRateLimit, requireStore, requireCredentialVerifyDevice, async/);
});
