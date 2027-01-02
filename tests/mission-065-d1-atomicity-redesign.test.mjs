import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createD1DeviceCommandRepository } from "../d1-device-command-repository.mjs";
import { createOwnerAttestation } from "../ax-owner-attestation.mjs";
import { createMemorySecurityEventRepository } from "../ax-security-event-repository.mjs";
import {
  OWNER_DEVICE_ROTATION_ROUTE,
  ownerDeviceRotationFields,
  ownerDeviceRotationStatement
} from "../ax-owner-device-rotation.mjs";
import {
  createOwnerRotationWorkerClient,
  normalizeOwnerRotationWorkerUrl
} from "../ax-rotation-worker-client.mjs";
import {
  handleOwnerCredentialRotationWorkerRequest
} from "../workers/owner-credential-rotation/src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
const STAGING_ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DB = "3a906029-bc64-4e2a-b648-163e34a2d502";
const STAGING_COMMIT = "7be5332d5681221377422029eb9a53efb9032928";
const STAGING_URL = "https://habitat-staging-e3ie.onrender.com";
const WORKER_URL = "https://habitat-staging-owner-rotation.example.workers.dev";
const WORKER_TOKEN = "mission-065-test-only-worker-token-0123456789";
const OWNER_ID = "s26-ultra";
const OTHER_ID = "other-phone";
const ATTESTATION_KEY = "mission-065-test-only-attestation-key-0123456789";
const OPERATOR_TOKEN = "mission-065-operator-test-only";
const OLD_TOKEN = "mission-065-old-device-token-test-only";
const OLD_HASH = createHash("sha256").update("mission-065-old-hash-test-only").digest("hex");
const NEXT_HASH = createHash("sha256").update("mission-065-next-hash-test-only").digest("hex");
const NEXT_HASH_2 = createHash("sha256").update("mission-065-next-hash-two-test-only").digest("hex");
const ROT_ID = "rot_mission_065_test_1";
const ROT_ID_2 = "rot_mission_065_test_2";
const ROTATED_AT = "2027-01-02T06:00:00.000Z";
const OLD_CREATED = "2026-12-01T00:00:00.000Z";
const OLD_SEEN = "2026-12-10T00:00:00.000Z";
const OLD_INFO = { model: "SM-S948U1", androidRelease: "16" };
const NONCE_1 = "mission-065-test-nonce-012345678901";
const NONCE_2 = "mission-065-test-nonce-012345678902";
const STATEMENT_HASH = createHash("sha256").update("mission-065-statement").digest("hex");
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");

function createFakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE habitat_paired_devices (device_id TEXT PRIMARY KEY NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT, device_json TEXT, revoked_at TEXT)");
  db.exec(read("migrations/0040_ax_owner_device_rotation.sql").replace(/--.*$/gm, ""));
  const state = {
    batchCalls: 0,
    batches: [],
    restQueries: [],
    restBatchAttempts: 0,
    failBatch: null,
    delayBatch: false
  };
  const d1 = {
    db,
    state,
    prepare(sql) {
      const statement = {
        sql,
        params: [],
        bind(...args) { this.params = args; return this; }
      };
      return statement;
    },
    async batch(statements) {
      state.batchCalls += 1;
      state.batches.push(statements.map(item => ({ sql: item.sql, params: item.params })));
      if (state.delayBatch) await new Promise(resolve => setTimeout(resolve, 5));
      if (state.failBatch === "before") throw new Error("simulated_d1_batch_rejected");
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) {
          if (state.failBatch === "afterFirst" && results.length === 1) throw new Error("simulated_d1_batch_statement_failure");
          const prepared = db.prepare(statement.sql);
          const rows = prepared.all(...statement.params);
          results.push({ success: true, results: rows, meta: { changes: rows.length } });
          if (state.failBatch === "afterFirst" && results.length === 1) throw new Error("simulated_d1_batch_statement_failure");
        }
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    all(sql, params = []) { return db.prepare(sql).all(...params); },
    run(sql, params = []) { return db.prepare(sql).run(...params); },
    exec(sql) { db.exec(sql); }
  };
  return d1;
}

function seedDevice(d1, { deviceId = OWNER_ID, tokenHash = OLD_HASH, createdAt = OLD_CREATED, lastSeenAt = OLD_SEEN, deviceInfo = OLD_INFO, revokedAt = null } = {}) {
  d1.run(
    "INSERT INTO habitat_paired_devices (device_id, token_hash, created_at, last_seen_at, device_json, revoked_at) VALUES (?, ?, ?, ?, ?, ?)",
    [deviceId, tokenHash, createdAt, lastSeenAt, JSON.stringify(deviceInfo), revokedAt]
  );
}

