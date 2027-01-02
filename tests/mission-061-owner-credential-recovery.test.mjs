import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createOwnerAuthority } from "../ax-owner-authority.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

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
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

function memoryDeviceRepository() {
  const commands = new Map();
  const pairings = new Map();
  const devices = new Map();
  return {
    durable: true,
    pairings,
    devices,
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
}

async function setupBridge(repository = memoryDeviceRepository()) {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: "ax-bridge-service-test-only" },
    repository,
    log: { error() {}, warn() {}, log() {} }
  });
  await bridge.initialize();
  return { app, bridge, repository };
}

async function mintPairing(app, deviceId, token = "ax-bridge-service-test-only") {
  return invoke(app, "POST /ax/device/pairings", {
    headers: { authorization: "Bearer " + token },
    body: { deviceId }
  });
}

test("M061-R01 server stores only hashes and has no raw-token recovery route", () => {
  const repositorySource = read("d1-device-command-repository.mjs");
  const bridgeSource = read("device-command-bridge.mjs");
  const authoritySource = read("ax-owner-authority.mjs");

  assert.match(repositorySource, /INSERT INTO habitat_paired_devices \(device_id, token_hash/);
  assert.match(repositorySource, /SELECT token_hash FROM habitat_paired_devices WHERE device_id = \? AND revoked_at IS NULL/);
  assert.match(repositorySource, /timingSafeEqual\(a, b\)/);
  assert.match(repositorySource, /SELECT device_id, created_at, last_seen_at, device_json, revoked_at FROM habitat_paired_devices/);
  assert.equal(repositorySource.includes("SELECT device_id, token_hash"), false);
  assert.equal(/return\s+\{[^}]*token_hash/.test(repositorySource), false, "repository never returns token_hash");
  assert.equal(/return\s+\{[^}]*code_hash/.test(repositorySource.replace(/findPairing[\s\S]*?async latestPairing/, "")), false, "raw pairing code is never returned");

  assert.match(bridgeSource, /app\.post\(OWNER_DEVICE_ROTATION_ROUTE, requireOwnerRotationStaging, requireOwnerRotationService/);
  assert.equal(/app\.(get|post)\(["']\/(?:device\/rotate|ax\/owner\/rotate|ax\/device\/[^"']*rotate)/.test(bridgeSource), false, "only the staging-gated Mission 062 rotation route exists");
  assert.equal(bridgeSource.includes("token_hash"), false, "routes never read token_hash directly");
  assert.equal(bridgeSource.includes("habitat_paired_devices"), false, "routes never query device tokens directly");
  assert.match(bridgeSource, /The raw credential is returned only in this one-time exchange response/);
  assert.match(bridgeSource, /app\.get\("\/ax\/device\/devices"[\s\S]*?deviceId: row\.device_id,[\s\S]*?revoked: Boolean\(row\.revoked_at\)/);
  assert.equal(bridgeSource.slice(bridgeSource.indexOf('app.get("/ax/device/devices"'), bridgeSource.indexOf('app.post("/ax/device/commands"')).includes("token_hash"), false);

  assert.match(authoritySource, /header\(req, "x-owner-device-id"\)/);
  assert.match(authoritySource, /header\(req, "x-owner-device-token"\)/);
  assert.match(authoritySource, /verifyDevice\(deviceId, token\)/);
  assert.match(authoritySource, /owners\.has\(deviceId\)/);
  assert.match(authoritySource, /A shared service token can never produce the second proof/);
});

test("M061-R02 Android keeps the paired token only in Keystore-encrypted private storage with no export", () => {
  const bridgeSource = read("app/src/main/java/com/habitat/AndroidDeviceBridge.kt");
  const manifest = read("app/src/main/AndroidManifest.xml");
  const backupRules = read("app/src/main/res/xml/backup_rules.xml");
  const extractionRules = read("app/src/main/res/xml/data_extraction_rules.xml");
  const mainActivity = read("app/src/main/java/com/habitat/MainActivity.kt");
  const appSource = bridgeSource + mainActivity + read("app/src/main/java/com/habitat/HabitatNetwork.kt") + read("app/src/main/java/com/habitat/GatewayHeartbeatCredential.kt");

  assert.match(bridgeSource, /private const val PREFS = "habitat_ax_device_bridge"/);
  assert.match(bridgeSource, /private const val KEY_ALIAS = "habitat_ax_device_bridge_v1"/);
  assert.match(bridgeSource, /Cipher\.getInstance\("AES\/GCM\/NoPadding"\)/);
  assert.match(bridgeSource, /KeyStore\.getInstance\("AndroidKeyStore"\)/);
  assert.match(bridgeSource, /setRandomizedEncryptionRequired\(true\)/);
  assert.match(bridgeSource, /prefs\.edit\(\)\.putString\("encrypted_token", Base64\.encodeToString\(packed, Base64\.NO_WRAP\)\)/);
  assert.match(bridgeSource, /private fun storeToken\(token: String\): Boolean/);
  assert.match(bridgeSource, /private fun readToken\(\): String\?/);
  assert.match(bridgeSource, /fun clearCredentials\(\)[\s\S]*?prefs\.edit\(\)\.remove\("encrypted_token"\)/);
  assert.equal(/fun\s+export\w*\s*\(/i.test(bridgeSource), false, "no token export API");
  assert.equal(/fun\s+reveal\w*\s*\(/i.test(bridgeSource), false, "no token reveal API");
  assert.equal(/Log\.[a-z]+\([^)]*token/i.test(bridgeSource), false, "token is never logged");
  assert.equal(/authHeaders\(\)[\s\S]{0,200}Log\./.test(bridgeSource), false);

  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(backupRules, /exclude domain="sharedpref" path="habitat_ax_device_bridge\.xml"/);
  assert.match(extractionRules, /exclude domain="sharedpref" path="habitat_ax_device_bridge\.xml"/);
  assert.equal(appSource.includes("HABITAT_AX_BRIDGE_TOKEN"), false, "Ax bridge token never ships in Android");
  assert.equal(appSource.includes("x-owner-device-token"), false, "owner header names are not stored in the APK");
  assert.match(mainActivity, /Your phone credential is encrypted with Android Keystore/);
  assert.equal(mainActivity.includes("deviceToken ="), false);
});

test("M061-R03 owner device token is distinct from the Ax bridge token and cannot substitute", async () => {
  const bridgeSource = read("device-command-bridge.mjs");
  const authoritySource = read("ax-owner-authority.mjs");
  assert.match(bridgeSource, /const axToken = String\(env\.HABITAT_AX_BRIDGE_TOKEN \|\| ""\)/);
  assert.match(authoritySource, /HABITAT_AX_BRIDGE_TOKEN/);
  assert.match(authoritySource, /HABITAT_OWNER_DEVICE_ID/);

  const owners = new Set(["s26-ultra"]);
  const verify = async (deviceId, token) => deviceId === "s26-ultra" && token === "device-token-test-only";
  const authority = createOwnerAuthority({
    env: { HABITAT_OWNER_DEVICE_ID: "s26-ultra", HABITAT_AX_BRIDGE_TOKEN: "bridge-token-test-only" },
    verifyDevice: verify
  });
  assert.equal((await authority.authorize({
    headers: { "x-owner-device-id": "s26-ultra", "x-owner-device-token": "device-token-test-only" }
  })).ok, true);
  assert.equal((await authority.authorize({
    headers: { "x-owner-device-id": "s26-ultra", "x-owner-device-token": "bridge-token-test-only" }
  })).code, "owner_invalid");
  assert.equal((await authority.authorize({
    headers: { authorization: "Bearer bridge-token-test-only" }
  })).code, "owner_required");
  assert.equal((await authority.authorize({
    headers: { "x-owner-device-id": "other-phone", "x-owner-device-token": "device-token-test-only" }
  })).code, "owner_invalid");

  const unconfigured = createOwnerAuthority({ env: {}, verifyDevice: verify });
  assert.equal((await unconfigured.authorize({
    headers: { "x-owner-device-id": "s26-ultra", "x-owner-device-token": "device-token-test-only" }
  })).code, "owner_unconfigured");
  assert.equal((await unconfigured.authorize({ headers: {} })).code, "owner_unconfigured");
  const validButNotOwner = createOwnerAuthority({ env: { HABITAT_OWNER_DEVICE_ID: "someone-else" }, verifyDevice: verify });
  assert.equal((await validButNotOwner.authorize({
    headers: { "x-owner-device-id": "s26-ultra", "x-owner-device-token": "device-token-test-only" }
  })).code, "not_owner");
  assert.equal(owners.has("s26-ultra"), true);
});

test("M061-A1 unauthorized rotation surface is refused", async () => {
  const { app } = await setupBridge();
  const unauthenticatedMint = await invoke(app, "POST /ax/device/pairings", {
    headers: {}, body: { deviceId: "s26-ultra" }
  });
  assert.equal(unauthenticatedMint.statusCode, 401);

  const commandTokenMint = await invoke(app, "POST /ax/device/pairings", {
    headers: { authorization: "Bearer ax-command-token-not-bridge" }, body: { deviceId: "s26-ultra" }
  });
  assert.equal(commandTokenMint.statusCode, 401);

  const deviceTokenMint = await invoke(app, "POST /ax/device/pairings", {
    headers: { authorization: "Bearer device-token-not-bridge" }, body: { deviceId: "s26-ultra" }
  });
  assert.equal(deviceTokenMint.statusCode, 401);

  const consoleMint = await invoke(app, "POST /bridge/console/pairing", {
    headers: {}, body: { deviceId: "s26-ultra" }
  });
  assert.equal(consoleMint.statusCode, 401);

  const revoke = await invoke(app, "POST /ax/device/:deviceId/revoke", {
    headers: {}, params: { deviceId: "s26-ultra" }
  });
  assert.equal(revoke.statusCode, 401);

  assert.equal(app.routes.has("POST /ax/command/device/:deviceId/rotate"), true, "Mission 062 staging-gated rotation route exists");
  for (const key of [
    "POST /ax/device/:deviceId/rotate",
    "POST /device/rotate",
    "POST /ax/owner/rotate",
    "POST /ax/command/device/rotate"
  ]) {
    assert.equal(app.routes.has(key), false, "no alternative rotation route exists: " + key);
  }
  const unauthorizedRotate = await invoke(app, "POST /ax/command/device/:deviceId/rotate", {
    headers: {}, params: { deviceId: "s26-ultra" }, body: { deviceId: "s26-ultra" }
  });
  assert.notEqual(unauthorizedRotate.statusCode, 200);
  assert.equal(unauthorizedRotate.body?.ok, false);
  assert.equal(JSON.stringify(unauthorizedRotate.body || {}).toLowerCase().includes("token"), false);
});

test("M061-A2 replay of pairing codes and owner attestations is refused; replacement invalidates old token", async () => {
  const repository = memoryDeviceRepository();
  const { app } = await setupBridge(repository);
  const issued = await mintPairing(app, "s26-ultra");
  assert.equal(issued.statusCode, 201);
  const code = issued.body.pairing.code;

  const paired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code }
  });
  assert.equal(paired.statusCode, 200);
  const token1 = paired.body.device.token;
  assert.ok(token1.length >= 40);

  const crossDeviceReplay = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "other-phone", code }
  });
  assert.equal(crossDeviceReplay.statusCode, 409);
  assert.equal(crossDeviceReplay.body.code, "pairing_used_other_device");

  const sameDeviceReplay = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code }
  });
  assert.equal(sameDeviceReplay.statusCode, 200);
  assert.equal(sameDeviceReplay.body.recovered, true);
  const token2 = sameDeviceReplay.body.device.token;
  assert.notEqual(token2, token1);
  assert.equal(await repository.verifyDeviceToken(token1, "s26-ultra"), false, "old token is invalid after replacement");
  assert.equal(await repository.verifyDeviceToken(token2, "s26-ultra"), true);

  const expiredCode = "expired-code-" + "e".repeat(32);
  await repository.createPairing({
    codeHash: digest(expiredCode),
    deviceId: "s26-ultra",
    createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
  });
  const expired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code: expiredCode }
  });
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.body.code, "pairing_expired");

  const attestationKey = "mission-061-test-only-attestation-key-0123456789";
  let now = 1_700_000_000_000;
  const verifier = createOwnerAttestation({ secret: attestationKey, now: () => now });
  const fields = { operation: "owner.device.rotate", deviceId: "s26-ultra", statementHash: digest("rotate-test") };
  const signed = verifier.sign(fields);
  assert.equal(signed.ok, true);
  const first = verifier.verify(fields, signed.attestation);
  assert.equal(first.ok, true);
  const replay = verifier.verify(fields, signed.attestation);
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "owner_attestation_replayed");
  const expiredFields = { ...fields, statementHash: digest("rotate-test-expired") };
  const expiredAttestation = verifier.sign(expiredFields);
  now += 360_000;
  assert.equal(verifier.verify(expiredFields, expiredAttestation.attestation).code, "owner_attestation_expired");
  const wrongDeviceAttestation = verifier.sign({ ...fields, deviceId: "other-phone", statementHash: digest("rotate-test-wrong-device") });
  assert.equal(verifier.verify({ ...fields, deviceId: "other-phone", statementHash: digest("rotate-test-wrong-device") }, wrongDeviceAttestation.attestation).ok, true);
  assert.equal(verifier.verify({ ...fields, deviceId: "s26-ultra", statementHash: digest("rotate-test-wrong-device") }, wrongDeviceAttestation.attestation).ok, false);
});

