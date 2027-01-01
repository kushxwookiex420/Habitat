import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const bridge = await readFile(new URL("../app/src/main/java/com/habitat/AndroidDeviceBridge.kt", import.meta.url), "utf8");
const main = await readFile(new URL("../app/src/main/java/com/habitat/MainActivity.kt", import.meta.url), "utf8");
const credential = await readFile(new URL("../app/src/main/java/com/habitat/GatewayHeartbeatCredential.kt", import.meta.url), "utf8");
const jobService = await readFile(new URL("../app/src/main/java/com/habitat/DeviceBridgeJobService.kt", import.meta.url), "utf8");
const manifest = await readFile(new URL("../app/src/main/AndroidManifest.xml", import.meta.url), "utf8");
const backupRules = await readFile(new URL("../app/src/main/res/xml/backup_rules.xml", import.meta.url), "utf8");
const extractionRules = await readFile(new URL("../app/src/main/res/xml/data_extraction_rules.xml", import.meta.url), "utf8");

function slice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, "missing source marker: " + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, "missing source end marker: " + endMarker);
  return source.slice(start, end);
}

test("Mission 055 Android client uses only the fixed status:read label/scope and never sends the raw gateway token during registration", () => {
  assert.equal(credential.includes('const val LABEL = "chatgpt-heartbeat-readonly"'), true);
  assert.equal(credential.includes('const val SCOPE = "status:read"'), true);
  assert.equal(bridge.includes('put("clientId", credential.clientId)'), true);
  assert.equal(bridge.includes('put("tokenHash", credential.tokenHash)'), true);
  assert.equal(bridge.includes('put("label", GatewayHeartbeatCredential.LABEL)'), true);
  assert.equal(bridge.includes('JSONArray().put(GatewayHeartbeatCredential.SCOPE)'), true);
  assert.equal(bridge.includes("GatewayHeartbeatCredential.generate(deviceId)"), true);
  assert.equal(bridge.includes("GatewayHeartbeatCredential.belongsToDevice(parsed, deviceId)"), true);
  assert.equal(credential.includes("CLIENT_ID_DOMAIN = \"habitat-heartbeat-client-v1\""), true);
  assert.equal(credential.includes("fun clientIdForDevice(deviceId: String, tokenHash: String): String"), true);
  assert.equal(credential.includes("fun belongsToDevice(credential: Credential, deviceId: String): Boolean"), true);
  const registrationBodyBlock = slice(bridge, "val body = JSONObject()\n            .put(\"clientId\"", "var connection: HttpURLConnection? = null");
  assert.equal(registrationBodyBlock.includes('put("clientId"'), true);
  assert.equal(registrationBodyBlock.includes('put("tokenHash"'), true);
  assert.equal(registrationBodyBlock.includes('put("label"'), true);
  assert.equal(registrationBodyBlock.includes('put("scopes"'), true);
  assert.equal(registrationBodyBlock.includes("credential.token)"), false);
  assert.equal(registrationBodyBlock.includes('put("secret"'), false);
  assert.equal(bridge.includes("events:write"), false);
  assert.equal(bridge.includes("/ax/v1/heartbeat/ack"), false);
  assert.equal(bridge.includes("eventIds"), false);
  assert.equal(bridge.includes("acknowledge"), false);
});

test("gateway credential uses a separate encrypted SharedPreferences file and separate Keystore alias", () => {
  assert.equal(bridge.includes('private const val PREFS = "habitat_ax_device_bridge"'), true);
  assert.equal(bridge.includes('private const val KEY_ALIAS = "habitat_ax_device_bridge_v1"'), true);
  assert.equal(bridge.includes('private const val GATEWAY_PREFS = "habitat_ax_gateway_bridge"'), true);
  assert.equal(bridge.includes('private const val GATEWAY_KEY_ALIAS = "habitat_ax_gateway_bridge_v1"'), true);
  const prefsName = /private const val GATEWAY_PREFS = "([^"]+)"/.exec(bridge)?.[1];
  const devicePrefsName = /private const val PREFS = "([^"]+)"/.exec(bridge)?.[1];
  assert.notEqual(prefsName, devicePrefsName);
  assert.equal(bridge.includes("gatewayPrefs = appContext.getSharedPreferences(GATEWAY_PREFS, Context.MODE_PRIVATE)"), true);
  assert.equal(credential.includes('Cipher.getInstance("AES/GCM/NoPadding")'), true);
  assert.equal(credential.includes("GCMParameterSpec(GCM_TAG_BITS, iv)"), true);
  assert.equal(bridge.includes("storeGatewayToken"), true);
  assert.equal(bridge.includes(".putString(GATEWAY_TOKEN_KEY, encrypted)"), true);
  assert.equal(bridge.includes("getOrCreateGatewayKey"), true);
  assert.equal(bridge.includes('KeyStore.getInstance("AndroidKeyStore")'), true);
});