function seedNonce(d1, { rotationId = ROT_ID, keyId = "owner-1", nonce = NONCE_1, ownerDeviceId = OWNER_ID, outcome = "consumed", rotatedAt = null } = {}) {
  d1.run(
    "INSERT INTO habitat_ax_owner_device_rotation_nonces (key_id, nonce, owner_device_id, operation, statement_hash, issued_at, expires_at, consumed_at, rotation_id, outcome, rotated_at) VALUES (?, ?, ?, 'owner.device.rotate', ?, ?, ?, ?, ?, ?, ?)",
    [keyId, nonce, ownerDeviceId, STATEMENT_HASH, "2027-01-02T05:59:00.000Z", "2027-01-02T06:02:00.000Z", "2027-01-02T06:00:00.000Z", rotationId, outcome, rotatedAt]
  );
}

function deviceRow(d1, deviceId = OWNER_ID) {
  return d1.all("SELECT device_id, token_hash, created_at, last_seen_at, device_json, revoked_at FROM habitat_paired_devices WHERE device_id = ?", [deviceId])[0];
}

function nonceRow(d1, rotationId = ROT_ID) {
  return d1.all("SELECT rotation_id, outcome, rotated_at, owner_device_id FROM habitat_ax_owner_device_rotation_nonces WHERE rotation_id = ?", [rotationId])[0];
}

function defaultPayload(overrides = {}) {
  return {
    deviceId: OWNER_ID,
    previousTokenHash: OLD_HASH,
    nextTokenHash: NEXT_HASH,
    rotationId: ROT_ID,
    rotatedAt: ROTATED_AT,
    ...overrides
  };
}

function workerEnvFor(d1, overrides = {}) {
  return {
    HABITAT_ENVIRONMENT: "staging",
    HABITAT_D1_DATABASE_ID: STAGING_DB,
    HABITAT_STAGING_D1_DATABASE_ID: STAGING_DB,
    HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB,
    HABITAT_ROTATION_WORKER_TOKEN: WORKER_TOKEN,
    DB: d1,
    ...overrides
  };
}

function workerRequest(payload = defaultPayload(), {
  token = WORKER_TOKEN,
  method = "POST",
  pathValue = "/rotate",
  contentType = "application/json",
  rawBody = undefined,
  headers = {}
} = {}) {
  const requestHeaders = { ...headers };
  if (contentType !== null) requestHeaders["content-type"] = contentType;
  if (token !== null) requestHeaders.authorization = "Bearer " + token;
  const init = { method, headers: requestHeaders };
  if (method !== "GET" && method !== "HEAD") init.body = rawBody !== undefined ? rawBody : JSON.stringify(payload);
  return new Request(WORKER_URL + pathValue, init);
}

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

