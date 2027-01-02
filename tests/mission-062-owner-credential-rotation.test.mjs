import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { createSecurityEventService } from "../ax-security-events.mjs";
import { createMemorySecurityEventRepository } from "../ax-security-event-repository.mjs";
import {
  OWNER_DEVICE_ROTATION_ROUTE,
  OWNER_DEVICE_ROTATION_TTL_MS,
  ownerDeviceRotationAllowed,
  ownerDeviceRotationFields,
  ownerDeviceRotationServiceDecision,
  ownerDeviceRotationStatement,
  rotationStatementHash,
  validateOwnerDeviceRotationTarget
} from "../ax-owner-device-rotation.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

// Public staging identifiers and test-only fixture secrets. No live credential is used.
const STAGING_ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DB = "3a906029-bc64-4e2a-b648-163e34a2d502";
const STAGING_COMMIT = "7be5332d5681221377422029eb9a53efb9032928";
const STAGING_URL = "https://habitat-staging-e3ie.onrender.com";
const OWNER_ID = "s26-ultra";
const OTHER_ID = "other-phone";
const ATTESTATION_KEY = "mission-062-test-only-attestation-key-0123456789";
const OPERATOR_TOKEN = "mission-062-operator-test-only";
const BRIDGE_TOKEN = "mission-062-bridge-test-only";
const OLD_CREATED = "2026-12-01T00:00:00.000Z";
const OLD_SEEN = "2026-12-10T00:00:00.000Z";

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
    HABITAT_AX_BRIDGE_TOKEN: BRIDGE_TOKEN,
    ...overrides
  };
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; }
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

async function invoke(app, key, req) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route exists: " + key);
  const res = responseRecorder();
  let index = 0;
  const next = () => { index += 1; };
  while (index < handlers.length) {
    let called = false;
    await handlers[index](req, res, () => { called = true; next(); });
    if (!called) break;
  }
  return res;
}

function memoryDeviceRepository(faults = {}) {
  const commands = new Map();
  const pairings = new Map();
  const devices = new Map();
  const rotationNonces = new Map();
  const rotationCalls = [];
  const repo = {
    durable: true,
    pairings,
    devices,
    rotationNonces,
    rotationCalls,
    faults,
    async initialize() {},
    async createPairing(row) { pairings.set(row.codeHash, { ...row, deviceId: row.deviceId || "*", consumedAt: null }); },
    async seedBootstrapPairing(row) { if (!pairings.has(row.codeHash)) pairings.set(row.codeHash, { ...row, deviceId: "*", consumedAt: null }); },
    async consumePairing({ codeHash, deviceId, consumedAt }) {
      const row = pairings.get(codeHash);
      if (!row || (row.deviceId !== deviceId && row.deviceId !== "*") || row.consumedAt || row.expiresAt <= consumedAt) return false;
      row.deviceId = deviceId;
      row.consumedAt = consumedAt;
      return true;
    },
    async findPairing({ codeHash }) {
      const row = pairings.get(codeHash);
      if (!row) return null;
      return { codeHash: row.codeHash, deviceId: row.deviceId, createdAt: row.createdAt, expiresAt: row.expiresAt, consumedAt: row.consumedAt || null };
    },
    async latestPairing({ deviceId = null } = {}) {
      const rows = [...pairings.values()].filter(row => !deviceId || row.deviceId === deviceId);
      const row = rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      return row ? { deviceId: row.deviceId, createdAt: row.createdAt, expiresAt: row.expiresAt, consumedAt: row.consumedAt || null } : null;
    },
    async registerDevice({ deviceId, tokenHash, createdAt }) {
      const previous = devices.get(deviceId);
      devices.set(deviceId, {
        deviceId,
        tokenHash,
        createdAt,
        lastSeenAt: null,
        deviceInfo: null,
        revoked: false,
        previousTokenHash: previous?.tokenHash || null
      });
    },
    async verifyDeviceToken(token, deviceId) {
      const row = devices.get(deviceId);
      return Boolean(row && !row.revoked && row.tokenHash === digest(token));
    },
    async isDevicePaired(deviceId) { const row = devices.get(deviceId); return Boolean(row && !row.revoked); },
    async touchDevice(deviceId, seenAt) { const row = devices.get(deviceId); if (row && !row.revoked) row.lastSeenAt = seenAt; },
    async updateDeviceInfo(deviceId, seenAt, details) { const row = devices.get(deviceId); if (row && !row.revoked) { row.lastSeenAt = seenAt; row.deviceInfo = details; } },
    async listDevices() {
      return [...devices.values()].map(row => ({
        device_id: row.deviceId,
        created_at: row.createdAt,
        last_seen_at: row.lastSeenAt,
        device_json: row.deviceInfo ? JSON.stringify(row.deviceInfo) : null,
        revoked_at: row.revoked ? "revoked" : null
      }));
    },
    async revokeDevice(deviceId) { const row = devices.get(deviceId); if (row) row.revoked = true; },
    async consumeRotationNonce(row) {
      rotationCalls.push({ type: "consume", ...row });
      if (faults.failNonce) throw new Error("simulated_nonce_storage_failure");
      const key = row.keyId + ":" + row.nonce;
      if (rotationNonces.has(key)) return false;
      rotationNonces.set(key, { ...row, outcome: "consumed", rotatedAt: null });
      return true;
    },
    async rotateDeviceToken({ deviceId, nextTokenHash, rotationId, rotatedAt }) {
      rotationCalls.push({ type: "rotate", deviceId, nextTokenHash, rotationId, rotatedAt });
      if (faults.throwBeforeRotate) throw new Error("simulated_rotate_storage_failure");
      if (faults.failRotateBeforeUpdate) return { ok: false, code: "rotation_conflict" };
      const row = devices.get(deviceId);
      if (!row || row.revoked) return { ok: false, code: "device_not_paired" };
      const snapshot = row.tokenHash;
      if (faults.rotateGate) await faults.rotateGate;
      if (devices.get(deviceId)?.tokenHash !== snapshot) {
        return { ok: false, code: "rotation_conflict" };
      }
      const nonceRow = [...rotationNonces.values()].find(item => item.rotationId === rotationId && item.outcome === "consumed");
      if (!nonceRow) return { ok: false, code: "rotation_conflict" };
      // Simulated D1 batch: device hash and nonce outcome commit together.
      devices.set(deviceId, { ...row, previousTokenHash: snapshot, tokenHash: nextTokenHash });
      nonceRow.outcome = "rotated_unaudited";
      nonceRow.rotatedAt = rotatedAt;
      if (faults.throwAfterRotate) throw new Error("simulated_response_loss_after_update");
      return { ok: true };
    },
    async markRotationAudited({ rotationId }) {
      rotationCalls.push({ type: "audit", rotationId });
      if (faults.failMarkAudited || faults.failAllMarks) throw new Error("simulated_audit_mark_failure");
      const row = [...rotationNonces.values()].find(item => item.rotationId === rotationId);
      if (!row || row.outcome !== "rotated_unaudited") return false;
      row.outcome = "audited";
      return true;
    },
    async markRotationAuditFailed({ rotationId }) {
      rotationCalls.push({ type: "audit_failed", rotationId });
      if (faults.failMarkAuditFailed || faults.failAllMarks) throw new Error("simulated_audit_failure_mark_error");
      const row = [...rotationNonces.values()].find(item => item.rotationId === rotationId);
      if (!row || row.outcome !== "rotated_unaudited") return false;
      row.outcome = "audit_failed";
      return true;
    },
    async enqueue(row) { commands.set(row.id, structuredClone(row)); },
    async claimNext(deviceId) {
      const row = [...commands.values()].find(item => item.deviceId === deviceId && item.status === "queued");
      if (!row) return null;
      row.status = "claimed";
      return structuredClone(row);
    },
    async complete({ id, deviceId, result, completedAt }) {
      const row = commands.get(id);
      if (!row || row.deviceId !== deviceId || row.status !== "claimed") return false;
      Object.assign(row, { status: "completed", result, completedAt });
      return true;
    },
    async get(id) { return commands.get(id) || null; },
    async listCommands({ deviceId = null, limit = 20 } = {}) {
      return [...commands.values()].filter(row => !deviceId || row.deviceId === deviceId).slice(0, limit);
    }
  };
  return repo;
}

