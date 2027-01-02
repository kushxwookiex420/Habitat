import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_D1_DATABASE_ID,
  STAGING_CLOUDFLARE_ACCOUNT_ID,
  STAGING_D1_DATABASE_ID,
  STAGING_D1_DATABASE_NAME
} from "../staging-identity.mjs";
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
const STAGING_DB = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION_DB = "3a906029-bc64-4e2a-b648-163e34a2d502";
const STAGING_COMMIT = "7be5332d5681221377422029eb9a53efb9032928";
const STAGING_URL = "https://habitat-staging-e3ie.onrender.com";
const WORKER_URL = "https://habitat-staging-owner-rotation.example.workers.dev";
const WORKER_TOKEN = "mission-066-test-only-worker-token-0123456789";
const OWNER_ID = "s26-ultra";
const OTHER_ID = "other-phone";
const ATTESTATION_KEY = "mission-066-test-only-attestation-key-0123456789";
const OPERATOR_TOKEN = "mission-066-operator-test-only";
const OLD_TOKEN = "mission-066-old-device-token-test-only";
const CURRENT_HASH = createHash("sha256").update("mission-066-current-hash-test-only").digest("hex");
const OLD_HASH = createHash("sha256").update("mission-066-old-hash-test-only").digest("hex");
const NEXT_HASH = createHash("sha256").update("mission-066-next-hash-test-only").digest("hex");
const NEXT_HASH_2 = createHash("sha256").update("mission-066-next-hash-two-test-only").digest("hex");
const NEXT_HASH_3 = createHash("sha256").update("mission-066-next-hash-three-test-only").digest("hex");
const ROT_ID = "rot_mission_066_test_1";
const ROT_ID_2 = "rot_mission_066_test_2";
const ROT_ID_3 = "rot_mission_066_test_3";
const ROTATED_AT = "2027-01-02T08:00:00.000Z";
const OLD_CREATED = "2026-12-01T00:00:00.000Z";
const OLD_SEEN = "2026-12-10T00:00:00.000Z";
const OLD_INFO = { model: "SM-S948U1", androidRelease: "16" };
const NONCE_1 = "mission-066-test-nonce-012345678901";
const NONCE_2 = "mission-066-test-nonce-012345678902";
const NONCE_3 = "mission-066-test-nonce-012345678903";
const STATEMENT_HASH = createHash("sha256").update("mission-066-statement").digest("hex");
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
    delayBatch: false,
    overrideBatch: undefined,
    lastBatchResults: null
  };
  const d1 = {
    db,
    state,
    prepare(sql) {
      return {
        sql,
        params: [],
        bind(...args) { this.params = args; return this; }
      };
    },
    async batch(statements) {
      state.batchCalls += 1;
      state.batches.push(statements.map(item => ({ sql: item.sql, params: item.params })));
      if (state.delayBatch) await new Promise(resolve => setTimeout(resolve, 5));
      if (state.failBatch === "before") throw new Error("simulated_d1_batch_rejected");
      if (state.overrideBatch !== undefined) {
        const value = typeof state.overrideBatch === "function" ? state.overrideBatch(statements) : state.overrideBatch;
        state.lastBatchResults = value;
        return value;
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (const statement of statements) {
          if (state.failBatch === "afterFirst" && results.length === 1) throw new Error("simulated_d1_batch_statement_failure");
          const rows = db.prepare(statement.sql).all(...statement.params);
          results.push({ success: true, results: rows, meta: { changes: rows.length } });
          if (state.failBatch === "afterFirst" && results.length === 1) throw new Error("simulated_d1_batch_statement_failure");
        }
        db.exec("COMMIT");
        state.lastBatchResults = results;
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
    [keyId, nonce, ownerDeviceId, STATEMENT_HASH, "2027-01-02T07:59:00.000Z", "2027-01-02T08:02:00.000Z", "2027-01-02T08:00:00.000Z", rotationId, outcome, rotatedAt]
  );
}

function deviceRow(d1, deviceId = OWNER_ID) {
  return d1.all("SELECT device_id, token_hash, created_at, last_seen_at, device_json, revoked_at FROM habitat_paired_devices WHERE device_id = ?", [deviceId])[0];
}

function nonceRow(d1, rotationId = ROT_ID) {
  return d1.all("SELECT rotation_id, outcome, rotated_at, owner_device_id FROM habitat_ax_owner_device_rotation_nonces WHERE rotation_id = ?", [rotationId])[0];
}

function snapshot(d1) {
  return JSON.stringify({
    devices: d1.all("SELECT device_id, token_hash, created_at, last_seen_at, device_json, revoked_at FROM habitat_paired_devices ORDER BY device_id"),
    nonces: d1.all("SELECT rotation_id, outcome, rotated_at, owner_device_id FROM habitat_ax_owner_device_rotation_nonces ORDER BY rotation_id")
  });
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

function workerRequest(payload = defaultPayload(), { token = WORKER_TOKEN } = {}) {
  return new Request(WORKER_URL + "/rotate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token
    },
    body: JSON.stringify(payload)
  });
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

test("M066-CONFIG-01 Wrangler name, Worker pins, staging-identity constants and committed documentation agree on the established staging D1 identity", () => {
  const config = read("workers/owner-credential-rotation/wrangler.toml");
  const workerSource = read("workers/owner-credential-rotation/src/index.mjs");
  const verification = read("docs/D1_STAGING_VERIFICATION.md");
  const continuity = read("AX_CONTINUITY.md");

  assert.equal(STAGING_D1_DATABASE_NAME, "ax-nexus-habitat-nonprod");
  assert.equal(STAGING_D1_DATABASE_ID, STAGING_DB);
  assert.equal(PRODUCTION_D1_DATABASE_ID, PRODUCTION_DB);
  assert.equal(STAGING_CLOUDFLARE_ACCOUNT_ID, "e43f2644d05e76ecbcf537d67480d607");
  assert.match(verification, /ax-nexus-habitat-nonprod/);
  assert.match(verification, /0fdf1ac9-65a3-4e83-8042-f3fa52282068/);
  assert.match(verification, /3a906029-bc64-4e2a-b648-163e34a2d502/);
  assert.match(continuity, /ax-nexus-habitat-nonprod/);
  assert.match(continuity, /0fdf1ac9-65a3-4e83-8042-f3fa52282068/);

  assert.match(config, /name = "habitat-staging-owner-rotation"/);
  assert.match(config, /\[\[d1_databases\]\]\s*\nbinding = "DB"\s*\ndatabase_name = "ax-nexus-habitat-nonprod"\s*\ndatabase_id = "0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.equal(config.includes('database_name = "habitat-staging"'), false, "obsolete binding label is gone");
  assert.equal((config.match(/\[\[d1_databases\]\]/g) || []).length, 1, "one D1 binding only");
  assert.equal(/database_id\s*=\s*"3a906029-bc64-4e2a-b648-163e34a2d502"/.test(config), false, "production database is never bound");
  assert.equal(/^\s*preview_database_id\s*=/m.test(config), false);
  assert.equal(/migrations_dir\s*=/.test(config), false);
  assert.equal(/HABITAT_ROTATION_WORKER_TOKEN\s*=/.test(config), false);
  assert.match(config, /HABITAT_STAGING_D1_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.match(config, /HABITAT_PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502"/);
  assert.match(workerSource, /STAGING_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068"/);
  assert.match(workerSource, /PRODUCTION_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502"/);
});

test("M066-I01 a valid rotation changes exactly one device hash and finalizes exactly one nonce", async () => {
  const d1 = createFakeD1();
  seedDevice(d1);
  seedDevice(d1, { deviceId: OTHER_ID, tokenHash: digest("mission-066-other-device"), createdAt: "2026-11-01T00:00:00.000Z", lastSeenAt: "2026-11-02T00:00:00.000Z", deviceInfo: { model: "other" } });
  seedNonce(d1, { rotationId: ROT_ID, nonce: NONCE_1 });
  seedNonce(d1, { rotationId: ROT_ID_2, nonce: NONCE_2, ownerDeviceId: OTHER_ID });
  const beforeOtherDevice = deviceRow(d1, OTHER_ID);
  const beforeOtherNonce = nonceRow(d1, ROT_ID_2);
  const capture = captureLogs();
  let response;
  try {
    response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  } finally {
    capture.restore();
  }
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(d1.state.lastBatchResults.map(item => item.results.length), [1, 1], "each coupled UPDATE returns its single expected row");
  const devices = d1.all("SELECT device_id, token_hash FROM habitat_paired_devices ORDER BY device_id");
  const changedDevices = devices.filter(row => row.token_hash !== (row.device_id === OWNER_ID ? OLD_HASH : beforeOtherDevice.token_hash));
  assert.equal(changedDevices.length, 1, "exactly one device hash changed");
  assert.equal(changedDevices[0].device_id, OWNER_ID);
  const owner = deviceRow(d1);
  assert.equal(owner.token_hash, NEXT_HASH);
  assert.equal(owner.created_at, OLD_CREATED);
  assert.equal(owner.last_seen_at, OLD_SEEN);
  assert.equal(owner.device_json, JSON.stringify(OLD_INFO));
  assert.equal(owner.revoked_at, null);
  assert.deepEqual(deviceRow(d1, OTHER_ID), beforeOtherDevice, "other device is untouched");
  const nonces = d1.all("SELECT rotation_id, outcome FROM habitat_ax_owner_device_rotation_nonces ORDER BY rotation_id");
  const finalized = nonces.filter(row => row.outcome === "rotated_unaudited");
  assert.equal(finalized.length, 1, "exactly one nonce was finalized");
  assert.equal(finalized[0].rotation_id, ROT_ID);
  assert.equal(nonceRow(d1).rotated_at, ROTATED_AT);
  assert.deepEqual(nonceRow(d1, ROT_ID_2), beforeOtherNonce, "other nonce is untouched");
  assert.equal(d1.state.batchCalls, 1);
  assert.equal(d1.state.batches[0].length, 2);
  assertNoSecrets(JSON.stringify(d1.state.lastBatchResults), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], "RETURNING rows");
  assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], "valid rotation logs");
});

test("M066-I02 a stale old-token hash causes the batch to change nothing and fail safely", async () => {
  const d1 = createFakeD1();
  seedDevice(d1, { tokenHash: CURRENT_HASH });
  seedNonce(d1);
  const before = snapshot(d1);
  const response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(defaultPayload({ previousTokenHash: OLD_HASH, nextTokenHash: NEXT_HASH })), workerEnvFor(d1));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, code: "rotation_conflict" });
  assert.deepEqual(d1.state.lastBatchResults.map(item => item.results.length), [0, 0]);
  assert.equal(snapshot(d1), before, "device hash and consumed nonce remain unchanged");
  assert.equal(deviceRow(d1).token_hash, CURRENT_HASH);
  assert.equal(nonceRow(d1).outcome, "consumed");
  assert.equal(nonceRow(d1).rotated_at, null);
});

