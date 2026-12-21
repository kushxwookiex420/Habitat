import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  createTestContext,
  heartbeatBody,
  newDeviceId,
  pingResult,
  REQUIRED_TABLES_FOR_TEST
} from './helpers.mjs';

const OPERATOR_ACK = 'diagnostic-only';

function queueBody(deviceId, type = 'diagnostic.ping', extra = {}) {
  return { deviceId, type, ownerAcknowledgement: OPERATOR_ACK, ...extra };
}

test('heartbeat returns the exact diagnostic response and updates only diagnostic device state', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const before = ctx.clock.ms;
    const response = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.json).sort(), ['checkedAt', 'deviceId', 'diagnostic', 'ok']);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.diagnostic, true);
    assert.equal(response.json.deviceId, deviceId);
    assert.equal(response.json.checkedAt, new Date(before).toISOString());
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type') || '', /^application\/json/);

    const row = ctx.d1.raw.prepare('SELECT * FROM diagnostic_devices WHERE device_id = ?').get(deviceId);
    assert.equal(row.last_seen_at, new Date(before).toISOString());
    const details = JSON.parse(row.device_json);
    assert.equal(details.packageName, 'com.habitat.axbridge.diag');
    assert.equal(details.diagnostic, true);
    assert.equal(details.androidSdk, 35);
    assert.equal(row.token_hash.includes(token), false);

    const emptyStrings = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token,
      body: heartbeatBody(deviceId, { details: { manufacturer: '', model: '', appVersion: '' } })
    });
    assert.equal(emptyStrings.status, 200);
  } finally {
    await ctx.close();
  }
});

