import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createDiagnosticApp } from '../src/app.mjs';
import { loadDiagnosticConfig } from '../src/config.mjs';
import { createD1RestClient } from '../src/d1-rest.mjs';
import { createDiagnosticRepository } from '../src/repository.mjs';
import {
  MARKER_HEADERS,
  createFakeEnv,
  createSqliteD1,
  createTestContext,
  heartbeatBody,
  newDeviceId,
  pingResult
} from './helpers.mjs';

const OPERATOR_ACK = 'diagnostic-only';

function createD1RestBackedHarness() {
  const sqlite = createSqliteD1();
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: init.method, body, authorization: init.headers.Authorization });
    if (body.batch) {
      const results = sqlite.batch(
        body.batch.map((statement) => ({ sql: statement.sql, params: statement.params || [] }))
      );
      return {
        ok: true,
        async json() {
          return {
            success: true,
            result: results.map((entry) => ({
              success: true,
              results: entry.results,
              meta: entry.meta
            }))
          };
        }
      };
    }
    const result = sqlite.query(body.sql, body.params || []);
    return {
      ok: true,
      async json() {
        return {
          success: true,
          result: [{ success: true, results: result.results, meta: result.meta }]
        };
      }
    };
  };
  return { sqlite, calls, fakeFetch };
}

test('repository works through the real D1 REST client with batch semantics', async () => {
  const env = createFakeEnv();
  const config = loadDiagnosticConfig(env);
  const { sqlite, calls, fakeFetch } = createD1RestBackedHarness();
  const d1 = createD1RestClient({
    accountId: config.cloudflareAccountId,
    databaseId: config.d1DatabaseId,
    apiToken: config.d1ApiToken,
    fetchImpl: fakeFetch
  });
  const repository = createDiagnosticRepository(d1);
  const schema = await repository.assertSchema();
  assert.equal(schema.tables.length, 4);
  assert.equal(schema.indexes.length, 4);

  const clock = { ms: Date.UTC(2026, 11, 21, 12, 0, 0) };
  const app = createDiagnosticApp({
    config,
    repository,
    now: () => clock.ms,
    logger: () => {}
  });
  const server = createServer(app.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const request = async (method, path, token, body) => {
    const headers = { ...MARKER_HEADERS, Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    return { status: response.status, json: JSON.parse(text), text };
  };
  try {
    const deviceId = newDeviceId();
    const operator = env.DIAGNOSTIC_OPERATOR_TOKEN;
    const issued = await request('POST', '/diagnostic/v1/pairings', operator, {
      deviceId,
      ownerAcknowledgement: OPERATOR_ACK
    });
    assert.equal(issued.status, 201);
    const exchanged = await request('POST', '/device/pair', null, {
      deviceId,
      code: issued.json.pairing.code,
      diagnostic: true
    });
    assert.equal(exchanged.status, 200);
    const token = exchanged.json.device.token;

    const hb = await request('POST', '/device/heartbeat', token, heartbeatBody(deviceId));
    assert.equal(hb.status, 200);
    assert.equal(hb.json.diagnostic, true);

    const first = await request('POST', '/diagnostic/v1/commands', operator, {
      deviceId,
      type: 'diagnostic.ping',
      ownerAcknowledgement: OPERATOR_ACK
    });
    assert.equal(first.status, 202);
    // Second pending ping must be 409 through D1 REST error semantics, not 503.
    const second = await request('POST', '/diagnostic/v1/commands', operator, {
      deviceId,
      type: 'diagnostic.ping',
      ownerAcknowledgement: OPERATOR_ACK
    });
    assert.equal(second.status, 409);
    assert.equal(second.json.code, 'command_pending');

    const polled = await request(
      'GET',
      '/device/commands/next?deviceId=' + encodeURIComponent(deviceId),
      token
    );
    assert.equal(polled.status, 200);
    assert.equal(polled.json.command.id, first.json.command.id);
    const completed = await request(
      'POST',
      '/device/commands/' + polled.json.command.id + '/result',
      token,
      { deviceId, diagnostic: true, result: pingResult() }
    );
    assert.equal(completed.status, 200);
    assert.equal(completed.json.status, 'completed');

    const revoked = await request('POST', '/diagnostic/v1/revoke', operator, {
      deviceId,
      ownerAcknowledgement: OPERATOR_ACK
    });
    assert.equal(revoked.status, 200);
    const after = await request('POST', '/device/heartbeat', token, heartbeatBody(deviceId));
    assert.equal(after.status, 401);

    const expectedUrl =
      'https://api.cloudflare.com/client/v4/accounts/' +
      config.cloudflareAccountId +
      '/d1/database/' +
      config.d1DatabaseId +
      '/query';
    assert.ok(calls.length > 10);
    assert.ok(calls.some((call) => Array.isArray(call.body.batch)));
    for (const call of calls) {
      assert.equal(call.url, expectedUrl);
      assert.equal(call.method, 'POST');
      assert.equal(call.authorization, 'Bearer ' + config.d1ApiToken);
      assert.equal(Array.isArray(call.body.batch) || typeof call.body.sql === 'string', true);
    }
    for (const call of calls) {
      assert.equal(JSON.stringify(call.body).includes(operator), false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
  }
});

test('a concurrent revoke always wins over a normal pairing exchange', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const initial = await ctx.pairDevice(deviceId);
    const secondCode = await ctx.issuePairing(deviceId);
    assert.equal(secondCode.status, 201);
    const code = secondCode.json.pairing.code;

    const originalBatch = ctx.d1.batch.bind(ctx.d1);
    let injected = false;
    ctx.d1.batch = async (statements) => {
      if (
        !injected &&
        statements.length === 2 &&
        statements[0].sql.includes('consumed_by = ?')
      ) {
        injected = true;
        const at = new Date(ctx.clock.ms).toISOString();
        await originalBatch([
          {
            sql: 'UPDATE diagnostic_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?',
            params: [at, deviceId]
          },
          {
            sql: `UPDATE diagnostic_pairings SET consumed_at = ?, consumed_by = 'revoke'
                  WHERE device_id = ? AND consumed_at IS NULL`,
            params: [at, deviceId]
          },
          {
            sql: `UPDATE diagnostic_commands SET status = 'cancelled', completed_at = ?
                  WHERE device_id = ? AND status IN ('queued', 'claimed')`,
            params: [at, deviceId]
          }
        ]);
      }
      return originalBatch(statements);
    };

    const exchanged = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code, diagnostic: true }
    });
    assert.equal(injected, true);
    assert.equal(exchanged.status, 409);
    assert.equal(exchanged.json.ok, false);
    assert.equal(exchanged.json.device, undefined);
    assert.equal(
      ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId).revoked_at !== null,
      true
    );
    const oldToken = await ctx.request('/device/heartbeat', {
      method: 'POST',
      token: initial.token,
      body: heartbeatBody(deviceId)
    });
    assert.equal(oldToken.status, 401);
    const pairingRow = ctx.d1.raw
      .prepare('SELECT consumed_at FROM diagnostic_pairings WHERE code_hash IS NOT NULL AND device_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(deviceId);
    assert.notEqual(pairingRow.consumed_at, null);
  } finally {
    await ctx.close();
  }
});