test("M066-I03 a consumed, audited, failed-audit or replayed nonce cannot authorize another rotation", async () => {
  for (const outcome of ["audited", "rotated_unaudited", "audit_failed"]) {
    const d1 = createFakeD1();
    seedDevice(d1);
    seedNonce(d1, { outcome, rotatedAt: ROTATED_AT });
    const before = snapshot(d1);
    const response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
    assert.equal(response.status, 409, "nonce outcome " + outcome + " is not consumed");
    assert.deepEqual(await response.json(), { ok: false, code: "rotation_conflict" });
    assert.deepEqual(d1.state.lastBatchResults.map(item => item.results.length), [0, 0]);
    assert.equal(snapshot(d1), before);
  }

  const d1 = createFakeD1();
  seedDevice(d1);
  seedNonce(d1);
  const first = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(first.status, 200);
  const afterFirst = snapshot(d1);
  const replay = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { ok: false, code: "rotation_conflict" });
  assert.deepEqual(d1.state.lastBatchResults.map(item => item.results.length), [0, 0]);
  assert.equal(snapshot(d1), afterFirst, "replay changed neither device nor nonce");
  assert.equal(d1.all("SELECT rotation_id FROM habitat_ax_owner_device_rotation_nonces").length, 1);
});

test("M066-I04 concurrent rotation attempts have at most one successful winner", async () => {
  const d1 = createFakeD1();
  seedDevice(d1);
  seedNonce(d1, { rotationId: ROT_ID, nonce: NONCE_1 });
  seedNonce(d1, { rotationId: ROT_ID_2, nonce: NONCE_2 });
  seedNonce(d1, { rotationId: ROT_ID_3, nonce: NONCE_3 });
  d1.state.delayBatch = true;
  const attempts = [
    defaultPayload({ rotationId: ROT_ID, nextTokenHash: NEXT_HASH }),
    defaultPayload({ rotationId: ROT_ID_2, nextTokenHash: NEXT_HASH_2 }),
    defaultPayload({ rotationId: ROT_ID_3, nextTokenHash: NEXT_HASH_3 })
  ];
  const responses = await Promise.all(attempts.map(payload => handleOwnerCredentialRotationWorkerRequest(workerRequest(payload), workerEnvFor(d1))));
  const statuses = responses.map(response => response.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409, 409], "at most one concurrent request wins");
  for (const response of responses.filter(item => item.status === 409)) {
    assert.deepEqual(await response.json(), { ok: false, code: "rotation_conflict" });
  }
  const nonces = [nonceRow(d1, ROT_ID), nonceRow(d1, ROT_ID_2), nonceRow(d1, ROT_ID_3)];
  assert.equal(nonces.filter(row => row.outcome === "rotated_unaudited").length, 1);
  assert.equal(nonces.filter(row => row.outcome === "consumed").length, 2);
  const winnerIndex = nonces.findIndex(row => row.outcome === "rotated_unaudited");
  const winnerHash = [NEXT_HASH, NEXT_HASH_2, NEXT_HASH_3][winnerIndex];
  assert.equal(deviceRow(d1).token_hash, winnerHash);
  assert.equal([NEXT_HASH, NEXT_HASH_2, NEXT_HASH_3].filter(hash => hash === deviceRow(d1).token_hash).length, 1);
  assert.equal(deviceRow(d1).last_seen_at, OLD_SEEN);
  assert.equal(deviceRow(d1).device_json, JSON.stringify(OLD_INFO));
});