test('heartbeat rejects malformed input and bad credentials with zero state update', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const otherDevice = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const valid = heartbeatBody(deviceId);
    const badRequests = [];

    for (const [label, body] of [
      ['missing top diagnostic', { ...valid, diagnostic: undefined }],
      ['false top diagnostic', { ...valid, diagnostic: false }],
      ['string top diagnostic', { ...valid, diagnostic: 'true' }],
      ['missing details', { deviceId, diagnostic: true }],
      ['details diagnostic false', { ...valid, details: { ...valid.details, diagnostic: false } }],
      ['wrong package', { ...valid, details: { ...valid.details, packageName: 'com.habitat.axbridge' } }],
      ['unknown detail key', { ...valid, details: { ...valid.details, shell: 'id' } }],
      ['missing detail', { deviceId, diagnostic: true, details: { ...valid.details, model: undefined } }],
      ['oversized model', { ...valid, details: { ...valid.details, model: 'm'.repeat(101) } }],
      ['sdk low', { ...valid, details: { ...valid.details, androidSdk: 0 } }],
      ['sdk high', { ...valid, details: { ...valid.details, androidSdk: 101 } }],
      ['sdk string', { ...valid, details: { ...valid.details, androidSdk: '35' } }],
      ['empty release', { ...valid, details: { ...valid.details, androidRelease: '' } }],
      ['oversized appVersion', { ...valid, details: { ...valid.details, appVersion: 'v'.repeat(101) } }],
      ['wrong device id with other valid token', heartbeatBody(otherDevice)],
      ['non-diagnostic device id', { ...valid, deviceId: 'android-11111111-2222-4333-8444-555555555555' }],
      ['unknown top key', { ...valid, command: 'device.tap' }]
    ]) {
      badRequests.push({ label, body });
    }

    for (const entry of badRequests) {
      const response = await ctx.request('/device/heartbeat', {
        method: 'POST',
        token,
        body: entry.body
      });
      assert.equal([400, 401].includes(response.status), true, entry.label + ' -> ' + response.status);
      assert.equal(response.json.ok, false);
      assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
      const row = ctx.d1.raw.prepare('SELECT last_seen_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId);
      assert.equal(row.last_seen_at, null, entry.label + ' must not update state');
    }

    const credentialCases = [
      ['no token', null, [401]],
      ['malformed token', 'not-a-token', [403]],
      ['operator token', ctx.env.DIAGNOSTIC_OPERATOR_TOKEN, [403]],
      ['gateway token', 'axg_' + randomBytes(20).toString('base64url'), [403]],
      ['fake diagnostic token', 'axdiag_' + randomBytes(32).toString('base64url'), [401]],
      ['production-style bridge token', 'production-bridge-token-value-1234567890', [403]]
    ];
    for (const [label, badToken, allowed] of credentialCases) {
      const response = await ctx.request('/device/heartbeat', {
        method: 'POST',
        token: badToken,
        body: valid
      });
      assert.equal(allowed.includes(response.status), true, label + ' -> ' + response.status);
      const row = ctx.d1.raw.prepare('SELECT last_seen_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId);
      assert.equal(row.last_seen_at, null);
    }

    const missingHeader = await ctx.request('/device/heartbeat', {
      method: 'POST',
      marker: false,
      token,
      body: valid
    });
    assert.equal(missingHeader.status, 403);
    assert.equal(missingHeader.json.code, 'diagnostic_client_header_required');
    const row = ctx.d1.raw.prepare('SELECT last_seen_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId);
    assert.equal(row.last_seen_at, null);
    const deviceCount = ctx.d1.raw.prepare('SELECT COUNT(*) AS n FROM diagnostic_devices').get().n;
    assert.equal(Number(deviceCount), 1);
  } finally {
    await ctx.close();
  }
});

test('operator command queue accepts only diagnostic.ping with an empty payload', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    await ctx.pairDevice(deviceId);
    const forbiddenTypes = [
      'device.status',
      'device.screen',
      'device.screenshot',
      'device.tap',
      'device.swipe',
      'device.type',
      'device.key',
      'task.create',
      'mission.run',
      'shell.exec',
      'exec',
      'diagnostic.ping ',
      ' diagnostic.ping',
      'Diagnostic.ping',
      'DIAGNOSTIC.PING',
      'diagnostic.ping\u0000',
      '',
      'unknown'
    ];
    for (const type of forbiddenTypes) {
      const response = await ctx.request('/diagnostic/v1/commands', {
        method: 'POST',
        token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body: queueBody(deviceId, type)
      });
      assert.equal(response.status, 400, 'type=' + JSON.stringify(type));
      assert.equal(response.json.code, 'diagnostic_command_not_allowed');
    }
    assert.equal(ctx.count('diagnostic_commands'), 0);

    for (const [body, code, status] of [
      [queueBody(deviceId, 'diagnostic.ping', { payload: { cmd: 'id' } }), 'payload_not_allowed', 400],
      [queueBody(deviceId, 'diagnostic.ping', { payload: [] }), 'payload_not_allowed', 400],
      [queueBody(deviceId, 'diagnostic.ping', { payload: 'x' }), 'payload_not_allowed', 400],
      [queueBody(deviceId, 'diagnostic.ping', { ownerAcknowledgement: 'yes' }), 'invalid_owner_acknowledgement', 400],
      [queueBody(deviceId, 'diagnostic.ping', { extra: true }), 'invalid_request', 400],
      [queueBody('*', 'diagnostic.ping'), 'invalid_device_id', 400],
      [queueBody(newDeviceId(), 'diagnostic.ping'), 'device_not_found', 404]
    ]) {
      const response = await ctx.request('/diagnostic/v1/commands', {
        method: 'POST',
        token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body
      });
      assert.equal(response.status, status);
      assert.equal(response.json.code, code);
    }
    assert.equal(ctx.count('diagnostic_commands'), 0);

    const queued = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: queueBody(deviceId, 'diagnostic.ping', { payload: {} })
    });
    assert.equal(queued.status, 202);
    assert.deepEqual(Object.keys(queued.json).sort(), ['command', 'diagnostic', 'ok']);
    assert.equal(queued.json.ok, true);
    assert.equal(queued.json.diagnostic, true);
    assert.deepEqual(Object.keys(queued.json.command).sort(), ['expiresAt', 'id', 'status', 'type']);
    assert.equal(queued.json.command.type, 'diagnostic.ping');
    assert.equal(queued.json.command.status, 'queued');
    assert.match(queued.json.command.id, /^dc_[0-9a-f-]{36}$/);
    assert.equal(Date.parse(queued.json.command.expiresAt) - ctx.clock.ms, 5 * 60 * 1000);

    const second = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: queueBody(deviceId)
    });
    assert.equal(second.status, 409);
    assert.equal(second.json.code, 'command_pending');

    const revokedCtx = await createTestContext();
    try {
      const revokedDevice = newDeviceId();
      await revokedCtx.pairDevice(revokedDevice);
      await revokedCtx.request('/diagnostic/v1/revoke', {
        method: 'POST',
        token: revokedCtx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body: { deviceId: revokedDevice, ownerAcknowledgement: OPERATOR_ACK }
      });
      const revoked = await revokedCtx.request('/diagnostic/v1/commands', {
        method: 'POST',
        token: revokedCtx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body: queueBody(revokedDevice)
      });
      assert.equal(revoked.status, 409);
      assert.equal(revoked.json.code, 'device_revoked');
    } finally {
      await revokedCtx.close();
    }
  } finally {
    await ctx.close();
  }
});