function seedPairedDevice(repo, deviceId, token, info = { model: "SM-S948U1" }) {
  repo.devices.set(deviceId, {
    deviceId,
    tokenHash: digest(token),
    createdAt: OLD_CREATED,
    lastSeenAt: OLD_SEEN,
    deviceInfo: info,
    revoked: false,
    previousTokenHash: null
  });
}

async function setupRotation({ repo = memoryDeviceRepository(), env = stagingEnv(), now = () => Date.now(), ownerVerifier = null, includeSecurity = true, securityRepository: securityRepositoryOverride = null } = {}) {
  const app = makeApp();
  const verifier = ownerVerifier || createOwnerAttestation({ secret: ATTESTATION_KEY, now });
  const securityRepository = includeSecurity ? (securityRepositoryOverride || createMemorySecurityEventRepository()) : null;
  const bridge = registerDeviceCommandBridge(app, {
    env,
    repository: repo,
    ownerVerifier: verifier,
    ...(includeSecurity ? { securityRepository } : {}),
    log: { error() {}, warn() {}, log() {} }
  });
  await bridge.initialize();
  const securityEvents = securityRepository ? createSecurityEventService({ repository: securityRepository, log: { error() {} } }) : null;
  return { app, bridge, repo, verifier, securityRepository, securityEvents };
}

function signedRequest(verifier, { deviceId = OWNER_ID, token = OPERATOR_TOKEN, statement = null, fields = {}, attestation = undefined } = {}) {
  const canonicalFields = ownerDeviceRotationFields({ deviceId });
  const signed = verifier.sign({ ...canonicalFields, ...fields });
  return {
    params: { deviceId },
    headers: { authorization: "Bearer " + token, "x-correlation-id": "corr-m062-test" },
    body: {
      deviceId,
      statement: statement ?? ownerDeviceRotationStatement(deviceId),
      attestation: attestation ?? signed.attestation
    }
  };
}

async function rotate(app, request) {
  return invoke(app, "POST " + OWNER_DEVICE_ROTATION_ROUTE, request);
}

function assertNoCredentialMaterial(text, secrets, label) {
  for (const secret of secrets.filter(Boolean)) {
    assert.equal(String(text).includes(secret), false, label + " must not contain credential material");
  }
}