test("M066-I05 a zero-row conditional update cannot produce an accepted mixed outcome; rejection is application validation, not rollback", async () => {
  const d1 = createFakeD1();
  seedDevice(d1, { tokenHash: CURRENT_HASH });
  seedNonce(d1);
  const payload = defaultPayload({ previousTokenHash: OLD_HASH, nextTokenHash: CURRENT_HASH });
  const capture = captureLogs();
  let response;
  try {
    response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(payload), workerEnvFor(d1));
  } finally {
    capture.restore();
  }
  assert.deepEqual(d1.state.lastBatchResults.map(item => item.results.length), [0, 1], "device UPDATE matched 0 rows while nonce UPDATE matched 1 row");
  assert.equal(response.status, 503, "mixed result is not accepted as success");
  const responseText = await response.text();
  assert.deepEqual(JSON.parse(responseText), { ok: false, code: "rotation_outcome_not_recorded" });
  assert.equal(response.status === 200, false);
  assert.equal(deviceRow(d1).token_hash, CURRENT_HASH, "zero-row device UPDATE did not replace the token hash");
  assert.equal(nonceRow(d1).outcome, "rotated_unaudited", "D1 batch committed the successful second statement; the Worker rejected the response rather than claiming rollback");
  assert.equal(nonceRow(d1).rotated_at, ROTATED_AT);
  assert.equal(d1.state.batchCalls, 1);
  assertNoSecrets(responseText + capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, CURRENT_HASH], "mixed outcome response");
});