test('a concurrent revoke always wins over a reset pairing exchange', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const original = await ctx.pairDevice(deviceId);
    const revoked = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId, ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(revoked.status, 200);
    const revokedAt = ctx.d1.raw
      .prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?')
      .get(deviceId).revoked_at;

    const reset = await ctx.issuePairing(deviceId, { resetRevokedDevice: true });
    assert.equal(reset.status, 201);
    const resetCode = reset.json.pairing.code;

    const originalBatch = ctx.d1.batch.bind(ctx.d1);
    let injected = false;
    ctx.d1.batch = async (statements) => {
      if (
        !injected &&
        statements.length === 2 &&
        statements[0].sql.includes('consumed_by = ?')
      ) {
        injected = true;
        await originalBatch([
          {
            sql: 'UPDATE diagnostic_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?',
            params: [new Date(ctx.clock.ms).toISOString(), deviceId]
          },
          {
            sql: `UPDATE diagnostic_pairings SET consumed_at = ?, consumed_by = 'revoke'
                  WHERE device_id = ? AND consumed_at IS NULL`,
            params: [new Date(ctx.clock.ms).toISOString(), deviceId]
          }
        ]);
      }
      return originalBatch(statements);
    };

    const exchanged = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code: resetCode, diagnostic: true }
    });
    assert.equal(injected, true);
    assert.equal(exchanged.status, 409);
    assert.equal(exchanged.json.device, undefined);
    const row = ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId);
    assert.equal(row.revoked_at, revokedAt);
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: original.token, body: heartbeatBody(deviceId) })).status,
      401
    );
  } finally {
    await ctx.close();
  }
});

test('revoke after a completed exchange still wins and cancels pending commands', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const first = await ctx.pairDevice(deviceId);
    const secondCode = await ctx.issuePairing(deviceId);
    const exchanged = await ctx.request('/device/pair', {
      method: 'POST',
      body: { deviceId, code: secondCode.json.pairing.code, diagnostic: true }
    });
    assert.equal(exchanged.status, 200);
    const newToken = exchanged.json.device.token;
    assert.notEqual(newToken, first.token);
    const queued = await ctx.request('/diagnostic/v1/commands', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(queued.status, 202);
    const polled = await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(deviceId), {
      method: 'GET',
      token: newToken
    });
    assert.equal(polled.status, 200);

    const revoked = await ctx.request('/diagnostic/v1/revoke', {
      method: 'POST',
      token: ctx.env.DIAGNOSTIC_OPERATOR_TOKEN,
      body: { deviceId, ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(revoked.status, 200);
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: newToken, body: heartbeatBody(deviceId) })).status,
      401
    );
    assert.equal(
      (await ctx.request('/device/heartbeat', { method: 'POST', token: first.token, body: heartbeatBody(deviceId) })).status,
      401
    );
    const commandRow = ctx.d1.raw.prepare('SELECT status FROM diagnostic_commands WHERE id = ?').get(queued.json.command.id);
    assert.equal(commandRow.status, 'cancelled');
    assert.notEqual(
      ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId).revoked_at,
      null
    );
  } finally {
    await ctx.close();
  }
});
