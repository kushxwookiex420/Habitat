import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createTestContext, newDeviceId } from './helpers.mjs';

const ANDROID_DIR = new URL('../../diagnostic/src/main/java/com/habitat/', import.meta.url);
const ANDROID_SOURCE_FILES = [
  'DiagnosticBackendPolicy.kt',
  'DiagnosticBridge.kt',
  'DiagnosticCredentialStore.kt'
];
const HAS_ANDROID_SOURCES = ANDROID_SOURCE_FILES.every((name) => existsSync(new URL(name, ANDROID_DIR)));

function androidSource(name) {
  return readFileSync(new URL(name, ANDROID_DIR), 'utf8');
}

test('backend constants match the AX-M284 Android diagnostic client source', (t) => {
  if (!HAS_ANDROID_SOURCES) {
    t.skip('AX-M284 Android sources are not part of the backend-only tree');
    return;
  }
  const policy = androidSource('DiagnosticBackendPolicy.kt');
  const bridge = androidSource('DiagnosticBridge.kt');
  const store = androidSource('DiagnosticCredentialStore.kt');

  assert.ok(policy.includes('APPLICATION_ID = "com.habitat.axbridge.diag"'));
  assert.ok(policy.includes('ENVIRONMENT = "diagnostic-isolated"'));
  assert.ok(policy.includes('CLIENT_HEADER = "X-Habitat-Diagnostic-Client"'));
  assert.ok(policy.includes('CLIENT_HEADER_VALUE = "axbridge-diag"'));
  assert.ok(policy.includes('PRODUCTION_HOST = "habitat-1-szzd.onrender.com"'));
  assert.ok(policy.includes('ALLOWED_COMMAND_TYPES: Set<String> = setOf("diagnostic.ping")'));
  assert.ok(policy.includes('setOf("diagnostic.ping")'));

  assert.ok(store.includes('PREFS = "habitat_ax_device_bridge_diag"'));
  assert.ok(store.includes('KEY_ALIAS = "habitat_ax_device_bridge_diag_v1"'));
  assert.ok(store.includes('DEVICE_ID_PREFIX = "android-diag-"'));
  assert.ok(store.includes('if (clean.length < 40 || clean.length > 512) return false'));
  assert.ok(store.includes('UUID.randomUUID().toString()'));

  assert.ok(bridge.includes('"/device/pair"'));
  assert.ok(bridge.includes('"/device/heartbeat"'));
  assert.ok(bridge.includes('"/device/commands/next?deviceId="'));
  assert.ok(bridge.includes('"/device/commands/$id/result"'));
  assert.ok(bridge.includes('.put("deviceId", deviceId)'));
  assert.ok(bridge.includes('.put("code", clean)'));
  assert.ok(bridge.includes('.put("diagnostic", true)'));
  assert.ok(bridge.includes('response.optBoolean("ok")'));
  assert.ok(bridge.includes('token.length < 40 || token.length > 512'));
  assert.ok(bridge.includes('heartbeat.optBoolean("ok")'));
  assert.ok(bridge.includes('next.optBoolean("ok") != true'));
  assert.ok(bridge.includes('resultResponse.optBoolean("ok") != true'));
  assert.ok(bridge.includes('id.matches(Regex("[A-Za-z0-9._:-]+"))'));
  assert.ok(bridge.includes('DiagnosticCommandPolicy.isAllowed(type)'));
  assert.ok(bridge.includes('put("appVersion", appVersion())'));
  assert.ok(bridge.includes('put("packageName", appContext.packageName)'));
  assert.ok(bridge.includes('put("summary", "Diagnostic ping acknowledged by isolated test app")'));
  assert.ok(bridge.includes('detail.contains("401") || detail.contains("403")'));

  // Required Android hardening is not present in the AX-M284 app yet.
  assert.equal(bridge.includes('optBoolean("diagnostic")'), false);
  assert.equal(bridge.includes('optString("deviceId")'), false);
});