test("M066-I06 unexpected RETURNING shapes, row counts or row identities fail closed", async () => {
  const cases = [
    ["non-array batch result", null, "rotation_transaction_failed"],
    ["one batch result", [{ success: true, results: [{ device_id: OWNER_ID }] }], "rotation_transaction_failed"],
    ["three batch results", [{ success: true, results: [] }, { success: true, results: [] }, { success: true, results: [] }], "rotation_transaction_failed"],
    ["item results not array", [{ success: true, results: null }, { success: true, results: [] }], "rotation_transaction_failed"],
    ["item success false", [{ success: false, results: [] }, { success: true, results: [] }], "rotation_transaction_failed"],
    ["item success missing", [{ results: [{ device_id: OWNER_ID }] }, { results: [{ rotation_id: ROT_ID }] }], "rotation_transaction_failed"],
    ["mixed one/zero", [{ success: true, results: [{ device_id: OWNER_ID }] }, { success: true, results: [] }], "rotation_outcome_not_recorded"],
    ["mixed zero/one", [{ success: true, results: [] }, { success: true, results: [{ rotation_id: ROT_ID }] }], "rotation_outcome_not_recorded"],
    ["null row", [{ success: true, results: [null] }, { success: true, results: [{ rotation_id: ROT_ID }] }], "rotation_outcome_not_recorded"],
    ["wrong device identity", [{ success: true, results: [{ device_id: OTHER_ID }] }, { success: true, results: [{ rotation_id: ROT_ID }] }], "rotation_outcome_not_recorded"],
    ["wrong rotation identity", [{ success: true, results: [{ device_id: OWNER_ID }] }, { success: true, results: [{ rotation_id: ROT_ID_2 }] }], "rotation_outcome_not_recorded"],
    ["duplicate device rows", [{ success: true, results: [{ device_id: OWNER_ID }, { device_id: OWNER_ID }] }, { success: true, results: [{ rotation_id: ROT_ID }] }], "rotation_outcome_not_recorded"],
    ["duplicate nonce rows", [{ success: true, results: [{ device_id: OWNER_ID }] }, { success: true, results: [{ rotation_id: ROT_ID }, { rotation_id: ROT_ID }] }], "rotation_outcome_not_recorded"]
  ];
  for (const [name, fakeResults, expectedCode] of cases) {
    const d1 = createFakeD1();
    d1.state.overrideBatch = fakeResults;
    const capture = captureLogs();
    let response;
    try {
      response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnvFor(d1));
    } finally {
      capture.restore();
    }
    assert.equal(response.status, 503, name + " must return 503");
    assert.deepEqual(await response.json(), { ok: false, code: expectedCode }, name + " must fail closed");
    assert.equal(response.status === 200, false, name + " must not be accepted");
    assert.equal(d1.state.batchCalls, 1, name + " reaches D1 batch exactly once");
    assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], name + " logs");
  }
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
    CLOUDFLARE_ACCOUNT_ID: STAGING_CLOUDFLARE_ACCOUNT_ID,
    HABITAT_D1_DATABASE_ID: STAGING_DB,
    HABITAT_PRODUCTION_D1_DATABASE_ID: PRODUCTION_DB,
    HABITAT_BASE_URL: STAGING_URL,
    HABITAT_EXPECTED_STAGING_COMMIT: STAGING_COMMIT,
    RENDER_GIT_COMMIT: STAGING_COMMIT,
    HABITAT_OWNER_DEVICE_ID: OWNER_ID,
    HABITAT_OPERATOR_TOKEN: OPERATOR_TOKEN,
    HABITAT_AX_BRIDGE_TOKEN: "mission-066-bridge-test-only",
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
    headers: { authorization: "Bearer " + OPERATOR_TOKEN, "x-correlation-id": "corr-m066-test" },
    body: {
      deviceId: OWNER_ID,
      statement: ownerDeviceRotationStatement(OWNER_ID),
      attestation: signed.attestation
    }
  };
}

