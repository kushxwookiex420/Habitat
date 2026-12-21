import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  createFailingRepository,
  createTestContext,
  heartbeatBody,
  newDeviceId,
  pingResult
} from './helpers.mjs';

const OPERATOR_ACK = 'diagnostic-only';

test('revocation is immediate, namespace-scoped, and does not affect other devices', async () => {
  const ctx = await createTestContext();
  try {
    const deviceA = newDeviceId();
    const deviceB = newDeviceId();
    const a = await ctx.pairDevice(deviceA);
    const b = await ctx.pairDevice(deviceB);

    const queuedA = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: deviceA, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(queuedA.status, 202);
    const claimedA = await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceA), {
      method: 'GET',
      token: a.token
    });
    assert.equal(claimedA.status, 200);
    assert.equal(claimedA.json.command.id, queuedA.json.command.id);

    const extraPairing = await ctx.issuePairing(deviceA);
    assert.equal(extraPairing.status, 201);

    const badAck = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: deviceA, ownerAcknowledgement: 'wrong' }
    });
    assert.equal(badAck.status, 400);
    const badId = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: '*', ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(badId.status, 400);
    const unknown = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: newDeviceId(), ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code, 'device_not_found');

    for (const [label, token, allowed] of [
      ['device token', a.token, [403]],
      ['gateway token', 'axg_' + randomBytes(20).toString('base64url'), [403]],
      ['missing token', null, [401]],
      ['wrong operator', 'wrong-operator-' + 'w'.repeat(32), [401]]
    ]) {
      const response = await ctx.request('/diagnostic/v1/revoke', {
        method: 'POST',
        token,
        body: { deviceId: deviceA, ownerAcknowledgement: OPERATOR_ACK }
      });
      assert.equal(allowed.includes(response.status), true, label + ' -> ' + response.status);
    }
    assert.equal(
      ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceA).revoked_at,
      null
    );

    const revoked = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: deviceA, ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(revoked.status, 200);
    assert.deepEqual(Object.keys(revoked.json).sort(), ['diagnostic', 'ok', 'revoked']);
    assert.equal(revoked.json.ok, true);
    assert.equal(revoked.json.diagnostic, true);
    assert.equal(revoked.json.revoked, true);

    const row = ctx.d1.raw.prepare('SELECT * FROM diagnostic_devices WHERE device_id = ?').get(deviceA);
    assert.equal(Boolean(row.revoked_at), true);
    const unconsumed = ctx.d1.raw
      .prepare('SELECT COUNT(*) AS n FROM diagnostic_pairings WHERE device_id = ? AND consumed_at IS NULL')
      .get(deviceA).n;
    assert.equal(Number(unconsumed), 0);
    const commandRow = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(queuedA.json.command.id);
    assert.equal(commandRow.status, 'cancelled');

    const hb = await ctx.request('/device/heartbeat', { method: 'POST', token: a.token, body: heartbeatBody(deviceA) });
    assert.equal(hb.status, 401);
    const poll = await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceA), {
      method: 'GET',
      token: a.token
    });
    assert.equal(poll.status, 401);
    const result = await ctx.request('/device/commands/' + queuedA.json.command.id + '/result', {
      method: 'POST',
      token: a.token,
      body: { deviceId: deviceA, diagnostic: true, result: pingResult() }
    });
    assert.equal(result.status, 401);

    // Device B is unaffected.
    const hbB = await ctx.request('/device/heartbeat', { method: 'POST', token: b.token, body: heartbeatBody(deviceB) });
    assert.equal(hbB.status, 200);
    assert.equal(
      ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceB).revoked_at,
      null
    );
    const queuedB = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: deviceB, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(queuedB.status, 202);

    // Repeating revocation is idempotent and keeps the original revocation time.
    const firstRevokedAt = row.revoked_at;
    ctx.clock.ms += 1000;
    const again = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId: deviceA, ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(again.status, 200);
    assert.equal(
      ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceA).revoked_at,
      firstRevokedAt
    );

    const pairingWithoutReset = await ctx.issuePairing(deviceA);
    assert.equal(pairingWithoutReset.status, 409);
    assert.equal(pairingWithoutReset.json.code, 'device_revoked');
  } finally {
    await ctx.close();
  }
});

