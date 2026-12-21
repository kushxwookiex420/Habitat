import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  createTestContext,
  heartbeatBody,
  newDeviceId
} from './helpers.mjs';


test('pairing issue and exchange follow the exact wire contract with hash-only storage', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const issuedAt = ctx.clock.ms;
    const issued = await ctx.issuePairing(deviceId);
    assert.equal(issued.status, 201);
    assert.deepEqual(Object.keys(issued.json).sort(), ['ok', 'pairing']);
    assert.equal(issued.json.ok, true);
    const pairing = issued.json.pairing;
    assert.deepEqual(Object.keys(pairing).sort(), ['code', 'deviceId', 'expiresAt', 'singleUse']);
    assert.equal(pairing.deviceId, deviceId);
    assert.equal(pairing.singleUse, true);
    assert.equal(pairing.code.length, 43);
    assert.equal(Date.parse(pairing.expiresAt) - issuedAt, 10 * 60 * 1000);

    const rows = ctx.d1.raw.prepare('SELECT * FROM diagnostic_pairings').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code_hash.length, 64);
    assert.notEqual(rows[0].code_hash, pairing.code);
    assert.equal(rows[0].device_id, deviceId);
    assert.equal(rows[0].consumed_at, null);
    assert.equal(rows[0].reset_revoked, 0);

    const exchanged = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code: pairing.code, diagnostic: true }
    });
    assert.equal(exchanged.status, 200);
    assert.deepEqual(Object.keys(exchanged.json).sort(), ['device', 'deviceId', 'diagnostic', 'ok']);
    assert.equal(exchanged.json.ok, true);
    assert.equal(exchanged.json.diagnostic, true);
    assert.equal(exchanged.json.deviceId, deviceId);
    assert.deepEqual(Object.keys(exchanged.json.device).sort(), ['deviceId', 'token']);
    assert.equal(exchanged.json.device.deviceId, deviceId);
    const token = exchanged.json.device.token;
    assert.equal(token.startsWith('axdiag_'), true);
    assert.equal(token.length, 50);

    const deviceRows = ctx.d1.raw.prepare('SELECT * FROM diagnostic_devices').all();
    assert.equal(deviceRows.length, 1);
    assert.equal(deviceRows[0].token_hash.length, 64);
    assert.notEqual(deviceRows[0].token_hash, token);
    assert.equal(deviceRows[0].revoked_at, null);
    assert.equal(Date.parse(deviceRows[0].expires_at) - ctx.clock.ms, 30 * 24 * 60 * 60 * 1000);

    const allDbText = JSON.stringify({
      devices: deviceRows,
      pairings: ctx.d1.raw.prepare('SELECT * FROM diagnostic_pairings').all(),
      audit: ctx.auditRows()
    });
    assert.equal(allDbText.includes(token), false);
    assert.equal(allDbText.includes(pairing.code), false);
    assert.equal(allDbText.includes(ctx.env.DIAGNOSTIC_OPERATOR_TOKEN), false);

    const hb = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(hb.status, 200);
    assert.equal(hb.json.ok, true);
    assert.equal(hb.json.diagnostic, true);
    assert.equal(hb.json.deviceId, deviceId);

    const categories = ctx.auditRows().map((row) => row.category);
    assert.ok(categories.includes('pairing_issue'));
    assert.ok(categories.includes('pair_exchange'));
    assert.ok(categories.includes('heartbeat'));
    for (const row of ctx.auditRows()) {
      const detail = row.detail_json;
      assert.equal(detail.includes(token), false);
      assert.equal(detail.includes(pairing.code), false);
    }
  } finally {
    await ctx.close();
  }
});