async function setupWorkerRoute({ securityFails = false } = {}) {
  const d1 = createFakeD1();
  seedDevice(d1, { tokenHash: digest(OLD_TOKEN) });
  const workerEnv = workerEnvFor(d1);
  const workerFetch = async (url, init) => handleOwnerCredentialRotationWorkerRequest(new Request(url, {
    method: init.method,
    headers: init.headers,
    body: init.body
  }), workerEnv);
  const rotationWorker = createOwnerRotationWorkerClient({ url: WORKER_URL, token: WORKER_TOKEN, fetchImpl: workerFetch });
  const repo = createD1DeviceCommandRepository({
    accountId: STAGING_CLOUDFLARE_ACCOUNT_ID,
    databaseId: STAGING_DB,
    apiToken: "mission-066-test-only-d1-token",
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
  return { app, verifier, repo, d1, baseSecurity };
}

const rotate = (app, req) => invoke(app, "POST " + OWNER_DEVICE_ROTATION_ROUTE, req);

test("M066-I07 an audit persistence failure cannot release a new credential", async () => {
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
  assert.equal(Object.hasOwn(res.body, "token"), false, "audit failure returns no credential");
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

test("M066-I08 production database identity and production guard misuse are rejected before any D1 call", async () => {
  const d1 = createFakeD1();
  const capture = captureLogs();
  const cases = [
    ["production bound as active database", workerEnvFor(d1, { HABITAT_D1_DATABASE_ID: PRODUCTION_DB }), "production_database_refused"],
    ["production bound and declared as staging", workerEnvFor(d1, { HABITAT_D1_DATABASE_ID: PRODUCTION_DB, HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_DB }), "production_database_refused"],
    ["production environment with production database", workerEnvFor(d1, { HABITAT_ENVIRONMENT: "production", HABITAT_D1_DATABASE_ID: PRODUCTION_DB }), "staging_environment_required"],
    ["production environment with staging database", workerEnvFor(d1, { HABITAT_ENVIRONMENT: "production" }), "staging_environment_required"],
    ["production guard points at staging", workerEnvFor(d1, { HABITAT_PRODUCTION_D1_DATABASE_ID: STAGING_DB }), "production_guard_mismatch"],
    ["declared staging points at production", workerEnvFor(d1, { HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_DB }), "staging_database_mismatch"]
  ];
  try {
    for (const [name, env, expectedCode] of cases) {
      const response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), env);
      assert.equal(response.status, 403, name + " returns 403");
      assert.deepEqual(await response.json(), { ok: false, code: expectedCode }, name + " returns " + expectedCode);
    }
  } finally {
    capture.restore();
  }
  assert.equal(d1.state.batchCalls, 0, "refused identity never reaches D1 batch");
  assert.equal(d1.state.restBatchAttempts, 0);
  assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], "identity refusal logs");
});