test('malformed requests, wrong content types, and oversized bodies fail closed', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const operator = ctx.env.DIAGNOSTIC_OPERATOR_TOKEN;
    const pairingBody = JSON.stringify({ deviceId: newDeviceId(), ownerAcknowledgement: OPERATOR_ACK });

    const cases = [
      ['non-JSON body', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: 'not json' }, 400],
      ['JSON array', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: '[]' }, 400],
      ['JSON string', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: '"x"' }, 400],
      ['JSON number', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: '42' }, 400],
      ['JSON null', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: 'null' }, 400],
      ['empty body', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: '' }, 400],
      ['__proto__ key', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: '{"deviceId":"' + newDeviceId() + '","ownerAcknowledgement":"diagnostic-only","__proto__":{"x":1}}' }, 400],
      ['unknown field', '/device/heartbeat', { method: 'POST', token, body: { ...heartbeatBody(deviceId), token: 'x' } }, 400],
      ['text/plain', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: pairingBody, contentType: 'text/plain' }, 415],
      ['missing content type', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: pairingBody, omitContentType: true }, 415],
      ['oversized body', '/diagnostic/v1/pairings', { method: 'POST', token: operator, rawBody: '{"x":"' + 'a'.repeat(40000) + '"}' }, 413],
      ['query string on POST route', '/device/heartbeat?token=secret', { method: 'POST', token, body: heartbeatBody(deviceId) }, 400],
      ['query string on operator route', '/diagnostic/v1/pairings?debug=1', { method: 'POST', token: operator, body: JSON.parse(pairingBody) }, 400],
      ['token in query on poll', '/device/commands/next?deviceId=' + encodeURIComponent(deviceId) + '&access_token=abc', { method: 'GET', token }, 400]
    ];
    const before = {
      devices: ctx.count('diagnostic_devices'),
      pairings: ctx.count('diagnostic_pairings'),
      commands: ctx.count('diagnostic_commands'),
      audit: ctx.count('diagnostic_audit')
    };
    for (const [label, path, options, status] of cases) {
      const response = await ctx.request(path, options);
      assert.equal(response.status, status, label + ' -> ' + response.status + ' ' + response.text.slice(0, 80));
      assert.equal(response.json.ok, false);
      assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
    }
    assert.equal(ctx.count('diagnostic_devices'), before.devices);
    assert.equal(ctx.count('diagnostic_pairings'), before.pairings);
    assert.equal(ctx.count('diagnostic_commands'), before.commands);
    assert.equal(
      ctx.d1.raw.prepare('SELECT last_seen_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId).last_seen_at,
      null
    );

    // Injection-like strings in summary are stored literally (parameterized SQL).
    const queued = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: operator,
      body: { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }
    });
    const polled = await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceId), {
      method: 'GET',
      token
    });
    const maliciousSummary = '"; DROP TABLE diagnostic_devices;--';
    const injected = await ctx.request('/device/commands/' + polled.json.command.id + '/result', {
      method: 'POST',
      token,
      body: {
        deviceId,
        diagnostic: true,
        result: { ...pingResult(), summary: maliciousSummary }
      }
    });
    assert.equal(injected.status, 200);
    assert.equal(queued.status, 202);
    const stored = ctx.d1.raw.prepare('SELECT result_json FROM diagnostic_commands WHERE id = ?').get(polled.json.command.id);
    assert.equal(JSON.parse(stored.result_json).summary, maliciousSummary);
    assert.equal(ctx.d1.raw.prepare('SELECT COUNT(*) AS n FROM diagnostic_devices').get().n, 1);
  } finally {
    await ctx.close();
  }
});

