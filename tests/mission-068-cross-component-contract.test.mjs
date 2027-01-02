import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_D1_DATABASE_ID as PRODUCTION_DB,
  STAGING_CLOUDFLARE_ACCOUNT_ID as STAGING_ACCOUNT,
  STAGING_D1_DATABASE_ID as STAGING_DB
} from "../staging-identity.mjs";
import { createD1DeviceCommandRepository } from "../d1-device-command-repository.mjs";
import { createOwnerRotationWorkerClient } from "../ax-rotation-worker-client.mjs";
import { handleOwnerCredentialRotationWorkerRequest } from "../workers/owner-credential-rotation/src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
const WORKER_TOKEN = "mission-068-test-only-worker-token-0123456789";
const WORKER_URL = "https://habitat-staging-owner-rotation.example.workers.dev";
const OWNER_ID = "android-b01dcf50-4053-41af-ac89-ebfc1260cb70";
const ROT_ID = "rot_mission_068_contract_1";
const ROTATED_AT = "2027-01-02T09:00:00.000Z";
const PREV_HASH = "a".repeat(64);
const NEXT_HASH = "b".repeat(64);

function workerPayload(overrides = {}) {
  return { deviceId: OWNER_ID, previousTokenHash: PREV_HASH, nextTokenHash: NEXT_HASH, rotationId: ROT_ID, rotatedAt: ROTATED_AT, ...overrides };
}

function workerEnv(d1, overrides = {}) {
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

function fakeBatchD1(results) {
  const state = { batchCalls: 0 };
  return {
    state,
    prepare(sql) {
      return { sql, bind(...params) { this.params = params; return this; } };
    },
    async batch(statements) {
      state.batchCalls += 1;
      state.statements = statements;
      return typeof results === "function" ? results(statements) : results;
    }
  };
}

function workerRequest() {
  return new Request(WORKER_URL + "/rotate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + WORKER_TOKEN },
    body: JSON.stringify(workerPayload())
  });
}

test("M068-C01 missing Worker URL or token fails closed before any fetch or D1 operation", async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error("network must not be called");
  };
  for (const config of [
    { url: undefined, token: WORKER_TOKEN },
    { url: WORKER_URL, token: undefined },
    { url: WORKER_URL, token: "" },
    { url: WORKER_URL, token: "short" },
    { url: "http://habitat-staging-owner-rotation.example.workers.dev", token: WORKER_TOKEN },
    { url: "https://habitat-1-szzd.onrender.com", token: WORKER_TOKEN }
  ]) {
    const client = createOwnerRotationWorkerClient({ ...config, fetchImpl });
    assert.equal(client.configured, false);
    assert.equal(client.origin, null);
    await assert.rejects(client.rotate(workerPayload()), /not configured/);
  }
  assert.equal(fetchCalls, 0, "invalid client configuration never touches the network");

  const repo = createD1DeviceCommandRepository({
    accountId: STAGING_ACCOUNT,
    databaseId: STAGING_DB,
    apiToken: "mission-068-test-only-d1-token",
    fetchImpl,
    rotationWorker: createOwnerRotationWorkerClient({ url: undefined, token: undefined, fetchImpl })
  });
  assert.equal(repo.rotationReady, false);
  await assert.rejects(
    repo.rotateDeviceToken({ deviceId: OWNER_ID, nextTokenHash: NEXT_HASH, rotationId: ROT_ID, rotatedAt: ROTATED_AT }),
    /not configured/
  );
  assert.equal(fetchCalls, 0, "missing Worker configuration fails before reading or writing D1");
});