test('pairing issue rejects invalid input and unauthorized credentials without writes', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const invalidBodies = [
      [{ deviceId }, 'invalid_request'],
      [{ deviceId, ownerAcknowledgement: 'yes' }, 'invalid_owner_acknowledgement'],
      [{ deviceId, ownerAcknowledgement: '' }, 'invalid_owner_acknowledgement'],
      [{ deviceId, ownerAcknowledgement: 'diagnostic-only', extra: 1 }, 'invalid_request'],
      [{ deviceId, ownerAcknowledgement: 'diagnostic-only', resetRevokedDevice: 'true' }, 'invalid_reset_flag'],
      [{ deviceId, ownerAcknowledgement: 'diagnostic-only', resetRevokedDevice: true }, 'reset_flag_invalid']
    ];
    for (const [body, code] of invalidBodies) {
      const response = await ctx.request('/diagnostic/v1/pairings', {
        method: 'POST',
        token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body
      });
      assert.equal(response.status, 400);
      assert.equal(response.json.ok, false);
      assert.equal(response.json.code, code);
      assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
    }

    const badIds = [
      '*',
      '',
      'android-11111111-2222-4333-8444-555555555555',
      'android-diag-not-a-uuid',
      'android-diag-11111111-2222-4333-8444-555555555555-extra',
      'ANDROID-DIAG-zzzzzzzz-2222-4333-8444-555555555555'
    ];
    for (const bad of badIds) {
      const response = await ctx.issuePairing(bad);
      assert.equal(response.status, 400);
      assert.equal(response.json.code, 'invalid_device_id');
    }
    assert.equal(ctx.count('diagnostic_pairings'), 0);

    const authCases = [
      { token: null, status: [401] },
      { token: 'wrong-operator-token-' + 'a'.repeat(40), status: [401] },
      { token: 'axdiag_' + randomBytes(32).toString('base64url'), status: [403] },
      { token: 'axg_' + randomBytes(20).toString('base64url'), status: [403] },
      { token: 'production-bridge-token-value-1234567890', status: [401] }
    ];
    for (const authCase of authCases) {
      const response = await ctx.issuePairing(deviceId, {}, authCase.token);
      assert.equal(authCase.status.includes(response.status), true);
      assert.equal(response.json.ok, false);
      assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
    }
    assert.equal(ctx.count('diagnostic_pairings'), 0);

    const queriesBefore = ctx.d1.queryCount.n;
    for (const headers of [{}, { 'X-Habitat-Diagnostic-Client': 'wrong' }, { 'X-Habitat-Diagnostic-Client': 'AXBRIDGE-DIAG' }, { 'X-Habitat-Diagnostic-Client': 'axbridge-diag-2' }]) {
      const response = await ctx.request('/diagnostic/v1/pairings', {
        method: 'POST',
        marker: false,
        headers,
        token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body: { deviceId, ownerAcknowledgement: 'diagnostic-only' }
      });
      assert.equal(response.status, 403);
      assert.equal(response.json.code, 'diagnostic_client_header_required');
    }
    assert.equal(ctx.d1.queryCount.n, queriesBefore, 'missing/wrong marker must fail before storage');

    const uppercase = await ctx.issuePairing(deviceId.toUpperCase());
    assert.equal(uppercase.status, 201);
    assert.equal(uppercase.json.pairing.deviceId, deviceId);
  } finally {
    await ctx.close();
  }
});

test('device exchange rejects unknown, expired, wrong-device, and malformed codes', async () => {
  const ctx = await createTestContext();
  try {
    const deviceA = newDeviceId();
    const deviceB = newDeviceId();

    const unknown = await ctx.request('/device/pair', {
      method: 'POST',
      body: {
        deviceId: deviceA,
        code: randomBytes(32).toString('base64url'),
        diagnostic: true
      }
    });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.json.code, 'pairing_invalid');

    const issuedA = await ctx.issuePairing(deviceA);
    const codeA = issuedA.json.pairing.code;

    const wrongDevice = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceB, code: codeA, diagnostic: true }
    });
    assert.equal(wrongDevice.status, 401);

    const missingMarker = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceA, code: codeA }
    });
    assert.equal(missingMarker.status, 400);
    assert.equal(missingMarker.json.code, 'diagnostic_marker_required');

    const falseMarker = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceA, code: codeA, diagnostic: 'true' }
    });
    assert.equal(falseMarker.status, 400);

    const badCode = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceA, code: 'short', diagnostic: true }
    });
    assert.equal(badCode.status, 400);

    // A marker failure must not consume the code: the valid exchange still works.
    const valid = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceA, code: codeA, diagnostic: true }
    });
    assert.equal(valid.status, 200);

    const replay = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceA, code: codeA, diagnostic: true }
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.json.code, 'pairing_consumed');

    const issuedExpired = await ctx.issuePairing(deviceB);
    ctx.clock.ms += 10 * 60 * 1000;
    const expired = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId: deviceB, code: issuedExpired.json.pairing.code, diagnostic: true }
    });
    assert.equal(expired.status, 401);
    assert.equal(expired.json.code, 'pairing_invalid');

    const missingHeader = await ctx.request('/device/pair', {
      method: 'POST',
      marker: false,
      body: { deviceId: deviceA, code: codeA, diagnostic: true }
    });
    assert.equal(missingHeader.status, 403);
  } finally {
    await ctx.close();
  }
});