test("M065-W01 Worker pins staging database, rejects production or wrong identity, requires service auth and validates requests before D1", async () => {
  const config = read("workers/owner-credential-rotation/wrangler.toml");
  const workerSource = read("workers/owner-credential-rotation/src/index.mjs");
  assert.match(config, /name = "habitat-staging-owner-rotation"/);
  assert.match(config, /main = "src\/index\.mjs"/);
  assert.match(config, /\[\[d1_databases\]\]\s*\nbinding = "DB"\s*\ndatabase_name = "ax-nexus-habitat-nonprod"\s*\ndatabase_id = "0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.equal((config.match(/\[\[d1_databases\]\]/g) || []).length, 1, "Worker has one D1 binding only");
  assert.equal(/^\s*preview_database_id\s*=/m.test(config), false);
  assert.equal(/HABITAT_ROTATION_WORKER_TOKEN\s*=/.test(config), false, "Worker secret is not stored in config");
  assert.equal(/database_id\s*=\s*"3a906029-bc64-4e2a-b648-163e34a2d502"/.test(config), false, "production database is never bound");
  assert.equal(config.includes("workers_dev = true"), true);
  assert.match(workerSource, /env\.DB\.batch\(\[/);
  assert.match(workerSource, /env\.DB\.prepare\(UPDATE_DEVICE_SQL\)/);
  assert.match(workerSource, /env\.DB\.prepare\(FINALIZE_NONCE_SQL\)/);
  assert.equal(workerSource.includes("await fetch("), false, "Worker makes no outbound calls");
  assert.equal(workerSource.includes("console."), false, "Worker logs no request or credential material");

  const d1 = createFakeD1();
  const env = workerEnvFor(d1);
  const capture = captureLogs();
  try {
    const production = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { HABITAT_ENVIRONMENT: "production" }));
    assert.equal(production.status, 403);
    assert.equal((await production.json()).code, "staging_environment_required");

    const productionDb = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { HABITAT_D1_DATABASE_ID: PRODUCTION_DB }));
    assert.equal(productionDb.status, 403);
    assert.equal((await productionDb.json()).code, "production_database_refused");

    const wrongDb = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { HABITAT_D1_DATABASE_ID: "11111111-1111-4111-8111-111111111111" }));
    assert.equal(wrongDb.status, 403);
    assert.equal((await wrongDb.json()).code, "staging_database_mismatch");

    const declaredWrong = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_DB }));
    assert.equal(declaredWrong.status, 403);
    assert.equal((await declaredWrong.json()).code, "staging_database_mismatch");

    const guardWrong = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { HABITAT_PRODUCTION_D1_DATABASE_ID: "22222222-2222-4222-8222-222222222222" }));
    assert.equal(guardWrong.status, 403);
    assert.equal((await guardWrong.json()).code, "production_guard_mismatch");

    const shortToken = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { HABITAT_ROTATION_WORKER_TOKEN: "too-short" }));
    assert.equal(shortToken.status, 503);
    assert.equal((await shortToken.json()).code, "rotation_worker_not_configured");

    const noBinding = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1, { DB: null }));
    assert.equal(noBinding.status, 503);
    assert.equal((await noBinding.json()).code, "d1_binding_missing");

    const unauthorized = await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { token: "wrong-worker-token-test-only-0123456789" }), env);
    const missingAuth = await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { token: null }), env);
    assert.equal(unauthorized.status, 401);
    assert.equal(missingAuth.status, 401);
    assert.deepEqual(await unauthorized.json(), await missingAuth.json());

    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { method: "GET" }), env)).status, 405);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { pathValue: "/wrong" }), env)).status, 404);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { pathValue: "/rotate?x=1" }), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { contentType: "text/plain" }), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { rawBody: "{" }), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ extra: "x" })), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ deviceId: "*" })), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ previousTokenHash: "not-a-hash" })), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ nextTokenHash: OLD_HASH })), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ rotationId: "bad/id" })), env)).status, 400);
    assert.equal((await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ rotatedAt: "not-a-date" })), env)).status, 400);
    const oversized = await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload(), { rawBody: "x".repeat(5000) }), env);
    assert.equal(oversized.status, 413);
  } finally {
    capture.restore();
  }
  assert.equal(d1.state.batchCalls, 0, "rejected requests never reach the D1 binding");
  assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], "Worker logs");
});

test("M065-W02 Worker D1 batch commits token replacement and nonce finalization together and preserves device metadata", async () => {
  const d1 = createFakeD1();
  seedDevice(d1);
  seedDevice(d1, { deviceId: OTHER_ID, tokenHash: digest("other-device-token-test-only"), createdAt: "2026-11-01T00:00:00.000Z", lastSeenAt: "2026-11-02T00:00:00.000Z", deviceInfo: { model: "other" } });
  seedNonce(d1);
  const capture = captureLogs();
  let response;
  try {
    response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  } finally {
    capture.restore();
  }
  assert.equal(response.status, 200);
  const responseText = await response.text();
  assert.deepEqual(JSON.parse(responseText), { ok: true });
  assert.equal(response.headers.get("cache-control"), "no-store");
  const device = deviceRow(d1);
  assert.equal(device.token_hash, NEXT_HASH);
  assert.notEqual(device.token_hash, OLD_HASH);
  assert.equal(device.created_at, OLD_CREATED);
  assert.equal(device.last_seen_at, OLD_SEEN);
  assert.equal(device.device_json, JSON.stringify(OLD_INFO));
  assert.equal(device.revoked_at, null);
  const other = deviceRow(d1, OTHER_ID);
  assert.equal(other.token_hash, digest("other-device-token-test-only"), "unrelated device is untouched");
  assert.equal(other.last_seen_at, "2026-11-02T00:00:00.000Z");
  const nonce = nonceRow(d1);
  assert.equal(nonce.outcome, "rotated_unaudited");
  assert.equal(nonce.rotated_at, ROTATED_AT);
  assert.equal(nonce.owner_device_id, OWNER_ID);
  assert.equal(d1.state.batchCalls, 1);
  assert.equal(d1.state.batches[0].length, 2, "both coupled updates are in one env.DB.batch call");
  assert.match(d1.state.batches[0][0].sql, /UPDATE habitat_paired_devices SET token_hash = \?/);
  assert.match(d1.state.batches[0][1].sql, /SET outcome = 'rotated_unaudited', rotated_at = \?/);
  assert.equal(responseText.includes(NEXT_HASH), false);
  assert.equal(responseText.includes(OLD_HASH), false);
  assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], "Worker success logs");
});