test("M068-C02 Worker client performs one attempt and never retries a consumed proof request", async () => {
  let fetchCalls = 0;
  const payload = workerPayload();
  const clientWith = (fetchImpl) => createOwnerRotationWorkerClient({ url: WORKER_URL, token: WORKER_TOKEN, fetchImpl });

  const networkFailure = clientWith(async () => { fetchCalls += 1; throw new Error("simulated_network_failure"); });
  await assert.rejects(networkFailure.rotate(payload), /request failed/);
  assert.equal(fetchCalls, 1);

  fetchCalls = 0;
  const conflict = clientWith(async () => {
    fetchCalls += 1;
    return { ok: false, status: 409, async json() { return { ok: false, code: "rotation_conflict" }; } };
  });
  assert.deepEqual(await conflict.rotate(payload), { ok: false, code: "rotation_conflict" });
  assert.equal(fetchCalls, 1);

  fetchCalls = 0;
  const mixed = clientWith(async () => {
    fetchCalls += 1;
    return { ok: false, status: 503, async json() { return { ok: false, code: "rotation_outcome_not_recorded" }; } };
  });
  assert.deepEqual(await mixed.rotate(payload), { ok: false, code: "rotation_outcome_not_recorded" });
  assert.equal(fetchCalls, 1);

  fetchCalls = 0;
  const rejected = clientWith(async () => {
    fetchCalls += 1;
    return { ok: false, status: 503, async json() { return { ok: false, code: "rotation_transaction_failed" }; } };
  });
  await assert.rejects(rejected.rotate(payload), /request failed/);
  assert.equal(fetchCalls, 1, "one request, no automatic retry on any failure");
});

test("M068-C03 Worker account, database and production-guard identity remain pinned in config and source", () => {
  const config = read("workers/owner-credential-rotation/wrangler.toml");
  const source = read("workers/owner-credential-rotation/src/index.mjs");
  assert.match(config, /name = "habitat-staging-owner-rotation"/);
  assert.match(config, new RegExp(`account_id = "${STAGING_ACCOUNT}"`));
  assert.match(config, /HABITAT_ENVIRONMENT = "staging"/);
  assert.match(config, new RegExp(`HABITAT_D1_DATABASE_ID = "${STAGING_DB}"`));
  assert.match(config, new RegExp(`HABITAT_STAGING_D1_DATABASE_ID = "${STAGING_DB}"`));
  assert.match(config, new RegExp(`HABITAT_PRODUCTION_D1_DATABASE_ID = "${PRODUCTION_DB}"`));
  assert.match(config, new RegExp(`database_name = "ax-nexus-habitat-nonprod"\\s*\\ndatabase_id = "${STAGING_DB}"`));
  assert.equal(/database_id\s*=\s*"3a906029-bc64-4e2a-b648-163e34a2d502"/.test(config), false);
  assert.equal(/preview_database_id\s*=/.test(config), false);
  assert.equal(/migrations_dir\s*=/.test(config), false);
  assert.equal(/HABITAT_ROTATION_WORKER_TOKEN\s*=/.test(config), false);
  assert.match(source, new RegExp(`STAGING_DATABASE_ID = "${STAGING_DB}"`));
  assert.match(source, new RegExp(`PRODUCTION_DATABASE_ID = "${PRODUCTION_DB}"`));

  const blueprint = read("render.staging.yaml");
  assert.match(blueprint, /key: HABITAT_ROTATION_WORKER_URL\n\s+sync: false/);
  assert.match(blueprint, /key: HABITAT_ROTATION_WORKER_TOKEN\n\s+sync: false/);
  assert.equal(blueprint.includes("mission-068-test-only"), false);
});