test("M062-S01 staging target validation is exact and production fails closed", async () => {
  assert.deepEqual(validateOwnerDeviceRotationTarget(stagingEnv()), { ok: true, code: null });
  const refused = [
    ["production environment", { HABITAT_ENVIRONMENT: "production" }, "staging_environment_required"],
    ["missing environment", { HABITAT_ENVIRONMENT: "" }, "staging_environment_required"],
    ["production database", { HABITAT_D1_DATABASE_ID: PRODUCTION_DB }, "production_database_refused"],
    ["unpinned staging database", { HABITAT_D1_DATABASE_ID: "11111111-1111-4111-8111-111111111111" }, "staging_id_not_pinned"],
    ["staging database mismatch", { HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_DB }, "staging_database_mismatch"],
    ["unpinned account", { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) }, "account_id_not_pinned"],
    ["production guard mismatch", { HABITAT_PRODUCTION_D1_DATABASE_ID: "22222222-2222-4222-8222-222222222222" }, "production_guard_mismatch"],
    ["wrong base url", { HABITAT_BASE_URL: "https://habitat-1-szzd.onrender.com" }, "staging_base_url_not_pinned"],
    ["expected commit missing", { HABITAT_EXPECTED_STAGING_COMMIT: "" }, "expected_staging_commit_required"],
    ["expected commit short", { HABITAT_EXPECTED_STAGING_COMMIT: STAGING_COMMIT.slice(0, 12) }, "expected_staging_commit_required"],
    ["deployed commit mismatch", { RENDER_GIT_COMMIT: "a".repeat(40) }, "staging_commit_mismatch"],
    ["deployed commit missing", { RENDER_GIT_COMMIT: "" }, "deployed_staging_commit_required"]
  ];
  for (const [label, overrides, code] of refused) {
    const result = validateOwnerDeviceRotationTarget(stagingEnv(overrides));
    assert.equal(result.ok, false, label);
    assert.equal(result.code, code, label);
  }
  assert.equal(ownerDeviceRotationAllowed(stagingEnv(), OWNER_ID), true);
  assert.equal(ownerDeviceRotationAllowed(stagingEnv(), OTHER_ID), false);
  assert.equal(ownerDeviceRotationAllowed(stagingEnv({ HABITAT_OWNER_DEVICE_ID: "", HABITAT_OWNER_DEVICE_IDS: "*" }), OWNER_ID), false);
  assert.deepEqual(ownerDeviceRotationServiceDecision({ headers: { authorization: "Bearer " + OPERATOR_TOKEN }, env: stagingEnv() }), { ok: true, actor: "operator" });
  assert.equal(ownerDeviceRotationServiceDecision({ headers: { authorization: "Bearer " + BRIDGE_TOKEN }, env: stagingEnv() }).actor, "ax:bridge");
  assert.equal(ownerDeviceRotationServiceDecision({ headers: { authorization: "Bearer " + OPERATOR_TOKEN }, env: stagingEnv({ HABITAT_AX_COMMAND_TOKEN: OPERATOR_TOKEN, HABITAT_OPERATOR_TOKEN: "", HABITAT_AX_BRIDGE_TOKEN: "" }) }).status, 503);

  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "old-device-token-test-only");
  const { app, verifier } = await setupRotation({ repo, env: stagingEnv({ HABITAT_ENVIRONMENT: "production" }) });
  const denied = await rotate(app, signedRequest(verifier));
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, "staging_environment_required");
  assert.equal(repo.rotationCalls.length, 0, "no nonce or token mutation on a production target");
  assert.equal(await repo.verifyDeviceToken("old-device-token-test-only", OWNER_ID), true);
});

test("M062-C01 attestation cryptographically binds operation, device ID and statement hash", () => {
  const verifier = createOwnerAttestation({ secret: ATTESTATION_KEY });
  const ownerFields = ownerDeviceRotationFields({ deviceId: OWNER_ID });
  const signed = verifier.sign(ownerFields);
  assert.equal(signed.ok, true);
  assert.equal(verifier.verify(ownerDeviceRotationFields({ deviceId: OTHER_ID }), signed.attestation).ok, false, "wrong device binding fails");
  assert.equal(verifier.verify({ ...ownerFields, statementHash: rotationStatementHash("different statement") }, signed.attestation).ok, false, "wrong statement hash fails");
  assert.equal(verifier.verify({ ...ownerFields, operation: "memory.put" }, signed.attestation).ok, false, "wrong operation fails");
  assert.equal(verifier.verify(ownerFields, signed.attestation).ok, true, "exact binding succeeds");
  assert.equal(verifier.verify(ownerFields, signed.attestation).code, "owner_attestation_replayed");
});

test("M062-A01 missing, malformed, tampered and unauthorized rotation requests are refused before mutation", async () => {
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "old-device-token-test-only");
  const { app, verifier } = await setupRotation({ repo });
  const oldToken = "old-device-token-test-only";
  const base = signedRequest(verifier);
  const cases = [
    ["no service token", { ...base, headers: {} }, 401, "rotation_service_required"],
    ["wrong service token", { ...base, headers: { authorization: "Bearer wrong-service-token" } }, 401, "rotation_service_invalid"],
    ["command token only", { ...base, headers: { authorization: "Bearer command-token-not-allowed" } }, 401, "rotation_service_invalid"],
    ["missing attestation", { ...base, body: { deviceId: OWNER_ID, statement: ownerDeviceRotationStatement(OWNER_ID) } }, 403, "owner_attestation_required"],
    ["null attestation", { ...base, body: { ...base.body, attestation: null } }, 403, "owner_attestation_required"],
    ["malformed attestation", { ...base, body: { ...base.body, attestation: { v: 1 } } }, 403, "owner_attestation_unknown_key"],
    ["tampered mac", { ...base, body: { ...base.body, attestation: { ...base.body.attestation, mac: "0".repeat(64) } } }, 403, "owner_attestation_invalid"],
    ["wrong operation signed", signedRequest(verifier, { fields: { operation: "memory.put" } }), 403, "owner_attestation_invalid"],
    ["wrong statement hash signed", signedRequest(verifier, { fields: { statementHash: rotationStatementHash("unrelated") } }), 403, "owner_attestation_invalid"],
    ["body statement tampered", { ...base, body: { ...base.body, statement: "rotate something else" } }, 400, "rotation_statement_mismatch"],
    ["unexpected field", { ...base, body: { ...base.body, scope: "all" } }, 400, "unexpected_field"]
  ];
  for (const [label, req, status, code] of cases) {
    const res = await rotate(app, req);
    assert.equal(res.statusCode, status, label);
    assert.equal(res.body.code, code, label);
    assert.equal(JSON.stringify(res.body || {}).includes(oldToken), false, label + " response leaks no credential");
  }
  const unknownKeySigner = createOwnerAttestation({ secret: "mission-062-other-test-key-0123456789", keyId: "unknown-key" });
  const unknownKey = await rotate(app, signedRequest(unknownKeySigner));
  assert.equal(unknownKey.statusCode, 403);
  assert.equal(unknownKey.body.code, "owner_attestation_unknown_key");
  assert.equal(repo.rotationCalls.length, 0, "no nonce or rotation call for refused auth");
  assert.equal(repo.rotationNonces.size, 0);
  assert.equal(await repo.verifyDeviceToken(oldToken, OWNER_ID), true);
});