test("M065-W03 Worker batch rollback and runtime failure leave the old token and consumed nonce consistent", async () => {
  const d1 = createFakeD1();
  seedDevice(d1);
  seedNonce(d1);
  d1.state.failBatch = "afterFirst";
  const rolledBack = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(rolledBack.status, 503);
  assert.equal((await rolledBack.json()).code, "rotation_transaction_failed");
  assert.equal(deviceRow(d1).token_hash, OLD_HASH, "first statement was rolled back with the failed batch");
  assert.equal(nonceRow(d1).outcome, "consumed");
  assert.equal(nonceRow(d1).rotated_at, null);

  d1.state.failBatch = "before";
  const runtimeFailure = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(runtimeFailure.status, 503);
  assert.equal((await runtimeFailure.json()).code, "rotation_transaction_failed");
  assert.equal(deviceRow(d1).token_hash, OLD_HASH);
  assert.equal(nonceRow(d1).outcome, "consumed");
  assert.equal(d1.state.batchCalls, 2);

  d1.state.failBatch = null;
  const recovered = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(recovered.status, 200);
  assert.equal(deviceRow(d1).token_hash, NEXT_HASH);
  assert.equal(nonceRow(d1).outcome, "rotated_unaudited");
});

test("M065-W04 concurrent Worker rotations allow one winner and leave the loser nonce consumed", async () => {
  const d1 = createFakeD1();
  seedDevice(d1);
  seedNonce(d1, { rotationId: ROT_ID, keyId: "owner-1", nonce: NONCE_1 });
  seedNonce(d1, { rotationId: ROT_ID_2, keyId: "owner-1", nonce: NONCE_2 });
  d1.state.delayBatch = true;
  const capture = captureLogs();
  let responses;
  try {
    responses = await Promise.all([
      handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ rotationId: ROT_ID, nextTokenHash: NEXT_HASH })), workerEnvFor(d1)),
      handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ rotationId: ROT_ID_2, nextTokenHash: NEXT_HASH_2 })), workerEnvFor(d1))
    ]);
  } finally {
    capture.restore();
  }
  const statuses = responses.map(response => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  const conflict = responses.find(response => response.status === 409);
  assert.deepEqual(await conflict.json(), { ok: false, code: "rotation_conflict" });
  const first = nonceRow(d1, ROT_ID);
  const second = nonceRow(d1, ROT_ID_2);
  const outcomes = [first.outcome, second.outcome].sort();
  assert.deepEqual(outcomes, ["consumed", "rotated_unaudited"]);
  const winnerRotationId = first.outcome === "rotated_unaudited" ? ROT_ID : ROT_ID_2;
  const expectedHash = winnerRotationId === ROT_ID ? NEXT_HASH : NEXT_HASH_2;
  const losingHash = winnerRotationId === ROT_ID ? NEXT_HASH_2 : NEXT_HASH;
  assert.equal(deviceRow(d1).token_hash, expectedHash);
  assert.equal(deviceRow(d1).token_hash === losingHash, false);
  assert.equal(deviceRow(d1).last_seen_at, OLD_SEEN);
  assert.equal(deviceRow(d1).device_json, JSON.stringify(OLD_INFO));
  assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH, NEXT_HASH_2], "concurrent Worker logs");
});

test("M065-W05 replaying the same Worker request after commit fails closed and cannot change state twice", async () => {
  const d1 = createFakeD1();
  seedDevice(d1);
  seedNonce(d1);
  const first = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(first.status, 200);
  const rotatedAt = nonceRow(d1).rotated_at;
  const replay = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { ok: false, code: "rotation_conflict" });
  assert.equal(deviceRow(d1).token_hash, NEXT_HASH);
  assert.equal(nonceRow(d1).outcome, "rotated_unaudited");
  assert.equal(nonceRow(d1).rotated_at, rotatedAt);
  assert.equal(d1.state.batchCalls, 2);
});