test('AX-M284-like Android client completes pair, heartbeat, and diagnostic.ping round trip', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const operator = ctx.env.DIAGNOSTIC_OPERATOR_TOKEN;
    const marker = { 'X-Habitat-Diagnostic-Client': 'axbridge-diag' };
    const request = async (method, path, token, body) => {
      const headers = { ...marker, Accept: 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(ctx.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await response.text();
      if (response.status < 200 || response.status > 299) {
        throw new Error('HTTP ' + response.status + ': ' + JSON.parse(text).error);
      }
      return JSON.parse(text);
    };

    const issued = await ctx.request('/diagnostic/v1/pairings', {
      method: 'POST',
      token: operator,
      body: { deviceId, ownerAcknowledgement: 'diagnostic-only' }
    });
    const code = issued.json.pairing.code;
    assert.equal(code.length >= 20 && code.length <= 128, true);

    const paired = await request('POST', '/device/pair', null, { deviceId, code, diagnostic: true });
    assert.equal(paired.ok, true);
    const token = paired.device?.token || '';
    assert.equal(token.startsWith('axdiag_'), true);
    assert.equal(token.length >= 40 && token.length <= 512, true);

    const heartbeat = await request('POST', '/device/heartbeat', token, {
      deviceId,
      diagnostic: true,
      details: {
        manufacturer: 'samsung',
        model: 'SM-S938B',
        androidSdk: 35,
        androidRelease: '15',
        appVersion: '0.9.0-diag.1',
        packageName: 'com.habitat.axbridge.diag',
        diagnostic: true
      }
    });
    assert.equal(heartbeat.ok, true);
    assert.equal(heartbeat.diagnostic, true);
    assert.equal(heartbeat.deviceId, deviceId);
    assert.equal(typeof heartbeat.checkedAt, 'string');

    const queued = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: operator,
      body: { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: 'diagnostic-only' }
    });
    assert.equal(queued.status, 202);

    const poll = await request('GET', '/device/commands/next?deviceId=' + encodeURIComponent(deviceId), token);
    assert.equal(poll.ok, true);
    assert.equal(poll.diagnostic, true);
    const command = poll.command;
    assert.ok(command);
    assert.match(command.id, /^[A-Za-z0-9._:-]{1,128}$/);
    assert.equal(command.type === 'diagnostic.ping', true);

    const result = {
      ok: true,
      summary: 'Diagnostic ping acknowledged by isolated test app',
      details: {
        diagnostic: true,
        package: 'com.habitat.axbridge.diag',
        appVersion: '0.9.0-diag.1'
      }
    };
    const resultResponse = await request('POST', '/device/commands/' + command.id + '/result', token, {
      deviceId,
      diagnostic: true,
      result
    });
    assert.equal(resultResponse.ok, true);
    assert.equal(resultResponse.diagnostic, true);
    assert.equal(resultResponse.status, 'completed');

    const emptyPoll = await request('GET', '/device/commands/next?deviceId=' + encodeURIComponent(deviceId), token);
    assert.equal(emptyPoll.ok, true);
    assert.equal(emptyPoll.diagnostic, true);
    assert.equal(emptyPoll.command, null);

    // Android rejection shape for an unexpected type is accepted as recorded_rejection.
    const queued2 = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: operator,
      body: { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: 'diagnostic-only' }
    });
    const polled2 = await request('GET', '/device/commands/next?deviceId=' + encodeURIComponent(deviceId), token);
    assert.equal(polled2.command.id, queued2.json.command.id);
    const rejection = await request('POST', '/device/commands/' + polled2.command.id + '/result', token, {
      deviceId,
      diagnostic: true,
      result: {
        ok: false,
        summary: 'Rejected by diagnostic agent: production-only or unknown command type is not allowed (device.status).',
        details: { type: 'device.status', diagnostic: true }
      }
    });
    assert.equal(rejection.ok, true);
    assert.equal(rejection.status, 'recorded_rejection');
  } finally {
    await ctx.close();
  }
});