test("M062-A02 revoked attestation keys, expired proofs and replay across restart are refused", async () => {
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "old-device-token-test-only");
  const oldKey = "mission-062-retired-attestation-key-0123456789";
  const keyringVerifier = createOwnerAttestation({
    keys: [
      { keyId: "owner-1", secret: ATTESTATION_KEY, status: "active" },
      { keyId: "owner-retired", secret: oldKey, status: "revoked" }
    ]
  });
  const retiredSigner = createOwnerAttestation({ secret: oldKey, keyId: "owner-retired" });
  const { app } = await setupRotation({ repo, ownerVerifier: keyringVerifier });
  const revoked = await rotate(app, signedRequest(retiredSigner));
  assert.equal(revoked.statusCode, 403);
  assert.equal(revoked.body.code, "owner_attestation_key_revoked");
  assert.equal(repo.rotationCalls.length, 0);

  let clock = 1_700_000_000_000;
  const timedVerifier = createOwnerAttestation({ secret: ATTESTATION_KEY, now: () => clock });
  const timed = await setupRotation({ repo, ownerVerifier: timedVerifier });
  const expiredRequest = signedRequest(timedVerifier);
  clock += OWNER_DEVICE_ROTATION_TTL_MS + 1;
  const expired = await rotate(timed.app, expiredRequest);
  assert.equal(expired.statusCode, 403);
  assert.equal(expired.body.code, "owner_attestation_expired");
  assert.equal(repo.rotationNonces.size, 0, "an expired proof does not spend a nonce");

  clock = 1_700_000_000_000;
  const liveRequest = signedRequest(timedVerifier);
  const first = await rotate(timed.app, liveRequest);
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.ok, true);
  const firstToken = first.body.token;
  assert.equal(typeof firstToken, "string");
  const replay = await rotate(timed.app, liveRequest);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(JSON.stringify(replay.body || {}).includes(firstToken), false, "replay leaks no token");
  assert.equal(await repo.verifyDeviceToken(firstToken, OWNER_ID), true, "replay does not rotate a second time");

  // A restarted process has a fresh in-memory replay store but the same durable nonce table.
  const restarted = await setupRotation({ repo, ownerVerifier: createOwnerAttestation({ secret: ATTESTATION_KEY, now: () => clock }) });
  const durableReplay = await rotate(restarted.app, liveRequest);
  assert.equal(durableReplay.statusCode, 403);
  assert.equal(durableReplay.body.code, "owner_attestation_replayed");
  assert.equal(repo.rotationNonces.size, 1, "durable single-use nonce survives restart");
  assert.equal(await repo.verifyDeviceToken(firstToken, OWNER_ID), true);
});

test("M062-A03 wrong device binding, wrong attestation device, wildcard, non-owner and absent/revoked devices are refused", async () => {
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "s26-old-token-test-only");
  seedPairedDevice(repo, OTHER_ID, "other-old-token-test-only");
  const env = stagingEnv({ HABITAT_OWNER_DEVICE_IDS: OWNER_ID + "," + OTHER_ID });
  const { app, verifier } = await setupRotation({ repo, env });
  const valid = signedRequest(verifier);

  const pathMismatch = await rotate(app, { ...valid, params: { deviceId: OWNER_ID }, body: { ...valid.body, deviceId: OTHER_ID } });
  assert.equal(pathMismatch.statusCode, 400);
  assert.equal(pathMismatch.body.code, "device_binding_mismatch");

  const wildcard = await rotate(app, { ...valid, params: { deviceId: "*" }, body: { ...valid.body, deviceId: "*" } });
  assert.equal(wildcard.statusCode, 400);
  assert.equal(wildcard.body.code, "invalid_device_id");

  const wrongAttestationDevice = await rotate(app, {
    ...valid,
    params: { deviceId: OTHER_ID },
    body: {
      deviceId: OTHER_ID,
      statement: ownerDeviceRotationStatement(OTHER_ID),
      attestation: valid.body.attestation
    }
  });
  assert.equal(wrongAttestationDevice.statusCode, 403);
  assert.equal(wrongAttestationDevice.body.code, "owner_attestation_invalid");

  const nonOwner = await rotate(app, signedRequest(verifier, { deviceId: "not-allowlisted" }));
  assert.equal(nonOwner.statusCode, 403);
  assert.equal(nonOwner.body.code, "not_owner");

  const missing = await rotate(app, signedRequest(verifier, { deviceId: "missing-device" }));
  assert.equal(missing.statusCode, 403);
  assert.equal(missing.body.code, "not_owner");

  const unpairedEnv = stagingEnv({ HABITAT_OWNER_DEVICE_IDS: OWNER_ID + ",unpaired-owner" });
  const unpairedSetup = await setupRotation({ repo, env: unpairedEnv, ownerVerifier: verifier });
  const unpairedAllowed = await rotate(unpairedSetup.app, signedRequest(verifier, { deviceId: "unpaired-owner" }));
  assert.equal(unpairedAllowed.statusCode, 404);
  assert.equal(unpairedAllowed.body.code, "device_not_paired");

  const singleOwner = await setupRotation({ repo, env: stagingEnv({ HABITAT_OWNER_DEVICE_ID: OWNER_ID, HABITAT_OWNER_DEVICE_IDS: "" }), ownerVerifier: verifier });
  repo.devices.get(OWNER_ID).revoked = true;
  const revokedDevice = await rotate(singleOwner.app, signedRequest(verifier, { deviceId: OWNER_ID }));
  assert.equal(revokedDevice.statusCode, 404);
  assert.equal(revokedDevice.body.code, "device_not_paired");
  assert.equal(repo.rotationCalls.length, 0, "no nonce or rotation call for wrong-device or revoked-device refusals");
  assert.equal(await repo.verifyDeviceToken("other-old-token-test-only", OTHER_ID), true);
});