test("M065-C01 Worker client pins the exact Worker origin and token, sends no raw credential, times out and never retries", async () => {
  assert.equal(normalizeOwnerRotationWorkerUrl(WORKER_URL), WORKER_URL);
  assert.equal(normalizeOwnerRotationWorkerUrl(WORKER_URL + "/"), WORKER_URL);
  for (const rejected of [
    "",
    "http://habitat-staging-owner-rotation.example.workers.dev",
    "https://other-worker.example.workers.dev",
    "https://habitat-staging-owner-rotation.example.workers.dev/path",
    "https://habitat-staging-owner-rotation.example.workers.dev?x=1",
    "https://user@habitat-staging-owner-rotation.example.workers.dev",
    "https://habitat-staging-e3ie.onrender.com"
  ]) {
    assert.equal(normalizeOwnerRotationWorkerUrl(rejected), null, "reject Worker URL: " + rejected);
  }

  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };
  const client = createOwnerRotationWorkerClient({ url: WORKER_URL + "/", token: WORKER_TOKEN, fetchImpl });
  assert.equal(client.configured, true);
  assert.equal(client.origin, WORKER_URL);
  assert.deepEqual(await client.rotate({
    deviceId: OWNER_ID,
    previousTokenHash: OLD_HASH,
    nextTokenHash: NEXT_HASH,
    rotationId: ROT_ID,
    rotatedAt: ROTATED_AT
  }), { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, WORKER_URL + "/rotate");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.redirect, "error");
  assert.equal(requests[0].init.headers.Authorization, "Bearer " + WORKER_TOKEN);
  assert.equal(requests[0].init.headers["Content-Type"], "application/json");
  assert.ok(requests[0].init.signal instanceof AbortSignal);
  const sent = JSON.parse(requests[0].init.body);
  assert.deepEqual(Object.keys(sent).sort(), ["deviceId", "nextTokenHash", "previousTokenHash", "rotatedAt", "rotationId"]);
  assert.equal(JSON.stringify(sent).includes(OLD_TOKEN), false, "client sends hashes only, never a raw credential");

  const conflictClient = createOwnerRotationWorkerClient({
    url: WORKER_URL,
    token: WORKER_TOKEN,
    fetchImpl: async () => ({ ok: false, status: 409, async json() { return { ok: false, code: "rotation_conflict" }; } })
  });
  assert.deepEqual(await conflictClient.rotate({ deviceId: OWNER_ID, previousTokenHash: OLD_HASH, nextTokenHash: NEXT_HASH, rotationId: ROT_ID, rotatedAt: ROTATED_AT }), { ok: false, code: "rotation_conflict" });

  const unexpectedClient = createOwnerRotationWorkerClient({
    url: WORKER_URL,
    token: WORKER_TOKEN,
    fetchImpl: async () => ({ ok: false, status: 503, async json() { return { ok: false, code: "unauthorized" }; } })
  });
  await assert.rejects(unexpectedClient.rotate({ deviceId: OWNER_ID, previousTokenHash: OLD_HASH, nextTokenHash: NEXT_HASH, rotationId: ROT_ID, rotatedAt: ROTATED_AT }), (error) => {
    const text = String(error?.message || "");
    assert.equal(text.includes(WORKER_TOKEN), false);
    assert.equal(text.includes(OLD_HASH), false);
    assert.equal(text.includes(NEXT_HASH), false);
    assert.equal(text.includes(WORKER_URL), false);
    return /request failed/.test(text);
  });

  let unconfiguredCalls = 0;
  const unconfigured = createOwnerRotationWorkerClient({ url: WORKER_URL, token: "short", fetchImpl: async () => { unconfiguredCalls += 1; return { ok: true, status: 200, async json() { return { ok: true }; } }; } });
  assert.equal(unconfigured.configured, false);
  await assert.rejects(unconfigured.rotate({ deviceId: OWNER_ID, previousTokenHash: OLD_HASH, nextTokenHash: NEXT_HASH, rotationId: ROT_ID, rotatedAt: ROTATED_AT }), /not configured/);
  assert.equal(unconfiguredCalls, 0);

  let timeoutCalls = 0;
  const timeoutClient = createOwnerRotationWorkerClient({
    url: WORKER_URL,
    token: WORKER_TOKEN,
    timeoutMs: 100,
    fetchImpl: (_url, init) => {
      timeoutCalls += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted_by_test")));
      });
    }
  });
  await assert.rejects(timeoutClient.rotate({ deviceId: OWNER_ID, previousTokenHash: OLD_HASH, nextTokenHash: NEXT_HASH, rotationId: ROT_ID, rotatedAt: ROTATED_AT }), /request failed/);
  assert.equal(timeoutCalls, 1, "no automatic retry after timeout");
});