test("M066-I09 missing, malformed or mismatched Worker and client configuration fails closed", async () => {
  const d1 = createFakeD1();
  const without = (key) => {
    const env = workerEnvFor(d1);
    delete env[key];
    return env;
  };
  const cases = [
    ["missing environment", without("HABITAT_ENVIRONMENT"), 403, "staging_environment_required"],
    ["malformed environment", workerEnvFor(d1, { HABITAT_ENVIRONMENT: "staging-2" }), 403, "staging_environment_required"],
    ["missing database id", without("HABITAT_D1_DATABASE_ID"), 403, "staging_database_mismatch"],
    ["malformed database id", workerEnvFor(d1, { HABITAT_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa5228206" }), 403, "staging_database_mismatch"],
    ["missing declared staging id", without("HABITAT_STAGING_D1_DATABASE_ID"), 403, "staging_database_mismatch"],
    ["malformed declared staging id", workerEnvFor(d1, { HABITAT_STAGING_D1_DATABASE_ID: "not-a-uuid" }), 403, "staging_database_mismatch"],
    ["missing production guard", without("HABITAT_PRODUCTION_D1_DATABASE_ID"), 403, "production_guard_mismatch"],
    ["malformed production guard", workerEnvFor(d1, { HABITAT_PRODUCTION_D1_DATABASE_ID: "3a906029-bc64-4e2a-b648-163e34a2d50" }), 403, "production_guard_mismatch"],
    ["missing Worker token", without("HABITAT_ROTATION_WORKER_TOKEN"), 503, "rotation_worker_not_configured"],
    ["blank Worker token", workerEnvFor(d1, { HABITAT_ROTATION_WORKER_TOKEN: "                        " }), 503, "rotation_worker_not_configured"],
    ["short Worker token", workerEnvFor(d1, { HABITAT_ROTATION_WORKER_TOKEN: "short" }), 503, "rotation_worker_not_configured"],
    ["missing DB binding", workerEnvFor(d1, { DB: null }), 503, "d1_binding_missing"],
    ["DB without prepare", workerEnvFor(d1, { DB: { batch: async () => [] } }), 503, "d1_binding_missing"],
    ["DB without batch", workerEnvFor(d1, { DB: { prepare() { return {}; } } }), 503, "d1_binding_missing"],
    ["DB prepare not function", workerEnvFor(d1, { DB: { prepare: true, batch: async () => [] } }), 503, "d1_binding_missing"]
  ];
  const capture = captureLogs();
  try {
    for (const [name, env, expectedStatus, expectedCode] of cases) {
      const response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), env);
      assert.equal(response.status, expectedStatus, name + " status");
      assert.deepEqual(await response.json(), { ok: false, code: expectedCode }, name + " code");
    }
  } finally {
    capture.restore();
  }
  assert.equal(d1.state.batchCalls, 0, "invalid Worker configuration performs no D1 batch");
  assertNoSecrets(capture.logs.join("\n"), [WORKER_TOKEN, OLD_HASH, NEXT_HASH], "invalid Worker configuration logs");

  const validPayload = defaultPayload();
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return { ok: true, status: 200, async json() { return { ok: true }; } };
  };
  for (const config of [
    { url: undefined, token: WORKER_TOKEN },
    { url: WORKER_URL, token: undefined },
    { url: "http://habitat-staging-owner-rotation.example.workers.dev", token: WORKER_TOKEN },
    { url: "https://other-worker.example.workers.dev", token: WORKER_TOKEN },
    { url: WORKER_URL + "/rotate", token: WORKER_TOKEN },
    { url: "not-a-url", token: WORKER_TOKEN },
    { url: WORKER_URL, token: "short" }
  ]) {
    const client = createOwnerRotationWorkerClient({ ...config, fetchImpl });
    assert.equal(client.configured, false, "invalid client configuration is not configured");
    assert.equal(client.origin, null);
    await assert.rejects(client.rotate(validPayload), /not configured/);
  }
  assert.equal(normalizeOwnerRotationWorkerUrl(undefined), null);
  assert.equal(fetchCalls, 0, "invalid client configuration performs no fetch");
});
