import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTES } from '../src/app.mjs';
import { REQUIRED_TABLES } from '../src/repository.mjs';
import {
  createFakeEnv,
  createTestContext,
  heartbeatBody,
  listFiles,
  newDeviceId,
  pingResult,
  ROOT
} from './helpers.mjs';

const OPERATOR_ACK = 'diagnostic-only';
const PROD_D1 = '3a906029-bc64-4e2a-b648-163e34a2d502';
const STAGING_D1 = '0fdf1ac9-65a3-4e83-8042-f3fa52282068';

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => (line.trimStart().startsWith('//') ? '' : line))
    .join('\n');
}

test('route table mounts only the approved diagnostic routes', () => {
  assert.equal(ROUTES.length, 8);
  assert.deepEqual(
    ROUTES.map((route) => [route.name, route.method]),
    [
      ['health', 'GET'],
      ['pairing_issue', 'POST'],
      ['pair_exchange', 'POST'],
      ['heartbeat', 'POST'],
      ['command_poll', 'GET'],
      ['command_result', 'POST'],
      ['command_queue', 'POST'],
      ['revoke', 'POST']
    ]
  );
  const samples = [
    ['/health', 'health', null],
    ['/diagnostic/v1/pairings', 'pairing_issue', null],
    ['/device/pair', 'pair_exchange', null],
    ['/device/heartbeat', 'heartbeat', null],
    ['/device/commands/next', 'command_poll', null],
    ['/device/commands/dc_11111111-2222-4333-8444-555555555555/result', 'command_result', 'dc_11111111-2222-4333-8444-555555555555'],
    ['/diagnostic/v1/commands', 'command_queue', null],
    ['/diagnostic/v1/revoke', 'revoke', null]
  ];
  for (const [path, name, capture] of samples) {
    const route = ROUTES.find((candidate) => candidate.name === name);
    const match = route.pattern.exec(path);
    assert.ok(match, path);
    if (capture) assert.equal(match[1], capture);
  }
});

test('non-diagnostic routes return 404/405 without touching storage', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const unknownPaths = [
      ['GET', '/ax/v1/missions'],
      ['POST', '/ax/v1/missions'],
      ['GET', '/ax/v1/status'],
      ['GET', '/tasks'],
      ['POST', '/tasks'],
      ['GET', '/tasks/task-1'],
      ['POST', '/ax/command/run'],
      ['POST', '/ax/command/diagnostics'],
      ['GET', '/mcp'],
      ['POST', '/mcp'],
      ['GET', '/device/habitat'],
      ['GET', '/device/screenshots'],
      ['POST', '/device/screenshots'],
      ['GET', '/ax/device/pairings'],
      ['POST', '/ax/device/commands'],
      ['POST', '/ax/device/android-1/revoke'],
      ['GET', '/diagnostics/provider'],
      ['GET', '/diagnostics/providers'],
      ['GET', '/device/status'],
      ['POST', '/diagnostic/v1/unknown'],
      ['GET', '/'],
      ['GET', '/health/extra']
    ];
    const queriesBefore = ctx.d1.queryCount.n;
    for (const [method, path] of unknownPaths) {
      const response = await ctx.request(path, {
        method,
        token,
        marker: false,
        ...(method === 'POST' ? { body: { deviceId, diagnostic: true } } : {})
      });
      assert.equal(response.status, 404, method + ' ' + path);
      assert.equal(response.json.ok, false);
      assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal(ctx.d1.queryCount.n, queriesBefore, 'unknown routes must not touch storage');

    const methodCases = [
      ['GET', '/device/pair', 'POST'],
      ['POST', '/health', 'GET'],
      ['GET', '/diagnostic/v1/pairings', 'POST'],
      ['GET', '/diagnostic/v1/commands', 'POST'],
      ['GET', '/diagnostic/v1/revoke', 'POST'],
      ['GET', '/device/heartbeat', 'POST'],
      ['POST', '/device/commands/next', 'GET']
    ];
    for (const [method, path, allow] of methodCases) {
      const response = await ctx.request(path, { method, token, marker: false });
      assert.equal(response.status, 405, method + ' ' + path);
      assert.equal(response.headers.get('allow'), allow);
    }
    assert.equal(ctx.d1.queryCount.n, queriesBefore, 'wrong methods must not touch storage');
  } finally {
    await ctx.close();
  }
});