test("M065-R01 D1 repository fails closed without the Worker and never sends a REST batch", async () => {
  const oldHash = digest("mission-065-repo-old-hash");
  const nextHash = digest("mission-065-repo-next-hash");
  const queries = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    queries.push(body);
    assert.equal(body.batch, undefined, "REST batch is forbidden for rotation");
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: [{ token_hash: oldHash }] }] }; } };
  };
  const unconfigured = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-065-test-only-d1-token",
    fetchImpl
  });
  assert.equal(unconfigured.rotationReady, false);
  await assert.rejects(unconfigured.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: nextHash, rotationId: ROT_ID, rotatedAt: ROTATED_AT }), /Worker is not configured/);
  assert.equal(queries.length, 0, "unconfigured rotation performs no D1 REST query");

  const workerCalls = [];
  const configured = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-065-test-only-d1-token",
    fetchImpl,
    rotationWorker: { configured: true, async rotate(payload) { workerCalls.push(payload); return { ok: true }; } }
  });
  assert.equal(configured.rotationReady, true);
  assert.deepEqual(await configured.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: nextHash, rotationId: ROT_ID, rotatedAt: ROTATED_AT }), { ok: true });
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /^SELECT token_hash FROM habitat_paired_devices WHERE device_id = \? AND revoked_at IS NULL/);
  assert.deepEqual(workerCalls[0], {
    deviceId: OWNER_ID,
    previousTokenHash: oldHash,
    nextTokenHash: nextHash,
    rotationId: ROT_ID,
    rotatedAt: ROTATED_AT
  });
});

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

function stagingRouteEnv() {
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
    HABITAT_AX_BRIDGE_TOKEN: "mission-065-bridge-test-only",
    HABITAT_ROTATION_WORKER_URL: WORKER_URL,
    HABITAT_ROTATION_WORKER_TOKEN: WORKER_TOKEN
  };
}

function createD1RestFetch(d1) {
  return async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.batch) {
      d1.state.restBatchAttempts += 1;
      throw new Error("D1 REST batch is forbidden for rotation");
    }
    d1.state.restQueries.push(body);
    let rows = [];
    if (/^\s*(CREATE|ALTER|DROP)/i.test(body.sql)) d1.exec(body.sql);
    else rows = d1.all(body.sql, body.params || []);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
}

function signedRequest(verifier) {
  const fields = ownerDeviceRotationFields({ deviceId: OWNER_ID });
  const signed = verifier.sign(fields);
  return {
    params: { deviceId: OWNER_ID },
    headers: { authorization: "Bearer " + OPERATOR_TOKEN, "x-correlation-id": "corr-m065-test" },
    body: {
      deviceId: OWNER_ID,
      statement: ownerDeviceRotationStatement(OWNER_ID),
      attestation: signed.attestation
    }
  };
}

const rotate = (app, req) => invoke(app, "POST " + OWNER_DEVICE_ROTATION_ROUTE, req);

async function setupWorkerRoute({ withWorker = true, lossAfterCommit = false, securityFails = false } = {}) {
  const d1 = createFakeD1();
  seedDevice(d1, { tokenHash: digest(OLD_TOKEN) });
  const workerEnv = workerEnvFor(d1);
  let loseNextResponse = lossAfterCommit;
  const workerFetch = async (url, init) => {
    const response = await handleOwnerCredentialRotationWorkerRequest(new Request(url, {
      method: init.method,
      headers: init.headers,
      body: init.body
    }), workerEnv);
    if (loseNextResponse) {
      loseNextResponse = false;
      throw new Error("simulated_worker_response_loss_after_commit");
    }
    return response;
  };
  const rotationWorker = withWorker
    ? createOwnerRotationWorkerClient({ url: WORKER_URL, token: WORKER_TOKEN, fetchImpl: workerFetch })
    : null;
  const repo = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-065-test-only-d1-token",
    fetchImpl: createD1RestFetch(d1),
    rotationWorker
  });
  const baseSecurity = createMemorySecurityEventRepository();
  const securityRepository = securityFails
    ? { ...baseSecurity, async append() { throw new Error("simulated_security_store_unavailable"); } }
    : baseSecurity;
  const app = makeApp();
  const verifier = createOwnerAttestation({ secret: ATTESTATION_KEY });
  const bridge = registerDeviceCommandBridge(app, {
    env: stagingRouteEnv(),
    repository: repo,
    ownerVerifier: verifier,
    securityRepository,
    log: { error() {}, warn() {}, log() {} }
  });
  await bridge.initialize();
  return { app, verifier, repo, d1, baseSecurity, securityRepository };
}