test("gateway heartbeat request uses only the gateway bearer token, fixed GET route and bounded timeouts", () => {
  const requestBlock = slice(bridge, "private fun gatewayHeartbeatRequest", "private fun readBoundedBody");
  assert.equal(requestBlock.includes('BASE_URL.trimEnd(\'/\') + "/ax/v1/heartbeat"'), true);
  assert.equal(requestBlock.includes('requestMethod = "GET"'), true);
  assert.equal(requestBlock.includes('setRequestProperty("Authorization", "Bearer " + token)'), true);
  assert.equal(requestBlock.includes("x-habitat-device"), false);
  assert.equal(requestBlock.includes("deviceToken"), false);
  assert.equal(requestBlock.includes("readToken()"), false);
  assert.equal(requestBlock.includes("/ax/v1/heartbeat/ack"), false);
  assert.equal(requestBlock.includes("eventIds"), false);
  assert.equal(requestBlock.includes("readTimeout"), true);
  assert.equal(requestBlock.includes("connectTimeout"), true);
  assert.equal(credential.includes("CONNECT_TIMEOUT_MS = 10_000"), true);
  assert.equal(credential.includes("READ_TIMEOUT_MS = 15_000"), true);
  assert.equal(requestBlock.includes("JSONObject(raw)"), true);
  assert.equal(/optJSON(?:Array|Object|String)?\(["'](?:queued|missions|events)["']/.test(requestBlock), false);
  assert.equal(requestBlock.includes('"events:write"'), false);
  assert.equal(requestBlock.includes("Log."), false);
});

test("staging host enforcement and fail-closed Keystore/401/403 behavior are explicit", () => {
  assert.equal(credential.includes('const val STAGING_HOST = "habitat-staging-e3ie.onrender.com"'), true);
  assert.equal(credential.includes('uri.scheme.equals("https", ignoreCase = true)'), true);
  assert.equal(credential.includes("uri.rawUserInfo == null"), true);
  assert.equal(credential.includes("uri.rawQuery == null"), true);
  assert.equal(bridge.includes("!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)"), true);
  assert.equal(bridge.includes('setGatewayState("keystore_failed")'), true);
  assert.equal(bridge.includes('setGatewayState("invalid")'), true);
  assert.equal(credential.includes("isAuthStopStatus(code: Int): Boolean = code == 401 || code == 403"), true);
  assert.equal(credential.includes("MAX_CONSECUTIVE_FAILURES = 5"), true);
  assert.equal(bridge.includes("shouldStopAfterFailures"), true);
  assert.equal(bridge.includes("retryDelayMs"), true);
  assert.equal(credential.includes("return null"), true);
});

test("disconnect heartbeat clears only the gateway credential and leaves phone pairing and device service intact", () => {
  const disconnect = slice(bridge, "private fun disconnectHeartbeatInternal", "private fun replaceHeartbeatCredentialInternal");
  assert.equal(disconnect.includes("gatewayPrefs.edit()"), true);
  assert.equal(disconnect.includes("remove(GATEWAY_TOKEN_KEY)"), true);
  assert.equal(disconnect.includes("deleteGatewayKey()"), true);
  assert.equal(disconnect.includes("prefs.edit()"), false);
  assert.equal(disconnect.includes("encrypted_token"), false);
  assert.equal(disconnect.includes("KEY_ALIAS"), false);
  assert.equal(disconnect.includes("clearCredentials"), false);
  assert.equal(disconnect.includes("HabitatBridgeService"), false);
  assert.equal(disconnect.includes("DeviceBridgeScheduler"), false);
  assert.equal(disconnect.includes("stopGatewayHeartbeat()"), true);
});

test("owner controls exist for connect, status without secrets, local disconnect, replace and server revoke", () => {
  assert.equal(main.includes('text = "Connect heartbeat"'), true);
  assert.equal(main.includes('text = "Disconnect heartbeat (local)"'), true);
  assert.equal(main.includes('text = "Replace / revoke heartbeat"'), true);
  assert.equal(main.includes("gatewayHeartbeatStatusText()"), true);
  assert.equal(main.includes("connectHeartbeat"), true);
  assert.equal(main.includes("disconnectHeartbeat"), true);
  assert.equal(main.includes("replaceHeartbeatCredential"), true);
  assert.equal(main.includes("revokeHeartbeatCredential"), true);
  const statusBlock = slice(bridge, "fun gatewayHeartbeatStatusText", "fun connectHeartbeat");
  assert.equal(statusBlock.includes("credential.token"), false);
  assert.equal(statusBlock.includes("tokenHash"), false);
  assert.equal(bridge.includes('"/device/gateway-client/revoke?deviceId="'), true);
  assert.equal(bridge.includes("Server heartbeat client revoked"), true);
  assert.equal(main.includes("Server-side revocation is separate"), true);
});

test("backup is disabled and both encrypted SharedPreferences files are explicitly excluded", () => {
  assert.equal(manifest.includes('android:allowBackup="false"'), true);
  assert.equal(manifest.includes('android:fullBackupContent="@xml/backup_rules"'), true);
  assert.equal(manifest.includes('android:dataExtractionRules="@xml/data_extraction_rules"'), true);
  for (const rules of [backupRules, extractionRules]) {
    assert.equal(rules.includes('path="habitat_ax_gateway_bridge.xml"'), true);
    assert.equal(rules.includes('path="habitat_ax_device_bridge.xml"'), true);
  }
  assert.equal(extractionRules.includes("<cloud-backup"), true);
  assert.equal(extractionRules.includes("<device-transfer>"), true);
});

test("restart and background paths resume only an active stored heartbeat credential", () => {
  const startBlock = slice(bridge, "fun start()", "fun stop()");
  assert.equal(startBlock.includes("startGatewayHeartbeatExecutorIfActive()"), true);
  const executorBlock = slice(bridge, "private fun startGatewayHeartbeatExecutorIfActive", "private fun stopGatewayHeartbeat");
  assert.equal(executorBlock.includes('if (state != "active") return'), true);
  assert.equal(executorBlock.includes("readGatewayToken()"), true);
  assert.equal(bridge.includes("fun gatewayHeartbeatOnceNow()"), true);
  assert.equal(jobService.includes("bridge.gatewayHeartbeatOnceNow()"), true);
  assert.equal(bridge.includes("GATEWAY_LAST_HEARTBEAT_KEY"), true);
});

test("the Android credential helper is tested with JVM AES-GCM and staging-policy tests in CI", async () => {
  const testSource = await readFile(new URL("../app/src/test/java/com/habitat/GatewayHeartbeatCredentialTest.kt", import.meta.url), "utf8");
  const gradle = await readFile(new URL("../app/build.gradle.kts", import.meta.url), "utf8");
  const workflow = await readFile(new URL("../.github/workflows/android-apk.yml", import.meta.url), "utf8");
  assert.equal(testSource.includes("aesGcmRoundTripTamperAndWrongKeyFailClosed"), true);
  assert.equal(testSource.includes("stagingHostEnforcementRejectsProductionHttpAndLookalikes"), true);
  assert.equal(testSource.includes("retryPolicyStopsOn401And403AndAfterBoundedFailures"), true);
  assert.equal(gradle.includes('testImplementation("junit:junit:4.13.2")'), true);
  assert.equal(workflow.includes("gradle :app:testDebugUnitTest --no-daemon --console=plain"), true);
});
