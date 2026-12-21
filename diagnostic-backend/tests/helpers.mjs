// AX-M286 — test helpers. Real SQLite schema + real HTTP route handlers.
// All secrets are synthetic, generated per run, and never printed.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDiagnosticApp } from '../src/app.mjs';
import { loadDiagnosticConfig } from '../src/config.mjs';
import { createDiagnosticRepository } from '../src/repository.mjs';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SCHEMA_SQL = readFileSync(
  new URL('../migrations/0001_diagnostic_init.sql', import.meta.url),
  'utf8'
);

export const MARKER_HEADERS = Object.freeze({
  'X-Habitat-Diagnostic-Client': 'axbridge-diag'
});

export const REQUIRED_TABLES_FOR_TEST = Object.freeze([
  'diagnostic_audit',
  'diagnostic_commands',
  'diagnostic_devices',
  'diagnostic_pairings'
]);

export function createFakeEnv(overrides = {}) {
  return {
    HABITAT_ENVIRONMENT: 'diagnostic-isolated',
    HABITAT_DIAGNOSTIC_D1_DATABASE_ID: randomUUID(),
    HABITAT_DIAGNOSTIC_D1_API_TOKEN: 'cftok_' + randomBytes(24).toString('hex'),
    CLOUDFLARE_ACCOUNT_ID: randomBytes(16).toString('hex'),
    DIAGNOSTIC_OPERATOR_TOKEN: 'opsec_' + randomBytes(32).toString('base64url'),
    HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-diagnostic-test.onrender.com',
    ...overrides
  };
}

export function createSqliteD1(schemaSql = SCHEMA_SQL) {
  const db = new DatabaseSync(':memory:');
  if (schemaSql) db.exec(schemaSql);
  const queryCount = { n: 0 };
  const d1 = {
    queryCount,
    raw: db,
    query(sql, params = []) {
      queryCount.n += 1;
      const statement = db.prepare(sql);
      const head = sql.trimStart().slice(0, 12).toUpperCase();
      if (head.startsWith('SELECT') || head.startsWith('PRAGMA')) {
        return { results: statement.all(...params), meta: { changes: 0 } };
      }
      const info = statement.run(...params);
      return { results: [], meta: { changes: Number(info.changes ?? 0) } };
    },
    batch(statements) {
      queryCount.n += statements.length;
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const item of statements) {
          const sql = item.sql;
          const params = Array.isArray(item.params) ? item.params : [];
          const statement = db.prepare(sql);
          if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
            out.push({ results: statement.all(...params), meta: { changes: 0 } });
          } else {
            const info = statement.run(...params);
            out.push({ results: [], meta: { changes: Number(info.changes ?? 0) } });
          }
        }
        db.exec('COMMIT');
        return out;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
        throw error;
      }
    },
    close() {
      db.close();
    }
  };
  return d1;
}

export function createFailingRepository() {
  const names = [
    'assertSchema',
    'ping',
    'issuePairing',
    'exchangePairing',
    'authenticateDevice',
    'recordHeartbeat',
    'queueCommand',
    'claimNextCommand',
    'cancelCommand',
    'recordCommandResult',
    'revokeDevice',
    'appendAudit'
  ];
  const repo = {};
  for (const name of names) {
    repo[name] = async () => {
      const error = new Error('storage_down');
      error.code = 'storage_down';
      throw error;
    };
  }
  return repo;
}

export async function createTestContext({ envOverrides = {}, repositoryFactory, nowMs, clock } = {}) {
  const env = createFakeEnv(envOverrides);
  const config = loadDiagnosticConfig(env);
  const d1 = createSqliteD1();
  const repository = repositoryFactory
    ? repositoryFactory(d1, env)
    : createDiagnosticRepository(d1);
  const mutableClock = clock || { ms: nowMs ?? Date.UTC(2026, 11, 21, 12, 0, 0) };
  const logs = [];
  const app = createDiagnosticApp({
    config,
    repository,
    now: () => mutableClock.ms,
    logger: (entry) => logs.push(entry)
  });
  const server = createServer(app.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = 'http://127.0.0.1:' + port;

  async function request(path, options = {}) {
    const {
      method = 'GET',
      token,
      body,
      rawBody,
      headers = {},
      marker = true,
      contentType = 'application/json',
      omitContentType = false
    } = options;
    const finalHeaders = { ...headers };
    if (marker) Object.assign(finalHeaders, MARKER_HEADERS);
    if (token !== undefined && token !== null) finalHeaders.Authorization = 'Bearer ' + token;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (!omitContentType && contentType) finalHeaders['Content-Type'] = contentType;
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      if (!omitContentType && contentType) finalHeaders['Content-Type'] = contentType;
    }
    const response = await fetch(baseUrl + path, {
      method,
      headers: finalHeaders,
      body: payload
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      status: response.status,
      headers: response.headers,
      text,
      json
    };
  }

  function auditRows() {
    return d1.raw.prepare('SELECT * FROM diagnostic_audit ORDER BY seq ASC').all();
  }

  function count(table) {
    const allowed = ['diagnostic_devices', 'diagnostic_pairings', 'diagnostic_commands', 'diagnostic_audit'];
    if (!allowed.includes(table)) throw new Error('unexpected table in test helper');
    return Number(d1.raw.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n);
  }

  async function issuePairing(deviceId, extra = {}, token = env.DIAGNOSTIC_OPERATOR_TOKEN) {
    return request('/diagnostic/v1/pairings', {
      method: 'POST',
      token,
      body: { deviceId, ownerAcknowledgement: 'diagnostic-only', ...extra }
    });
  }

  async function pairDevice(deviceId, extra = {}) {
    const issued = await issuePairing(deviceId, extra);
    if (issued.status !== 201) throw new Error('test pairing issue failed status=' + issued.status);
    const code = issued.json?.pairing?.code;
    const exchanged = await request('/device/pair', {
      method: 'POST',
      body: { deviceId, code, diagnostic: true }
    });
    if (exchanged.status !== 200) throw new Error('test pair exchange failed status=' + exchanged.status);
    return { token: exchanged.json.device.token, code, response: exchanged, issued };
  }

  async function close() {
    await new Promise((resolve) => server.close(resolve));
    d1.close();
  }

  return {
    env,
    config,
    d1,
    repository,
    clock: mutableClock,
    logs,
    app,
    baseUrl,
    request,
    auditRows,
    count,
    issuePairing,
    pairDevice,
    close
  };
}

export function newDeviceId() {
  return 'android-diag-' + randomUUID();
}

export function heartbeatBody(deviceId, overrides = {}) {
  return {
    deviceId,
    diagnostic: true,
    details: {
      manufacturer: 'Samsung',
      model: 'SM-S938B',
      androidSdk: 35,
      androidRelease: '15',
      appVersion: '0.9.0-diag.1',
      packageName: 'com.habitat.axbridge.diag',
      diagnostic: true,
      ...(overrides.details || {})
    },
    ...(overrides.top || {})
  };
}

export function pingResult() {
  return {
    ok: true,
    summary: 'Diagnostic ping acknowledged by isolated test app',
    details: {
      diagnostic: true,
      package: 'com.habitat.axbridge.diag',
      appVersion: '0.9.0-diag.1'
    }
  };
}

export function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}