test("M065-R02 end-to-end route plus Worker commits once, delivers one new credential, refuses replay and preserves metadata", async () => {
  const { app, verifier, repo, d1, baseSecurity } = await setupWorkerRoute();
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let res;
  let replay;
  try {
    res = await rotate(app, request);
    replay = await rotate(app, request);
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
  const device = deviceRow(d1);
  assert.equal(device.created_at, OLD_CREATED);
  assert.equal(device.last_seen_at, OLD_SEEN);
  assert.equal(device.device_json, JSON.stringify(OLD_INFO));
  const nonces = d1.all("SELECT rotation_id, outcome, rotated_at FROM habitat_ax_owner_device_rotation_nonces");
  assert.equal(nonces.length, 1);
  assert.equal(nonces[0].outcome, "audited");
  assert.ok(nonces[0].rotated_at);
  assert.equal(baseSecurity._rows.filter(event => event.category === "credential.rotation").length, 1);
  assert.equal(d1.state.restBatchAttempts, 0, "route never sends a D1 REST batch");
  assert.equal(d1.state.batchCalls, 1, "Worker D1 batch runs exactly once");

  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(Object.hasOwn(replay.body, "token"), false);
  assert.equal(d1.all("SELECT rotation_id FROM habitat_ax_owner_device_rotation_nonces").length, 1);
  assert.equal(baseSecurity._rows.filter(event => event.category === "credential.rotation").length, 1);

  const newHash = digest(res.body.token);
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), newHash, OLD_HASH, NEXT_HASH, ATTESTATION_KEY, OPERATOR_TOKEN, WORKER_TOKEN, request.body.attestation.mac];
  assertNoSecrets(JSON.stringify(res.body) + JSON.stringify(replay.body), sensitive, "route response evidence");
  assertNoSecrets(capture.logs.join("\n"), [...sensitive, res.body.token], "route success logs");
  assertNoSecrets(JSON.stringify(baseSecurity._rows), [...sensitive, res.body.token], "route security event");
  assertNoSecrets(JSON.stringify(nonces), [res.body.token, newHash, OLD_HASH, NEXT_HASH], "route nonce rows");
});

test("M065-R03 audit persistence failure refuses credential delivery and keeps replay refused", async () => {
  const { app, verifier, repo, d1, baseSecurity } = await setupWorkerRoute({ securityFails: true });
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let res;
  let replay;
  try {
    res = await rotate(app, request);
    replay = await rotate(app, request);
  } finally {
    capture.restore();
  }
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "rotation_audit_incomplete");
  assert.equal(Object.hasOwn(res.body, "token"), false);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  const nonce = d1.all("SELECT rotation_id, outcome, rotated_at FROM habitat_ax_owner_device_rotation_nonces")[0];
  assert.equal(nonce.outcome, "audit_failed");
  assert.ok(nonce.rotated_at);
  assert.equal(baseSecurity._rows.length, 0);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.body.code, "owner_attestation_replayed");
  assert.equal(Object.hasOwn(replay.body, "token"), false);
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN, WORKER_TOKEN, OLD_HASH, NEXT_HASH, request.body.attestation.mac];
  assertNoSecrets(JSON.stringify(res.body) + JSON.stringify(replay.body) + "\n" + capture.logs.join("\n"), sensitive, "audit failure evidence");
});

test("M065-R04 response loss after Worker commit delivers no credential and a fresh proof is required", async () => {
  const { app, verifier, repo, d1, baseSecurity } = await setupWorkerRoute({ lossAfterCommit: true });
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let lost;
  let replay;
  let fresh;
  try {
    lost = await rotate(app, request);
    replay = await rotate(app, request);
    assert.equal(lost.statusCode, 503);
    assert.equal(lost.body.code, "owner_rotation_unavailable");
    assert.equal(Object.hasOwn(lost.body, "token"), false);
    assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false, "committed Worker batch invalidated the old credential");
    const firstNonce = d1.all("SELECT rotation_id, outcome, rotated_at FROM habitat_ax_owner_device_rotation_nonces")[0];
    assert.equal(firstNonce.outcome, "rotated_unaudited");
    assert.ok(firstNonce.rotated_at);
    assert.equal(baseSecurity._rows.length, 0);
    assert.equal(replay.statusCode, 403);
    assert.equal(replay.body.code, "owner_attestation_replayed");
    assert.equal(Object.hasOwn(replay.body, "token"), false);
    assert.equal(d1.all("SELECT rotation_id FROM habitat_ax_owner_device_rotation_nonces").length, 1, "replay consumed no second nonce");
    fresh = await rotate(app, signedRequest(verifier));
  } finally {
    capture.restore();
  }
  assert.equal(fresh.statusCode, 200);
  assert.equal(typeof fresh.body.token, "string");
  assert.equal(await repo.verifyDeviceToken(fresh.body.token, OWNER_ID), true);
  const nonces = d1.all("SELECT rotation_id, outcome FROM habitat_ax_owner_device_rotation_nonces ORDER BY rotation_id");
  assert.equal(nonces.filter(row => row.outcome === "rotated_unaudited").length, 1);
  assert.equal(nonces.filter(row => row.outcome === "audited").length, 1);
  assert.equal(baseSecurity._rows.filter(event => event.category === "credential.rotation").length, 1);
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), fresh.body.token, digest(fresh.body.token), ATTESTATION_KEY, OPERATOR_TOKEN, WORKER_TOKEN, OLD_HASH, NEXT_HASH, request.body.attestation.mac];
  assertNoSecrets(JSON.stringify(lost.body) + JSON.stringify(replay.body) + "\n" + capture.logs.join("\n"), sensitive, "response loss evidence");
});