test('device poll delivers one diagnostic.ping and fails closed on stored exceptions', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const otherDevice = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const other = await ctx.pairDevice(otherDevice);
    const poll = (tokenValue, id, extraQuery = '') =>
      ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(id) + extraQuery, {
        method: 'GET',
        token: tokenValue
      });

    const empty = await poll(token, deviceId);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { ok: true, diagnostic: true, command: null });

    const queued = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: queueBody(deviceId)
    });
    assert.equal(queued.status, 202);
    const commandId = queued.json.command.id;

    const [pollA, pollB] = await Promise.all([poll(token, deviceId), poll(token, deviceId)]);
    const delivered = [pollA, pollB].filter((r) => r.status === 200 && r.json.command);
    const emptyAfter = [pollA, pollB].filter((r) => r.status === 200 && r.json.command === null);
    assert.equal(delivered.length, 1);
    assert.equal(emptyAfter.length, 1);
    const command = delivered[0].json.command;
    assert.deepEqual(Object.keys(command).sort(), ['expiresAt', 'id', 'payload', 'type']);
    assert.equal(command.id, commandId);
    assert.equal(command.type, 'diagnostic.ping');
    assert.deepEqual(command.payload, {});
    assert.equal(command.expiresAt, queued.json.command.expiresAt);

    assert.equal((await poll(token, deviceId)).json.command, null);
    assert.equal((await poll(other.token, otherDevice)).json.command, null);

    const wrongDevice = await poll(token, otherDevice);
    assert.equal(wrongDevice.status, 401);
    const otherTokenSameId = await poll(other.token, deviceId);
    assert.equal(otherTokenSameId.status, 401);
    assert.equal((await poll(token, deviceId, '&token=abc')).status, 400);
    assert.equal((await ctx.request('/device/commands/next', { method: 'GET', token })).status, 400);
    assert.equal((await poll(token, '*')).status, 400);
    assert.equal(
      (await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceId) + '&deviceId=' + encodeURIComponent(deviceId), { method: 'GET', token })).status,
      400
    );
    assert.equal((await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceId), { method: 'GET', marker: false, token })).status, 403);

    // Expired queued command is not delivered.
    const secondId = newDeviceId();
    const second = await ctx.pairDevice(secondId);
    const queued2 = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: queueBody(secondId)
    });
    ctx.clock.ms += 5 * 60 * 1000;
    const expiredPoll = await poll(second.token, secondId);
    assert.equal(expiredPoll.status, 200);
    assert.equal(expiredPoll.json.command, null);
    const expiredRow = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(queued2.json.command.id);
    assert.equal(expiredRow.status, 'expired');

    // A tampered stored command type must never be delivered.
    const thirdId = newDeviceId();
    const third = await ctx.pairDevice(thirdId);
    const queued3 = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: queueBody(thirdId)
    });
    ctx.d1.raw.prepare('UPDATE diagnostic_commands SET type = ? WHERE id = ?').run('device.status', queued3.json.command.id);
    const tampered = await poll(third.token, thirdId);
    assert.equal(tampered.status, 409);
    assert.equal(tampered.json.code, 'diagnostic_command_not_allowed');
    assert.deepEqual(Object.keys(tampered.json).sort(), ['code', 'error', 'ok']);
    const tamperedRow = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(queued3.json.command.id);
    assert.equal(tamperedRow.status, 'cancelled');

    // A tampered payload must never be delivered.
    const fourthId = newDeviceId();
    const fourth = await ctx.pairDevice(fourthId);
    const queued4 = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: queueBody(fourthId)
    });
    ctx.d1.raw.prepare('UPDATE diagnostic_commands SET payload_json = ? WHERE id = ?').run('{"cmd":"id"}', queued4.json.command.id);
    const tamperedPayload = await poll(fourth.token, fourthId);
    assert.equal(tamperedPayload.status, 409);
    const payloadRow = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(queued4.json.command.id);
    assert.equal(payloadRow.status, 'cancelled');
  } finally {
    await ctx.close();
  }
});