test("M061-A3 wrong device binding is refused and rotation keeps the same device identity", async () => {
  const repository = memoryDeviceRepository();
  const { app } = await setupBridge(repository);
  const issued = await mintPairing(app, "s26-ultra");
  const code = issued.body.pairing.code;

  const wrongDevice = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "other-phone", code }
  });
  assert.equal(wrongDevice.statusCode, 401);
  assert.equal(wrongDevice.body.code, "pairing_invalid");

  const paired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code }
  });
  assert.equal(paired.statusCode, 200);
  const token = paired.body.device.token;

  const wrongDeviceHeartbeat = await invoke(app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer " + token },
    body: { deviceId: "other-phone", details: { model: "S26 Ultra" } }
  });
  assert.equal(wrongDeviceHeartbeat.statusCode, 401);

  const wrongDevicePoll = await invoke(app, "GET /device/commands/next", {
    headers: { authorization: "Bearer " + token },
    query: { deviceId: "other-phone" }
  });
  assert.equal(wrongDevicePoll.statusCode, 401);

  const authority = createOwnerAuthority({
    env: { HABITAT_OWNER_DEVICE_ID: "s26-ultra" },
    verifyDevice: async (deviceId, supplied) => repository.verifyDeviceToken(supplied, deviceId)
  });
  assert.equal((await authority.authorize({
    headers: { "x-owner-device-id": "other-phone", "x-owner-device-token": token }
  })).code, "owner_invalid");

  const nextIssued = await mintPairing(app, "s26-ultra");
  const replaced = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code: nextIssued.body.pairing.code }
  });
  assert.equal(replaced.statusCode, 200);
  const devices = await repository.listDevices();
  assert.equal(devices.length, 1, "replacement updates the same device row and creates no second device");
  assert.equal(devices[0].device_id, "s26-ultra");
  assert.equal(devices[0].revoked_at, null);
});