test('re-pairing replaces the active credential and invalidates the previous token', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const first = await ctx.pairDevice(deviceId);
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: first.token, body: heartbeatBody(deviceId) })).status,
      200
    );

    const second = await ctx.pairDevice(deviceId);
    assert.notEqual(second.token, first.token);
    assert.equal(ctx.count('diagnostic_devices'), 1);
    const oldToken = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token: first.token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(oldToken.status, 401);
    assert.equal(oldToken.json.code, 'diagnostic_unauthorized');
    const newToken = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token: second.token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(newToken.status, 200);
  } finally {
    await ctx.close();
  }
});

test('expired device credential fails closed and requires fresh pairing', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    ctx.clock.ms += 30 * 24 * 60 * 60 * 1000;
    const expired = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(expired.status, 401);
    const fresh = await ctx.pairDevice(deviceId);
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: fresh.token, body: heartbeatBody(deviceId) })).status,
      200
    );
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token, body: heartbeatBody(deviceId) })).status,
      401
    );
  } finally {
    await ctx.close();
  }
});

test('lost pair response consumes the code and requires a fresh code', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const issued = await ctx.issuePairing(deviceId);
    const code = issued.json.pairing.code;
    const lost = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code, diagnostic: true }
    });
    assert.equal(lost.status, 200);
    // Discard the token as if the response was lost.
    const replay = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code, diagnostic: true }
    });
    assert.equal(replay.status, 409);
    const fresh = await ctx.pairDevice(deviceId);
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: fresh.token, body: heartbeatBody(deviceId) })).status,
      200
    );
  } finally {
    await ctx.close();
  }
});

test('revoked device requires resetRevokedDevice and reset reactivates with a new token', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const original = await ctx.pairDevice(deviceId);
    const revoked = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId, ownerAcknowledgement: 'diagnostic-only' }
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.revoked, true);

    const withoutReset = await ctx.issuePairing(deviceId);
    assert.equal(withoutReset.status, 409);
    assert.equal(withoutReset.json.code, 'device_revoked');
    const outstanding = ctx.d1.raw
      .prepare('SELECT COUNT(*) AS n FROM diagnostic_pairings WHERE device_id = ? AND consumed_at IS NULL')
      .get(deviceId).n;
    assert.equal(Number(outstanding), 0);

    const withReset = await ctx.issuePairing(deviceId, { resetRevokedDevice: true });
    assert.equal(withReset.status, 201);
    const resetCode = withReset.json.pairing.code;
    const exchanged = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code: resetCode, diagnostic: true }
    });
    assert.equal(exchanged.status, 200);
    const newToken = exchanged.json.device.token;
    assert.notEqual(newToken, original.token);
    const row = ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId);
    assert.equal(row.revoked_at, null);
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: newToken, body: heartbeatBody(deviceId) })).status,
      200
    );
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: original.token, body: heartbeatBody(deviceId) })).status,
      401
    );
    const resetActive = await ctx.issuePairing(deviceId, { resetRevokedDevice: true });
    assert.equal(resetActive.status, 400);
    assert.equal(resetActive.json.code, 'reset_flag_invalid');
  } finally {
    await ctx.close();
  }
});