test('command result validation is fail-closed and records only bounded outcomes', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const otherDevice = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const other = await ctx.pairDevice(otherDevice);
    const enqueue = async (id) =>
      ctx.request('/diagnostic/v1/commands', {
        method: 'POST',
        token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
        body: queueBody(id)
      });
    const poll = async (id, tokenValue) =>
      ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(id), { method: 'GET', token: tokenValue });
    const postResult = (id, commandId, body, tokenValue = token) =>
      ctx.request('/device/commands/' + commandId + '/result', {
        method: 'POST',
        token: tokenValue,
        body
      });

    const queued = await enqueue(deviceId);
    const commandId = queued.json.command.id;

    // Result for a queued (not claimed) command is refused.
    const notClaimed = await postResult(deviceId, commandId, { deviceId, diagnostic: true, result: pingResult() });
    assert.equal(notClaimed.status, 409);

    const claimed = await poll(deviceId, token);
    assert.equal(claimed.json.command.id, commandId);

    const valid = { deviceId, diagnostic: true, result: pingResult() };
    const invalidResults = [
      ['array result', { ...valid, result: [] }],
      ['ok string', { ...valid, result: { ...pingResult(), ok: 'true' } }],
      ['ok missing', { ...valid, result: { summary: 'x', details: pingResult().details } }],
      ['empty summary', { ...valid, result: { ...pingResult(), summary: '' } }],
      ['oversized summary', { ...valid, result: { ...pingResult(), summary: 's'.repeat(501) } }],
      ['wrong package', { deviceId, diagnostic: true, result: { ...pingResult(), details: { ...pingResult().details, package: 'com.habitat.axbridge' } } }],
      ['missing diagnostic details', { deviceId, diagnostic: true, result: { ...pingResult(), details: { package: 'com.habitat.axbridge.diag', appVersion: '0.9.0-diag.1' } } }],
      ['empty appVersion', { deviceId, diagnostic: true, result: { ...pingResult(), details: { ...pingResult().details, appVersion: '' } } }],
      ['extra details key', { deviceId, diagnostic: true, result: { ...pingResult(), details: { ...pingResult().details, output: 'x' } } }],
      ['unknown result key', { ...valid, result: { ...pingResult(), command: 'device.tap' } }],
      ['missing result', { deviceId, diagnostic: true }],
      ['missing body diagnostic', { deviceId, result: pingResult() }],
      ['false body diagnostic', { ...valid, diagnostic: false }],
      ['negative without diagnostic', { deviceId, diagnostic: true, result: { ok: false, summary: 'rejected', details: { type: 'device.status' } } }],
      ['negative extra details key', { deviceId, diagnostic: true, result: { ok: false, summary: 'rejected', details: { diagnostic: true, type: 'x', extra: 1 } } }],
      ['negative oversized type', { deviceId, diagnostic: true, result: { ok: false, summary: 'rejected', details: { diagnostic: true, type: 't'.repeat(65) } } }],
      ['unknown top key', { ...valid, extra: true }]
    ];
    for (const [label, body] of invalidResults) {
      const response = await postResult(deviceId, commandId, body);
      assert.equal(response.status, 400, label + ' -> ' + response.status);
      assert.equal(response.json.ok, false);
      const row = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(commandId);
      assert.equal(row.status, 'claimed', label + ' must not mutate command state');
    }

    const badId = await postResult(deviceId, 'not-a-command-id', valid);
    assert.equal(badId.status, 400);
    const unknownId = await postResult(deviceId, 'dc_' + randomUUID(), valid);
    assert.equal(unknownId.status, 409);
    const wrongDeviceBody = await postResult(otherDevice, commandId, { ...valid, deviceId: otherDevice }, token);
    assert.equal(wrongDeviceBody.status, 401);
    const otherDevicePost = await postResult(otherDevice, commandId, { ...valid, deviceId: otherDevice }, other.token);
    assert.equal(otherDevicePost.status, 409);

    const completed = await postResult(deviceId, commandId, valid);
    assert.equal(completed.status, 200);
    assert.deepEqual(Object.keys(completed.json).sort(), ['diagnostic', 'ok', 'status']);
    assert.equal(completed.json.ok, true);
    assert.equal(completed.json.diagnostic, true);
    assert.equal(completed.json.status, 'completed');
    const row = ctx.d1.raw.prepare('SELECT * FROM diagnostic_commands WHERE id = ?').get(commandId);
    assert.equal(row.status, 'completed');
    const storedResult = JSON.parse(row.result_json);
    assert.equal(storedResult.ok, true);
    assert.equal(storedResult.details.package, 'com.habitat.axbridge.diag');

    const duplicate = await postResult(deviceId, commandId, valid);
    assert.equal(duplicate.status, 409);

    // Negative result is recorded without a successful round trip.
    const queued2 = await enqueue(deviceId);
    const commandId2 = queued2.json.command.id;
    assert.equal((await poll(deviceId, token)).json.command.id, commandId2);
    const negative = await postResult(deviceId, commandId2, {
      deviceId,
      diagnostic: true,
      result: {
        ok: false,
        summary: 'Rejected by diagnostic agent: production-only or unknown command type is not allowed (device.status).',
        details: { diagnostic: true, type: 'device.status' }
      }
    });
    assert.equal(negative.status, 200);
    assert.equal(negative.json.status, 'recorded_rejection');
    const row2 = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(commandId2);
    assert.equal(row2.status, 'recorded_rejection');

    // Expired claimed command result is refused.
    const queued3 = await enqueue(deviceId);
    const commandId3 = queued3.json.command.id;
    assert.equal((await poll(deviceId, token)).json.command.id, commandId3);
    ctx.clock.ms += 5 * 60 * 1000;
    const expired = await postResult(deviceId, commandId3, valid);
    assert.equal(expired.status, 409);
    const row3 = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(commandId3);
    assert.equal(row3.status, 'expired');

    const tableNames = ctx.d1.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    for (const name of tableNames) {
      assert.ok(
        REQUIRED_TABLES_FOR_TEST.includes(name) || name === 'sqlite_sequence' || name.startsWith('sqlite_'),
        'unexpected table: ' + name
      );
    }
    const categories = new Set(ctx.auditRows().map((r) => r.category));
    for (const category of ['command_queue', 'command_claim', 'command_result']) {
      assert.ok(categories.has(category));
    }
  } finally {
    await ctx.close();
  }
});