test("M061-A4 credential disclosure is prevented in responses, errors, logs, and metadata", async () => {
  const repository = memoryDeviceRepository();
  const { app } = await setupBridge(repository);
  const issued = await mintPairing(app, "s26-ultra");
  const code = issued.body.pairing.code;

  const paired = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code }
  });
  assert.equal(paired.statusCode, 200);
  const token = paired.body.device.token;
  const tokenHash = digest(token);

  const inventory = await invoke(app, "GET /ax/device/devices", {
    headers: { authorization: "Bearer ax-bridge-service-test-only" }
  });
  assert.equal(inventory.statusCode, 200);
  const inventoryText = JSON.stringify(inventory.body);
  assert.equal(inventoryText.includes(token), false, "inventory must not contain raw token");
  assert.equal(inventoryText.includes(tokenHash), false, "inventory must not contain token hash");
  assert.equal(inventoryText.toLowerCase().includes("token_hash"), false);
  assert.equal(inventoryText.toLowerCase().includes("tokenhash"), false);

  const badPairing = await invoke(app, "POST /device/pair", {
    headers: {}, body: { deviceId: "s26-ultra", code: "unknown-code-" + "x".repeat(32) }
  });
  assert.equal(badPairing.statusCode, 401);
  assert.equal(JSON.stringify(badPairing.body).includes(code), false);
  assert.equal(JSON.stringify(badPairing.body).toLowerCase().includes("token"), false);

  const falseToken = "not-a-real-device-token-value";
  const badAuth = await invoke(app, "POST /device/heartbeat", {
    headers: { authorization: "Bearer " + falseToken },
    body: { deviceId: "s26-ultra", details: { model: "S26 Ultra" } }
  });
  assert.equal(badAuth.statusCode, 401);
  assert.equal(JSON.stringify(badAuth.body).includes(falseToken), false);
  assert.equal(JSON.stringify(badAuth.body).toLowerCase().includes("token"), false);

  const source = read("d1-device-command-repository.mjs") + read("device-command-bridge.mjs") + read("home-bridge-console.mjs");
  assert.equal(/console\.(error|warn|log)\([^\n]*(deviceToken|tokenHash|token_hash|codeHash|code_hash|authorization|bearer)/i.test(read("device-command-bridge.mjs")), false, "logs never include credential variables");
  const captured = [];
  const original = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...args) => captured.push(args.map(String).join(" "));
  console.warn = (...args) => captured.push(args.map(String).join(" "));
  console.log = (...args) => captured.push(args.map(String).join(" "));
  try {
    const bridgeSource = read("device-command-bridge.mjs");
    assert.equal(bridgeSource.includes(token), false, "source never embeds a live token");
    await invoke(app, "POST /device/heartbeat", {
      headers: { authorization: "Bearer " + token },
      body: { deviceId: "s26-ultra", details: { model: "S26 Ultra" } }
    });
    await invoke(app, "POST /device/heartbeat", {
      headers: { authorization: "Bearer " + token },
      body: { deviceId: "other-phone", details: { model: "S26 Ultra" } }
    });
  } finally {
    Object.assign(console, original);
  }
  const capturedText = captured.join("\n");
  assert.equal(capturedText.includes(token), false, "logs never contain the raw token");
  assert.equal(capturedText.includes(tokenHash), false, "logs never contain the token hash");
  assert.equal(capturedText.includes(code), false, "logs never contain the pairing code");
  assert.match(source, /No token, hash or pairing code is included/);
  assert.match(read("scripts/ax-openapi-contract.mjs"), /x-owner-device-token/);
  assert.match(read("scripts/ax-relay.mjs"), /x-owner-device-token/);

  const attestation = createOwnerAttestation({ secret: "mission-061-redaction-test-key-0123456789" });
  const signed = attestation.sign({ operation: "owner.device.rotate", deviceId: "s26-ultra" });
  assert.equal(JSON.stringify(signed).includes("mission-061-redaction-test-key"), false, "attestation never returns its key");
});

test("M061-D01 rotation design document covers all required safety properties", () => {
  const design = read("docs/MISSION_061_OWNER_CREDENTIAL_RECOVERY.md");
  for (const required of [
    "ROTATION_DESIGN_READY",
    "not safely recoverable",
    "https://habitat-staging-e3ie.onrender.com",
    "7be5332d5681221377422029eb9a53efb9032928",
    "e43f2644d05e76ecbcf537d67480d607",
    "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    "3a906029-bc64-4e2a-b648-163e34a2d502",
    "Fresh owner authentication",
    "Explicit device binding",
    "One-time credential delivery",
    "Replay protection",
    "Audit evidence",
    "Staging-only",
    "HABITAT_OWNER_DEVICE_TOKEN",
    "HABITAT_AX_BRIDGE_TOKEN",
    "Cache-Control: no-store",
    "not implemented"
  ]) {
    assert.ok(design.includes(required), "design document includes: " + required);
  }
  assert.match(design, /No production access|no production/i);
  assert.match(design, /pairing identity remains intact|same pairing identity/i);
  assert.match(design, /do not substitute|Never substitute/i);
});