test('storage outage fails closed on every route and health check', async () => {
  const ctx = await createTestContext({ repositoryFactory: () => createFailingRepository() });
  try {
    const deviceId = newDeviceId();
    const operator = ctx.env.DIAGNOSTIC_OPERATOR_TOKEN;
    const token = 'axdiag_' + randomBytes(32).toString('base64url');
    const commandId = 'dc_11111111-2222-4333-8444-555555555555';

    const requests = [
      ['/health', { method: 'GET', marker: false }],
      ['/diagnostic/v1/pairings', { method: 'POST', token: operator, body: { deviceId, ownerAcknowledgement: OPERATOR_ACK } }],
      ['/device/pair', { method: 'POST', body: { deviceId, code: randomBytes(32).toString('base64url'), diagnostic: true } }],
      ['/device/heartbeat', { method: 'POST', token, body: heartbeatBody(deviceId) }],
      ['/device/commands/next?deviceId=' + encodeURIComponent(deviceId), { method: 'GET', token }],
      ['/device/commands/' + commandId + '/result', { method: 'POST', token, body: { deviceId, diagnostic: true, result: pingResult() } }],
      ['/diagnostic/v1/commands', { method: 'POST', token: operator, body: { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK } }],
      ['/diagnostic/v1/revoke', { method: 'POST', token: operator, body: { deviceId, ownerAcknowledgement: OPERATOR_ACK } }]
    ];
    for (const [path, options] of requests) {
      const response = await ctx.request(path, options);
      assert.equal(response.status, 503, path + ' -> ' + response.status);
      assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
      assert.equal(response.json.code, 'storage_unavailable');
      assert.equal(response.text.includes('storage_down'), false);
    }

    // Missing marker still fails closed before storage with 403.
    const missingHeader = await ctx.request('/device/heartbeat', {
      method: 'POST',
      marker: false,
      token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(missingHeader.status, 403);
    // Malformed credential class still fails closed with 403 before storage.
    const badClass = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token: 'not-an-axdiag-token',
      body: heartbeatBody(deviceId)
    });
    assert.equal(badClass.status, 403);
    // A well-formed token that requires a store lookup fails closed with 503.
    const badCredential = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token: 'axdiag_' + randomBytes(32).toString('base64url'),
      body: heartbeatBody(deviceId)
    });
    assert.equal(badCredential.status, 503);
  } finally {
    await ctx.close();
  }
});

test('full flow keeps every synthetic secret out of logs, responses, and audit rows', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const { token, code } = await ctx.pairDevice(deviceId);
    const operator = ctx.env.DIAGNOSTIC_OPERATOR_TOKEN;
    const d1Token = ctx.env.HABITAT_DIAGNOSTIC_D1_API_TOKEN;
    const accountId = ctx.env.CLOUDFLARE_ACCOUNT_ID;

    const hb = await ctx.request('/device/heartbeat', { method: 'POST', token, body: heartbeatBody(deviceId) });
    assert.equal(hb.status, 200);
    const queued = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: operator,
      body: { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(queued.status, 202);
    const polled = await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceId), {
      method: 'GET',
      token
    });
    const completed = await ctx.request('/device/commands/' + polled.json.command.id + '/result', {
      method: 'POST',
      token,
      body: { deviceId, diagnostic: true, result: pingResult() }
    });
    assert.equal(completed.status, 200);

    const badAuth = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: 'wrong-operator-' + randomBytes(20).toString('base64url'),
      body: { deviceId, ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(badAuth.status, 401);
    const missingHeader = await ctx.request('/device/heartbeat', {
      method: 'POST',
      marker: false,
      token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(missingHeader.status, 403);

    const revoked = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: operator,
      body: { deviceId, ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(revoked.status, 200);
    const afterRevoke = await ctx.request('/device/heartbeat', { method: 'POST', token, body: heartbeatBody(deviceId) });
    assert.equal(afterRevoke.status, 401);

    const secrets = [token, code, operator, d1Token, accountId];
    const logsText = JSON.stringify(ctx.logs);
    const auditText = JSON.stringify(ctx.auditRows());
    const dbText = JSON.stringify({
      devices: ctx.d1.raw.prepare('SELECT * FROM diagnostic_devices').all(),
      pairings: ctx.d1.raw.prepare('SELECT * FROM diagnostic_pairings').all(),
      commands: ctx.d1.raw.prepare('SELECT * FROM diagnostic_commands').all()
    });
    const responsesText = JSON.stringify([hb.json, queued.json, polled.json, completed.json, badAuth.json, missingHeader.json, revoked.json, afterRevoke.json]);
    for (const secret of secrets) {
      assert.equal(logsText.includes(secret), false);
      assert.equal(auditText.includes(secret), false);
      assert.equal(dbText.includes(secret), false);
      assert.equal(responsesText.includes(secret), false);
    }
    for (const row of ctx.auditRows()) {
      assert.equal(row.detail_json.length <= 1000, true);
      assert.equal(row.category.length <= 64, true);
    }
    assert.equal(ctx.logs.some((entry) => entry.event === 'request'), true);
    const logText = ctx.logs.map((entry) => JSON.stringify(entry)).join('\n');
    assert.equal(/Bearer\s+axdiag_/.test(logText), false);
    assert.equal(/Authorization/i.test(logText), false);
    assert.equal(/stack|at \/workspace|Error:/i.test(logText), false);
  } finally {
    await ctx.close();
  }
});