test("M062-A04 success replaces only the target credential once, keeps identity, and writes clean audit evidence", async () => {
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "s26-old-token-test-only", { model: "SM-S948U1", androidRelease: "16" });
  seedPairedDevice(repo, "android-second-device", "second-old-token-test-only", { model: "Pixel Test" });
  const { app, verifier, securityRepository } = await setupRotation({ repo });
  const request = signedRequest(verifier);
  const oldMac = request.body.attestation.mac;
  const oldNonce = request.body.attestation.nonce;
  const capturedLogs = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => capturedLogs.push(args.map(String).join(" "));
  console.error = (...args) => capturedLogs.push(args.map(String).join(" "));
  let res;
  try {
    res = await rotate(app, request);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.deviceId, OWNER_ID);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["pragma"], "no-cache");
  const newToken = res.body.token;
  const newHash = digest(newToken);
  assert.match(newToken, /^[A-Za-z0-9_-]{40,64}$/);
  assert.notEqual(newToken, "s26-old-token-test-only");
  assert.equal(await repo.verifyDeviceToken("s26-old-token-test-only", OWNER_ID), false, "old credential is invalidated");
  assert.equal(await repo.verifyDeviceToken(newToken, OWNER_ID), true, "new credential authenticates");
  const row = repo.devices.get(OWNER_ID);
  assert.equal(row.createdAt, OLD_CREATED, "created_at preserved");
  assert.equal(row.lastSeenAt, OLD_SEEN, "rotation does not rewrite last_seen_at");
  assert.deepEqual(row.deviceInfo, { model: "SM-S948U1", androidRelease: "16" }, "device_json preserved");
  assert.equal(row.revoked, false);
  assert.equal(repo.devices.size, 2, "no new device row created");
  assert.equal(await repo.verifyDeviceToken("second-old-token-test-only", "android-second-device"), true, "other device untouched");
  assert.equal(JSON.stringify(res.body).includes(newHash), false, "response does not expose the stored hash");
  assert.equal(JSON.stringify(res.body).includes(oldMac), false, "response does not expose the attestation MAC");

  const nonceRow = [...repo.rotationNonces.values()][0];
  assert.ok(nonceRow, "durable nonce row exists");
  assert.equal(nonceRow.ownerDeviceId, OWNER_ID);
  assert.equal(nonceRow.operation, "owner.device.rotate");
  assert.equal(nonceRow.outcome, "audited", "nonce row records the fully audited final outcome");
  assert.ok(nonceRow.rotatedAt, "nonce row records completion");
  assertNoCredentialMaterial(JSON.stringify(nonceRow), [newToken, newHash, "s26-old-token-test-only", digest("s26-old-token-test-only"), oldMac, ATTESTATION_KEY], "nonce audit row");
  assert.equal(Object.keys(nonceRow).some(key => /token|credential|mac|secret/i.test(key)), false, "nonce row has no credential columns");

  const events = securityRepository._rows.filter(event => event.category === "credential.rotation");
  assert.equal(events.length, 1, "one durable security audit event");
  assert.equal(events[0].actor, "owner:" + OWNER_ID);
  assert.equal(events[0].outcome, "allowed");
  assertNoCredentialMaterial(JSON.stringify(events[0]), [newToken, newHash, "s26-old-token-test-only", digest("s26-old-token-test-only"), oldMac, ATTESTATION_KEY, OPERATOR_TOKEN, oldNonce], "security audit event");
  assert.equal(JSON.stringify(events[0]).toLowerCase().includes("token_hash"), false);

  assertNoCredentialMaterial(capturedLogs.join("\n"), [newToken, newHash, "s26-old-token-test-only", oldMac, ATTESTATION_KEY, OPERATOR_TOKEN], "captured logs");

  const oldHeartbeat = await invoke(app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer s26-old-token-test-only" },
    body: { deviceId: OWNER_ID, details: { model: "SM-S948U1" } }
  });
  assert.equal(oldHeartbeat.statusCode, 401, "old credential cannot call a device route");
  const newHeartbeat = await invoke(app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer " + newToken },
    body: { deviceId: OWNER_ID, details: { model: "SM-S948U1" } }
  });
  assert.equal(newHeartbeat.statusCode, 200, "new credential works with the same paired device");
  const inventory = await invoke(app, "GET /ax/device/devices", { headers: { authorization: "Bearer " + BRIDGE_TOKEN } });
  assert.equal(inventory.statusCode, 200);
  const inventoryText = JSON.stringify(inventory.body);
  assertNoCredentialMaterial(inventoryText, [newToken, newHash, "s26-old-token-test-only", digest("s26-old-token-test-only")], "device inventory");
  assert.equal(inventoryText.toLowerCase().includes("token_hash"), false);
  const replay = await rotate(app, request);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(replay.headers["cache-control"], "no-store");
  assert.equal(JSON.stringify(replay.body || {}).includes(newToken), false);
});