test("M068-C04 Android import keeps the existing device id and Keystore alias and verifies read-only before writing", () => {
  const bridge = read("app/src/main/java/com/habitat/AndroidDeviceBridge.kt");
  const helper = read("app/src/main/java/com/habitat/OwnerCredentialImport.kt");
  assert.match(bridge, /private const val KEY_ALIAS = "habitat_ax_device_bridge_v1"/);
  assert.match(bridge, /private const val GATEWAY_KEY_ALIAS = "habitat_ax_gateway_bridge_v1"/);

  const importStart = bridge.indexOf("fun importRotatedCredential");
  const importEnd = bridge.indexOf("fun clearCredentials", importStart);
  assert.ok(importStart > -1 && importEnd > importStart);
  const importBlock = bridge.slice(importStart, importEnd);
  assert.match(importBlock, /OwnerCredentialImport\.existingDeviceId\(prefs\.getString\("device_id", null\)\)/);
  assert.equal(/\.putString\("device_id"/.test(importBlock), false, "credential import never writes device_id");
  assert.equal(/\.remove\("device_id"/.test(importBlock), false, "credential import never removes device_id");
  assert.equal(/\.putString\("encrypted_token"/.test(importBlock), true, "only encrypted_token is committed");
  assert.match(importBlock, /getOrCreateKey\(\)/, "existing non-exportable alias is used");
  assert.ok(importBlock.indexOf("verifyRotatedCredential(clean, existingDeviceId)") > -1);
  assert.ok(importBlock.indexOf("verifyRotatedCredential(clean, existingDeviceId)") < importBlock.indexOf('putString("encrypted_token"'), "server verification happens before the local write");
  assert.equal(/Log\.|println|System\.out/.test(importBlock), false, "no credential logging");

  const verifyStart = bridge.indexOf("private fun verifyRotatedCredential");
  const verifyEnd = importStart;
  assert.ok(verifyStart > -1 && verifyEnd > verifyStart);
  const verifyBlock = bridge.slice(verifyStart, verifyEnd);
  assert.match(verifyBlock, /"\/device\/credential\/verify"/);
  assert.match(verifyBlock, /JSONObject\(\)\.put\("deviceId", existingDeviceId\)/);
  assert.match(verifyBlock, /response\.optBoolean\("ok", false\)/);
  assert.match(verifyBlock, /response\.optBoolean\("verified", false\)/);
  assert.match(verifyBlock, /response\.optString\("deviceId", ""\) == existingDeviceId/);
  assert.equal(/putString|commit\(|apply\(|Log\.|println/.test(verifyBlock), false, "verification is read-only and never logs");

  assert.equal(/Log\.|println|System\.out|print\(/.test(helper), false);
  assert.match(helper, /fun existingDeviceId\(input: String\?\): String\?/);
  assert.match(helper, /it never creates or changes an identity/);
});

test("M068-C05 credential verification route calls only read-only verifyDeviceToken", () => {
  const source = read("device-command-bridge.mjs");
  const start = source.indexOf("const requireCredentialVerifyDevice");
  const end = source.indexOf('app.get("/ax/device/devices"', start);
  assert.ok(start > -1 && end > start);
  const region = source.slice(start, end);
  const storeCalls = [...region.matchAll(/store\.([A-Za-z0-9_]+)\(/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(storeCalls)], ["verifyDeviceToken"]);
  assert.match(region, /return res\.json\(\{ ok: true, verified: true, deviceId: req\.habitatVerifyDeviceId \}\)/);
  assert.equal(/securityEvents|audit\(|touchDevice|updateDeviceInfo|consumeRotationNonce|rotateDeviceToken/.test(region), false, "verification performs no metadata, pairing, nonce or audit write");
});

test("M068-C06 mixed D1 [0,1] and [1,0] outcomes fail closed with 503 and no credential, documented as application validation not rollback", async () => {
  const docs = read("docs/MISSION_066_PREDEPLOYMENT_SECURITY_CORRECTION.md");
  assert.match(docs, /\[0,\s*1\]/, "mission record documents the crafted mixed D1 outcome");
  assert.match(docs, /application-level response validation|application validation/i);

  for (const results of [
    [{ success: true, results: [] }, { success: true, results: [{ rotation_id: ROT_ID }] }],
    [{ success: true, results: [{ device_id: OWNER_ID }] }, { success: true, results: [] }]
  ]) {
    const d1 = fakeBatchD1(results);
    const response = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnv(d1));
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.deepEqual(body, { ok: false, code: "rotation_outcome_not_recorded" });
    assert.equal(Object.hasOwn(body, "token"), false);
    assert.equal(Object.hasOwn(body, "credential"), false);
    assert.equal(d1.state.batchCalls, 1, "no automatic retry of the mixed batch");
  }

  const bothZero = fakeBatchD1([{ success: true, results: [] }, { success: true, results: [] }]);
  const conflict = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnv(bothZero));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { ok: false, code: "rotation_conflict" });
  assert.equal(bothZero.state.batchCalls, 1);
  const failed = await handleOwnerCredentialRotationWorkerRequest(workerRequest(), workerEnv(fakeBatchD1(async () => { throw new Error("simulated_batch_failure"); })));
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { ok: false, code: "rotation_transaction_failed" });
});