test("M065-R05 Worker batch rollback leaves old credential valid and nonce consumed; fresh proof recovers", async () => {
  const { app, verifier, repo, d1, baseSecurity } = await setupWorkerRoute();
  d1.state.failBatch = "afterFirst";
  const request = signedRequest(verifier);
  const capture = captureLogs();
  let failed;
  let replay;
  let fresh;
  try {
    failed = await rotate(app, request);
    replay = await rotate(app, request);
    assert.equal(failed.statusCode, 503);
    assert.equal(failed.body.code, "owner_rotation_unavailable");
    assert.equal(Object.hasOwn(failed.body, "token"), false);
    assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), true, "D1 batch rollback kept the old credential valid");
    const firstNonce = d1.all("SELECT rotation_id, outcome, rotated_at FROM habitat_ax_owner_device_rotation_nonces")[0];
    assert.equal(firstNonce.outcome, "consumed");
    assert.equal(firstNonce.rotated_at, null);
    assert.equal(baseSecurity._rows.length, 0);
    assert.equal(replay.statusCode, 403);
    assert.equal(replay.body.code, "owner_attestation_replayed");
    assert.equal(Object.hasOwn(replay.body, "token"), false);
    d1.state.failBatch = null;
    fresh = await rotate(app, signedRequest(verifier));
  } finally {
    capture.restore();
  }
  assert.equal(fresh.statusCode, 200);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), false);
  assert.equal(await repo.verifyDeviceToken(fresh.body.token, OWNER_ID), true);
  const nonces = d1.all("SELECT outcome FROM habitat_ax_owner_device_rotation_nonces ORDER BY rotation_id");
  assert.equal(nonces.filter(row => row.outcome === "consumed").length, 1);
  assert.equal(nonces.filter(row => row.outcome === "audited").length, 1);
  assert.equal(baseSecurity._rows.filter(event => event.category === "credential.rotation").length, 1);
  const sensitive = [OLD_TOKEN, digest(OLD_TOKEN), fresh.body.token, digest(fresh.body.token), ATTESTATION_KEY, OPERATOR_TOKEN, WORKER_TOKEN, request.body.attestation.mac];
  assertNoSecrets(JSON.stringify(failed.body) + JSON.stringify(replay.body) + "\n" + capture.logs.join("\n"), sensitive, "rollback evidence");
});

test("M065-R06 missing Worker configuration fails closed before nonce consumption or any credential change", async () => {
  const { app, verifier, repo, d1, baseSecurity } = await setupWorkerRoute({ withWorker: false });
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
  assert.match(res.body.error, /Worker is not configured/);
  assert.equal(Object.hasOwn(res.body, "token"), false);
  assert.equal(d1.all("SELECT rotation_id FROM habitat_ax_owner_device_rotation_nonces").length, 0, "no nonce consumed when Worker is missing");
  assert.equal(d1.state.batchCalls, 0);
  assert.equal(d1.state.restBatchAttempts, 0);
  assert.equal(baseSecurity._rows.length, 0);
  assert.equal(await repo.verifyDeviceToken(OLD_TOKEN, OWNER_ID), true);
  const device = deviceRow(d1);
  assert.equal(device.created_at, OLD_CREATED);
  assert.equal(device.last_seen_at, OLD_SEEN);
  assert.equal(device.device_json, JSON.stringify(OLD_INFO));
  assertNoSecrets(JSON.stringify(res.body) + "\n" + capture.logs.join("\n"), [OLD_TOKEN, digest(OLD_TOKEN), ATTESTATION_KEY, OPERATOR_TOKEN, WORKER_TOKEN, request.body.attestation.mac], "missing Worker evidence");
});