test("M062-A05 failed storage and nonce failures leave the old credential and pairing intact", async () => {
  const oldToken = "old-device-token-test-only";
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, oldToken);
  const { app, verifier } = await setupRotation({ repo });

  repo.faults.failRotateBeforeUpdate = true;
  const failed = await rotate(app, signedRequest(verifier));
  assert.equal(failed.statusCode, 409);
  assert.equal(failed.body.code, "rotation_conflict");
  assert.equal(JSON.stringify(failed.body || {}).includes("token"), false, "failed response has no raw token");
  assert.equal(await repo.verifyDeviceToken(oldToken, OWNER_ID), true, "old credential still works after failed replacement");
  assert.equal(repo.devices.size, 1);
  assert.equal(repo.devices.get(OWNER_ID).createdAt, OLD_CREATED);
  assert.equal(repo.rotationNonces.size, 1, "failed replacement spends the nonce");
  assert.equal([...repo.rotationNonces.values()][0].outcome, "consumed");
  assert.equal([...repo.rotationNonces.values()][0].rotatedAt, null);
  delete repo.faults.failRotateBeforeUpdate;

  repo.faults.throwBeforeRotate = true;
  const thrown = await rotate(app, signedRequest(verifier));
  assert.equal(thrown.statusCode, 503);
  assert.equal(thrown.body.code, "owner_rotation_unavailable");
  assert.equal(JSON.stringify(thrown.body || {}).includes("token"), false);
  assert.equal(await repo.verifyDeviceToken(oldToken, OWNER_ID), true);
  assert.equal(repo.rotationNonces.size, 2);
  assert.equal([...repo.rotationNonces.values()][1].outcome, "consumed");
  delete repo.faults.throwBeforeRotate;

  repo.faults.failNonce = true;
  const nonceFailed = await rotate(app, signedRequest(verifier));
  assert.equal(nonceFailed.statusCode, 503);
  assert.equal(nonceFailed.body.code, "owner_rotation_unavailable");
  assert.equal(JSON.stringify(nonceFailed.body || {}).includes("token"), false);
  assert.equal(await repo.verifyDeviceToken(oldToken, OWNER_ID), true);
  assert.equal(repo.rotationNonces.size, 2, "nonce insert failure consumes nothing");
  delete repo.faults.failNonce;

  const success = await rotate(app, signedRequest(verifier));
  assert.equal(success.statusCode, 200);
  assert.equal(await repo.verifyDeviceToken(oldToken, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(success.body.token, OWNER_ID), true);
});

test("M062-A06 interrupted rotation after update loses delivery, invalidates old credential and recovers with a fresh proof", async () => {
  const oldToken = "old-device-token-test-only";
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, oldToken, { model: "SM-S948U1" });
  const { app, verifier, securityRepository } = await setupRotation({ repo });
  repo.faults.throwAfterRotate = true;
  const interrupted = await rotate(app, signedRequest(verifier));
  assert.equal(interrupted.statusCode, 503);
  assert.equal(interrupted.body.code, "owner_rotation_unavailable");
  assert.equal(JSON.stringify(interrupted.body || {}).includes("token"), false, "no credential delivered on interruption");
  assert.equal(await repo.verifyDeviceToken(oldToken, OWNER_ID), false, "old credential is already invalid after commit");
  assert.equal(repo.devices.size, 1, "paired device identity is preserved");
  assert.equal(repo.devices.get(OWNER_ID).createdAt, OLD_CREATED);
  assert.deepEqual(repo.devices.get(OWNER_ID).deviceInfo, { model: "SM-S948U1" });
  const nonceRow = [...repo.rotationNonces.values()][0];
  assert.equal(nonceRow.outcome, "rotated_unaudited", "interrupted rotation has an unambiguous token-replaced outcome");
  assert.ok(nonceRow.rotatedAt, "token replacement timestamp is committed with the outcome");
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 0, "no false success audit");
  delete repo.faults.throwAfterRotate;

  const recovered = await rotate(app, signedRequest(verifier));
  assert.equal(recovered.statusCode, 200);
  assert.equal(typeof recovered.body.token, "string");
  assert.equal(await repo.verifyDeviceToken(recovered.body.token, OWNER_ID), true);
  assert.equal(repo.rotationNonces.size, 2);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 1);
});

test("M062-A07 duplicate and concurrent rotation attempts produce one winner and one new credential", async () => {
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "old-device-token-test-only");
  const { app, verifier, securityRepository } = await setupRotation({ repo });

  const duplicateRequest = signedRequest(verifier);
  const duplicate = await Promise.all([rotate(app, duplicateRequest), rotate(app, duplicateRequest)]);
  const duplicateStatuses = duplicate.map(res => res.statusCode).sort();
  assert.deepEqual(duplicateStatuses, [200, 403]);
  const duplicateTokens = duplicate.filter(res => res.statusCode === 200).map(res => res.body.token);
  assert.equal(duplicateTokens.length, 1);
  const replay = duplicate.find(res => res.statusCode === 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(JSON.stringify(replay.body || {}).includes(duplicateTokens[0]), false);
  assert.equal(repo.rotationNonces.size, 1);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 1);

  // Two distinct valid proofs racing at the repository conditional update: one wins, one conflicts.
  let release;
  repo.faults.rotateGate = new Promise(resolve => { release = resolve; });
  const firstRequest = signedRequest(verifier);
  const secondRequest = signedRequest(verifier);
  const pending = [rotate(app, firstRequest), rotate(app, secondRequest)];
  await new Promise(resolve => setTimeout(resolve, 25));
  release();
  const raced = await Promise.all(pending);
  delete repo.faults.rotateGate;
  const raceStatuses = raced.map(res => res.statusCode).sort();
  assert.deepEqual(raceStatuses, [200, 409]);
  const winner = raced.find(res => res.statusCode === 200);
  const loser = raced.find(res => res.statusCode === 409);
  assert.equal(typeof winner.body.token, "string");
  assert.equal(loser.body.code, "rotation_conflict");
  assert.equal(JSON.stringify(loser.body || {}).includes(winner.body.token), false);
  assert.equal(repo.rotationNonces.size, 3, "both racing nonces were consumed; the loser needs a fresh proof");
  const raceNonces = [...repo.rotationNonces.values()];
  assert.equal(raceNonces.filter(row => row.outcome === "audited").length, 2);
  assert.equal(raceNonces.filter(row => row.outcome === "consumed").length, 1);
  assert.equal(await repo.verifyDeviceToken("old-device-token-test-only", OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(winner.body.token, OWNER_ID), true);
  assert.equal(repo.devices.size, 1);
  assert.equal(securityRepository._rows.filter(event => event.category === "credential.rotation").length, 2, "only the two winning rotations audited as success");
});