test('static source proves no production/staging module, task, mission, or worker capability', () => {
  const files = [join(ROOT, 'server.mjs'), ...listFiles(join(ROOT, 'src'))];
  const forbidden = [
    'device-command-bridge',
    'device-commands',
    'ax-gateway',
    'command-routes',
    'd1-device-command-repository',
    'd1-command-task-repository',
    'd1-task-repository',
    'task-dispatch',
    'task-recovery',
    'universal-command-engine',
    'agent-roles',
    'tool-registry',
    'node:child_process',
    'express',
    '/ax/v1',
    '/tasks',
    '/ax/command',
    '/mcp',
    '/device/habitat',
    '/ax/device',
    'HABITAT_D1_DATABASE_ID',
    'HABITAT_D1_API_TOKEN',
    'HABITAT_AX_BRIDGE_TOKEN',
    'HABITAT_OWNER_DEVICE_IDS'
  ];
  for (const file of files) {
    const code = stripComments(readFileSync(file, 'utf8'));
    for (const term of forbidden) {
      assert.equal(code.includes(term), false, file + ' must not reference ' + term);
    }
  }

  const allowedImportTargets = {
    'app.mjs': ['node:http', './policy.mjs', './validate.mjs'],
    'config.mjs': ['./policy.mjs'],
    'd1-rest.mjs': [],
    'policy.mjs': ['node:crypto'],
    'repository.mjs': ['node:crypto', './policy.mjs'],
    'schema.mjs': ['node:fs'],
    'validate.mjs': ['./policy.mjs']
  };
  for (const [name, allowed] of Object.entries(allowedImportTargets)) {
    const code = stripComments(readFileSync(join(ROOT, 'src', name), 'utf8'));
    const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const target of imports) {
      assert.ok(allowed.includes(target), name + ' has unexpected import ' + target);
    }
  }

  const repositoryCode = stripComments(readFileSync(join(ROOT, 'src', 'repository.mjs'), 'utf8'));
  const tables = new Set();
  for (const match of repositoryCode.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_][a-z0-9_]*)/gi)) {
    tables.add(match[1]);
  }
  tables.delete('SET');
  for (const table of tables) {
    assert.ok(
      REQUIRED_TABLES.includes(table) || table === 'sqlite_master',
      'repository must reference only diagnostic tables: ' + table
    );
  }
  assert.ok(tables.has('diagnostic_devices'));
  assert.ok(tables.has('diagnostic_pairings'));
  assert.ok(tables.has('diagnostic_commands'));
  assert.ok(tables.has('diagnostic_audit'));

  const d1RestCode = stripComments(readFileSync(join(ROOT, 'src', 'd1-rest.mjs'), 'utf8'));
  const urls = [...d1RestCode.matchAll(/https?:\/\/[^\s'"`]+/g)].map((m) => m[0]);
  assert.deepEqual(urls, ['https://api.cloudflare.com/client/v4']);

  for (const name of ['app.mjs', 'config.mjs', 'repository.mjs', 'schema.mjs', 'validate.mjs', 'policy.mjs']) {
    const code = stripComments(readFileSync(join(ROOT, 'src', name), 'utf8'));
    if (name === 'policy.mjs') {
      // Policy only carries the explicit production/staging host deny-list.
      const hosts = [...code.matchAll(/[a-z0-9-]+\.onrender\.com/g)].map((m) => m[0]).sort();
      assert.deepEqual(hosts, ['habitat-1-szzd.onrender.com', 'habitat-staging-e3ie.onrender.com']);
    } else if (name === 'config.mjs') {
      // Config only carries the generic onrender suffix check; concrete hosts come from policy.
      assert.equal(code.includes('habitat-1-szzd'), false);
      assert.equal(code.includes('habitat-staging'), false);
    } else {
      assert.equal(code.includes('onrender.com'), false, name + ' must not contain a hostname');
    }
    assert.equal(code.includes('process.env'), false, name + ' must receive config, not read process.env');
  }
});

test('credential classes cannot cross operator and device route boundaries', async () => {
  const ctx = await createTestContext();
  try {
    const deviceId = newDeviceId();
    const { token } = await ctx.pairDevice(deviceId);
    const operator = ctx.env.DIAGNOSTIC_OPERATOR_TOKEN;
    const gateway = 'axg_' + randomBytes(20).toString('base64url');
    const bridge = 'production-bridge-token-value-1234567890';
    const fakeDiag = 'axdiag_' + randomBytes(32).toString('base64url');

    const operatorRoutes = [
      ['/diagnostic/v1/pairings', { deviceId, ownerAcknowledgement: OPERATOR_ACK }],
      ['/diagnostic/v1/commands', { deviceId, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }],
      ['/diagnostic/v1/revoke', { deviceId, ownerAcknowledgement: OPERATOR_ACK }]
    ];
    const before = {
      devices: ctx.count('diagnostic_devices'),
      pairings: ctx.count('diagnostic_pairings'),
      commands: ctx.count('diagnostic_commands')
    };
    for (const [path, body] of operatorRoutes) {
      for (const [label, badToken, allowed] of [
        ['device token', token, [403]],
        ['gateway token', gateway, [403]],
        ['bridge token', bridge, [401]],
        ['fake diagnostic token', fakeDiag, [403]],
        ['missing token', null, [401]]
      ]) {
        const response = await ctx.request(path, { method: 'POST', token: badToken, body });
        assert.equal(allowed.includes(response.status), true, path + ' ' + label + ' -> ' + response.status);
        assert.equal(response.json.ok, false);
      }
    }
    assert.equal(ctx.count('diagnostic_pairings'), before.pairings);
    assert.equal(ctx.count('diagnostic_commands'), before.commands);
    assert.equal(
      ctx.d1.raw.prepare('SELECT revoked_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId).revoked_at,
      null
    );
    assert.equal(ctx.d1.raw.prepare('SELECT COUNT(*) AS n FROM diagnostic_devices').get().n, before.devices);

    const commandId = 'dc_11111111-2222-4333-8444-555555555555';
    const deviceRequests = [
      ['/device/heartbeat', { method: 'POST', body: heartbeatBody(deviceId) }],
      ['/device/commands/next?deviceId=' + encodeURIComponent(deviceId), { method: 'GET' }],
      ['/device/commands/' + commandId + '/result', { method: 'POST', body: { deviceId, diagnostic: true, result: pingResult() } }]
    ];
    for (const [path, options] of deviceRequests) {
      for (const [label, badToken, allowed] of [
        ['operator token', operator, [403]],
        ['gateway token', gateway, [403]],
        ['bridge token', bridge, [403]],
        ['malformed token', 'axdiag_short', [403]],
        ['fake diagnostic token', fakeDiag, [401]],
        ['missing token', null, [401]]
      ]) {
        const response = await ctx.request(path, { ...options, token: badToken });
        assert.equal(allowed.includes(response.status), true, path + ' ' + label + ' -> ' + response.status);
        assert.equal(response.json.ok, false);
        assert.deepEqual(Object.keys(response.json).sort(), ['code', 'error', 'ok']);
      }
    }
    assert.equal(
      ctx.d1.raw.prepare('SELECT last_seen_at FROM diagnostic_devices WHERE device_id = ?').get(deviceId).last_seen_at,
      null
    );

    // The diagnostic marker alone never authenticates.
    const noToken = await ctx.request('/device/heartbeat', {
      method: 'POST',
      body: heartbeatBody(deviceId)
    });
    assert.equal(noToken.status, 401);
    const noOperator = await ctx.request('/diagnostic/v1/pairings', {
      method: 'POST',
      body: { deviceId: newDeviceId(), ownerAcknowledgement: OPERATOR_ACK }
    });
    assert.equal(noOperator.status, 401);

    // Valid credentials never substitute for the required marker.
    const queriesBefore = ctx.d1.queryCount.n;
    const markerPaths = [
      ['POST', '/diagnostic/v1/pairings', operator, { deviceId: newDeviceId(), ownerAcknowledgement: OPERATOR_ACK }],
      ['POST', '/device/pair', null, { deviceId, code: randomBytes(32).toString('base64url'), diagnostic: true }],
      ['POST', '/device/heartbeat', token, heartbeatBody(deviceId)],
      ['GET', '/device/commands/next?deviceId=' + encodeURIComponent(deviceId), token, undefined],
      ['GET', '/diagnostic/v1/unknown', operator, undefined]
    ];
    for (const [method, path, tokenValue, body] of markerPaths) {
      const response = await ctx.request(path, {
        method,
        marker: false,
        token: tokenValue,
        ...(body !== undefined ? { body } : {})
      });
      assert.equal([403, 404].includes(response.status), true, path + ' -> ' + response.status);
      if (path !== '/diagnostic/v1/unknown') assert.equal(response.status, 403);
    }
    assert.equal(ctx.d1.queryCount.n, queriesBefore, 'missing marker must fail before storage');

    const authAudit = ctx.auditRows().filter((row) => row.category === 'auth_rejection');
    assert.ok(authAudit.length > 0);
    for (const row of authAudit) {
      assert.equal(row.detail_json.includes(token), false);
      assert.equal(row.detail_json.includes(operator), false);
    }
  } finally {
    await ctx.close();
  }
});

test('non-diagnostic device ids are rejected on every route that accepts a device id', async () => {
  const ctx = await createTestContext();
  try {
    const { token } = await ctx.pairDevice(newDeviceId());
    const operator = ctx.env.DIAGNOSTIC_OPERATOR_TOKEN;
    const badIds = [
      'android-11111111-2222-4333-8444-555555555555',
      '*',
      'android-diag-*',
      '',
      'android-diag-11111111-2222-4333-8444-555555555555/x'
    ];
    for (const bad of badIds) {
      assert.equal(
        (await ctx.request('/diagnostic/v1/pairings', {
          method: 'POST',
          token: operator,
          body: { deviceId: bad, ownerAcknowledgement: OPERATOR_ACK }
        })).status,
        400
      );
      assert.equal(
        (await ctx.request('/diagnostic/v1/commands', {
          method: 'POST',
          token: operator,
          body: { deviceId: bad, type: 'diagnostic.ping', ownerAcknowledgement: OPERATOR_ACK }
        })).status,
        400
      );
      assert.equal(
        (await ctx.request('/diagnostic/v1/revoke', {
          method: 'POST',
          token: operator,
          body: { deviceId: bad, ownerAcknowledgement: OPERATOR_ACK }
        })).status,
        400
      );
      assert.equal(
        (await ctx.request('/device/heartbeat', { method: 'POST', token, body: heartbeatBody(bad) })).status,
        400
      );
      assert.equal(
        (await ctx.request('/device/commands/next?deviceId=' + encodeURIComponent(bad), { method: 'GET', token })).status,
        400
      );
      assert.equal(
        (await ctx.request('/device/commands/dc_11111111-2222-4333-8444-555555555555/result', {
          method: 'POST',
          token,
          body: { deviceId: bad, diagnostic: true, result: pingResult() }
        })).status,
        400
      );
    }
  } finally {
    await ctx.close();
  }
});

test('server entrypoint refuses production and staging D1 ids before any network call', () => {
  const base = createFakeEnv();
  const makeEnv = (d1Id) => ({
    PATH: process.env.PATH,
    HABITAT_ENVIRONMENT: base.HABITAT_ENVIRONMENT,
    HABITAT_DIAGNOSTIC_D1_DATABASE_ID: d1Id,
    HABITAT_DIAGNOSTIC_D1_API_TOKEN: base.HABITAT_DIAGNOSTIC_D1_API_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: base.CLOUDFLARE_ACCOUNT_ID,
    DIAGNOSTIC_OPERATOR_TOKEN: base.DIAGNOSTIC_OPERATOR_TOKEN,
    HABITAT_DIAGNOSTIC_PUBLIC_URL: base.HABITAT_DIAGNOSTIC_PUBLIC_URL,
    PORT: '0'
  });
  for (const [id, code] of [
    [PROD_D1, 'production_d1_id_forbidden'],
    [STAGING_D1, 'staging_d1_id_forbidden']
  ]) {
    const result = spawnSync(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: makeEnv(id),
      encoding: 'utf8',
      timeout: 15000
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp('DIAGNOSTIC_START_REFUSED ' + code));
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.includes(base.DIAGNOSTIC_OPERATOR_TOKEN), false);
    assert.equal(result.stderr.includes(base.HABITAT_DIAGNOSTIC_D1_API_TOKEN), false);
  }
});