test("M062-A08 missing audit storage refuses rotation before any mutation", async () => {
  const repo = memoryDeviceRepository();
  seedPairedDevice(repo, OWNER_ID, "old-device-token-test-only");
  const { app, verifier } = await setupRotation({ repo, includeSecurity: false });
  const res = await rotate(app, signedRequest(verifier));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "rotation_audit_unavailable");
  assert.equal(repo.rotationCalls.length, 0);
  assert.equal(await repo.verifyDeviceToken("old-device-token-test-only", OWNER_ID), true);
});

test("M062-A09 Android import is Keystore-encrypted, masked, screenshot-blocked and preserves pairing on failure", () => {
  const bridge = read("app/src/main/java/com/habitat/AndroidDeviceBridge.kt");
  const main = read("app/src/main/java/com/habitat/MainActivity.kt");
  const helper = read("app/src/main/java/com/habitat/OwnerCredentialImport.kt");
  const testHelper = read("app/src/test/java/com/habitat/OwnerCredentialImportTest.kt");
  const manifest = read("app/src/main/AndroidManifest.xml");
  const backupRules = read("app/src/main/res/xml/backup_rules.xml");
  const extractionRules = read("app/src/main/res/xml/data_extraction_rules.xml");

  const importStart = bridge.indexOf("fun importRotatedCredential(token: String): Boolean");
  assert.notEqual(importStart, -1, "secure import method exists");
  const importBlock = bridge.slice(importStart, bridge.indexOf("@Synchronized\n    fun clearCredentials()", importStart));
  assert.match(importBlock, /OwnerCredentialImport\.normalizeToken\(token\)/);
  assert.match(importBlock, /Cipher\.getInstance\("AES\/GCM\/NoPadding"\)/);
  assert.match(importBlock, /cipher\.init\(Cipher\.ENCRYPT_MODE, getOrCreateKey\(\)\)/);
  assert.match(importBlock, /prefs\.edit\(\)\s*\n\s*\.putString\("encrypted_token", Base64\.encodeToString\(packed, Base64\.NO_WRAP\)\)\s*\n\s*\.commit\(\)/);
  assert.match(importBlock, /if \(!committed\)/, "failed commit path present");
  assert.match(importBlock, /restore\.putString\("encrypted_token", previousSnapshot\)/, "failed commit restores previous ciphertext");
  assert.match(importBlock, /restore\.remove\("encrypted_token"\)/, "no previous credential restores absence");
  assert.equal(importBlock.includes("clearCredentials"), false, "failed import never clears pairing");
  assert.equal(/putString\(\s*"device_id"|remove\(\s*"device_id"/.test(importBlock), false, "import never rewrites device identity");
  assert.match(importBlock, /prefs\.getString\("device_id", null\)/, "import reads the existing paired device ID");
  assert.match(importBlock, /OwnerCredentialImport\.existingDeviceId/, "import requires an existing valid device ID");
  assert.match(importBlock, /verifyRotatedCredential\(clean, existingDeviceId\)/, "import verifies the candidate before replacement");
  assert.match(importBlock, /synchronized\(CREDENTIAL_STORE_LOCK\)/, "import serializes writers with one process-wide lock");
  assert.match(importBlock, /prefs\.getString\("encrypted_token", null\) != previousSnapshot/, "import checks the ciphertext snapshot again before commit");
  assert.equal(/Log\.[a-z]+\(/i.test(importBlock), false, "import never logs");
  assert.equal(importBlock.includes("ClipboardManager"), false, "import never copies to clipboard");
  assert.equal(importBlock.includes("Toast"), false, "bridge never shows credential UI");

  assert.match(helper, /fun normalizeToken\(input: String\?\): String\?/);
  assert.match(helper, /Regex\("\^\[A-Za-z0-9_-\]\+\$"\)/);
  assert.equal(helper.includes("Log."), false);
  assert.equal(helper.includes("ClipboardManager"), false);
  assert.match(testHelper, /class OwnerCredentialImportTest/);

  const uiStart = main.indexOf("Owner credential rotation (staging only)");
  assert.notEqual(uiStart, -1, "owner-only import section exists");
  const uiEnd = main.indexOf("Heartbeat (phone-owned", uiStart);
  const uiBlock = main.slice(uiStart, uiEnd);
  assert.match(uiBlock, /importCredential/);
  assert.match(uiBlock, /TYPE_TEXT_VARIATION_PASSWORD/);
  assert.match(uiBlock, /isLongClickable = false/);
  assert.match(uiBlock, /setTextIsSelectable\(false\)/);
  assert.match(uiBlock, /IMPORTANT_FOR_AUTOFILL_NO/);
  assert.equal(uiBlock.includes("ClipboardManager"), false, "credential field never copies to clipboard");
  assert.match(main, /dialog\.window\?\.setFlags\(WindowManager\.LayoutParams\.FLAG_SECURE/);
  const handlerStart = main.indexOf("importButton.setOnClickListener");
  assert.notEqual(handlerStart, -1);
  const handlerBlock = main.slice(handlerStart, handlerStart + 1800);
  assert.match(handlerBlock, /importCredential\.setText\(""\)/, "input field is cleared after submission");
  assert.match(handlerBlock, /OwnerCredentialImport\.successMessage\(\)/);
  assert.match(handlerBlock, /OwnerCredentialImport\.failureMessage\(\)/);
  assert.equal(/Log\.[a-z]+\([^)]*candidate/i.test(handlerBlock), false);
  assert.equal(handlerBlock.includes("Toast.makeText(this, candidate"), false, "raw input is never toasted");

  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(backupRules, /exclude domain="sharedpref" path="habitat_ax_device_bridge\.xml"/);
  assert.match(extractionRules, /exclude domain="sharedpref" path="habitat_ax_device_bridge\.xml"/);
});

test("M062-M01 migration 0040 is additive, nonce-unique and stores no credential material", () => {
  const sql = read("migrations/0040_ax_owner_device_rotation.sql");
  const statements = sql.replace(/--.*$/gm, "");
  assert.doesNotMatch(statements, /\b(ALTER|DROP|DELETE|UPDATE|INSERT)\b/i, "0040 only creates new objects");
  assert.match(statements, /CREATE TABLE IF NOT EXISTS habitat_ax_owner_device_rotation_nonces/);
  assert.match(statements, /PRIMARY KEY \(key_id, nonce\)/);
  assert.match(statements, /CHECK \(operation = 'owner\.device\.rotate'\)/);
  assert.match(statements, /CREATE INDEX IF NOT EXISTS habitat_ax_owner_device_rotation_device/);
  for (const forbidden of ["token_hash", "device_token", "raw_token", "attestation_mac", "secret_key"]) {
    assert.equal(statements.includes(forbidden), false, "migration stores no credential material: " + forbidden);
  }
  assert.match(statements, /CHECK \(outcome IN \('consumed', 'rotated_unaudited', 'audited', 'audit_failed'\)\)/);
  const columns = [...statements.matchAll(/^\s{2}([a-z_]+)\s+(?:TEXT|INTEGER)/gm)].map(match => match[1]);
  assert.deepEqual(columns.sort(), [
    "consumed_at", "expires_at", "issued_at", "key_id", "nonce", "operation", "outcome",
    "owner_device_id", "rotated_at", "rotation_id", "statement_hash"
  ]);
  const contract = read("scripts/schema-contract.mjs");
  assert.match(contract, /"0040_ax_owner_device_rotation\.sql": Object\.freeze\(\{ tables: Object\.freeze\(\["habitat_ax_owner_device_rotation_nonces"\]\), indexes: Object\.freeze\(\["habitat_ax_owner_device_rotation_device"\]\) \}\)/);
});

test("M062-S02 rotation source enforces staging, auth, attestation, nonce and one-time delivery ordering", () => {
  const bridge = read("device-command-bridge.mjs");
  const repo = read("d1-device-command-repository.mjs");
  const start = bridge.indexOf("app.post(OWNER_DEVICE_ROTATION_ROUTE");
  const end = bridge.indexOf('app.get("/ax/device/devices"', start);
  assert.ok(start > -1 && end > start);
  const route = bridge.slice(start, end);
  assert.match(route, /requireOwnerRotationStaging, requireOwnerRotationService/);
  assert.match(route, /res\.setHeader\("Cache-Control", "no-store"\)/);
  assert.match(route, /res\.setHeader\("Pragma", "no-cache"\)/);
  const order = [
    "ownerDeviceRotationAllowed(env, pathDeviceId)",
    "ownerDeviceRotationStatement(pathDeviceId)",
    "ownerVerifier.verify(fields, body.attestation",
    "consumeReplay: false",
    "store.isDevicePaired(pathDeviceId)",
    "store.consumeRotationNonce(",
    "randomBytes(32).toString(\"base64url\")",
    "store.rotateDeviceToken(",
    "securityEvents.record(",
    "store.markRotationAudited("
  ];
  let previous = -1;
  for (const needle of order) {
    const index = route.indexOf(needle);
    assert.ok(index > previous, "ordered step: " + needle);
    previous = index;
  }
  assert.equal(/console\.(log|warn|error)\([^\n]*(deviceToken|nextTokenHash|body\.attestation|oldMac)/i.test(route), false, "route never logs credential or attestation material");
  assert.equal(route.includes("token_hash"), false, "route delegates hashing/storage to repository");
  const rotationWorkerSource = read("workers/owner-credential-rotation/src/index.mjs");
  assert.match(repo, /ON CONFLICT\(key_id, nonce\) DO NOTHING RETURNING rotation_id/);
  assert.match(repo, /rotationWorker\.rotate\(/);
  assert.equal(repo.includes("body: JSON.stringify({ batch: statements })"), false, "Render never sends a D1 REST batch for rotation");
  assert.match(rotationWorkerSource, /env\.DB\.batch\(\[/);
  assert.match(rotationWorkerSource, /UPDATE habitat_paired_devices SET token_hash = \?/);
  assert.match(rotationWorkerSource, /WHERE device_id = \? AND revoked_at IS NULL AND token_hash = \?/);
  assert.match(rotationWorkerSource, /SET outcome = 'rotated_unaudited', rotated_at = \?/);
  assert.match(rotationWorkerSource, /WHERE rotation_id = \? AND owner_device_id = \? AND outcome = 'consumed'/);
  assert.match(repo, /SET outcome = 'audited' WHERE rotation_id = \? AND outcome = 'rotated_unaudited' RETURNING rotation_id/);
  assert.match(repo, /SET outcome = 'audit_failed' WHERE rotation_id = \? AND outcome = 'rotated_unaudited' RETURNING rotation_id/);
  assert.equal(/return\s+\{[^}]*token_hash/.test(repo), false);
  const helper = read("ax-owner-device-rotation.mjs");
  assert.match(helper, /validateOwnerDeviceRotationTarget/);
  assert.match(helper, /HABITAT_STAGING_D1_DATABASE_ID/);
  assert.match(helper, /HABITAT_PRODUCTION_D1_DATABASE_ID/);
  assert.match(helper, /HABITAT_EXPECTED_STAGING_COMMIT/);
  assert.match(helper, /RENDER_GIT_COMMIT/);
  assert.equal(helper.includes("HABITAT_AX_COMMAND_TOKEN"), false, "command token is not accepted as rotation service auth");
});
