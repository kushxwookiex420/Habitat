import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnosticRepository, REQUIRED_INDEXES, REQUIRED_TABLES } from '../src/repository.mjs';
import { createD1RestClient } from '../src/d1-rest.mjs';
import { applySchema, loadSchemaStatements } from '../src/schema.mjs';
import { createSqliteD1 } from './helpers.mjs';

test('real diagnostic schema creates only diagnostic tables', async () => {
  const d1 = createSqliteD1();
  const repository = createDiagnosticRepository(d1);
  const schema = await repository.assertSchema();
  assert.deepEqual(schema.tables, [...REQUIRED_TABLES].sort());
  assert.deepEqual(schema.indexes, [...REQUIRED_INDEXES].sort());
  const names = d1.raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const required of REQUIRED_TABLES) assert.ok(names.includes(required));
  for (const name of names) {
    assert.ok(
      REQUIRED_TABLES.includes(name) || name === 'sqlite_sequence' || name.startsWith('sqlite_'),
      'unexpected table in diagnostic DB: ' + name
    );
  }
  const indexes = d1.raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_diagnostic%'")
    .all()
    .map((row) => row.name)
    .sort();
  assert.deepEqual(indexes, [
    'idx_diagnostic_audit_device',
    'idx_diagnostic_commands_device_status',
    'idx_diagnostic_commands_one_pending',
    'idx_diagnostic_pairings_device'
  ]);
  d1.close();
});

test('schema guard fails closed for missing or unexpected tables', async () => {
  const empty = createSqliteD1(null);
  const emptyRepo = createDiagnosticRepository(empty);
  await assert.rejects(() => emptyRepo.assertSchema(), (error) => error.code === 'schema_incomplete');
  empty.close();

  const polluted = createSqliteD1();
  polluted.raw.exec('CREATE TABLE habitat_paired_devices (id TEXT PRIMARY KEY)');
  const pollutedRepo = createDiagnosticRepository(polluted);
  await assert.rejects(() => pollutedRepo.assertSchema(), (error) => error.code === 'schema_unexpected_tables');
  polluted.close();
});

test('schema guard fails closed when a required index is missing or unexpected', async () => {
  const missing = createSqliteD1();
  missing.raw.exec('DROP INDEX idx_diagnostic_commands_one_pending');
  const missingRepo = createDiagnosticRepository(missing);
  await assert.rejects(() => missingRepo.assertSchema(), (error) => error.code === 'schema_index_missing');
  missing.close();

  const extra = createSqliteD1();
  extra.raw.exec('CREATE INDEX unexpected_diagnostic_index ON diagnostic_devices(created_at)');
  const extraRepo = createDiagnosticRepository(extra);
  await assert.rejects(() => extraRepo.assertSchema(), (error) => error.code === 'schema_unexpected_indexes');
  extra.close();
});

test('migration statements apply cleanly through the D1 query interface', async () => {
  const statements = loadSchemaStatements();
  assert.equal(statements.length, 8);
  const fresh = createSqliteD1(null);
  const applied = await applySchema(fresh);
  assert.equal(applied.statements, statements.length);
  const repository = createDiagnosticRepository(fresh);
  const schema = await repository.assertSchema();
  assert.deepEqual(schema.tables, [...REQUIRED_TABLES].sort());
  fresh.close();
});

test('D1 REST client uses only the configured database endpoint', async () => {
  const accountId = 'a'.repeat(32);
  const databaseId = '11111111-2222-4333-8444-555555555555';
  const token = 'synthetic-d1-token-' + 'z'.repeat(24);
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      async json() {
        return {
          success: true,
          errors: [],
          result: [{ success: true, results: [{ ok: 1 }], meta: { changes: 2 } }]
        };
      }
    };
  };
  const client = createD1RestClient({ accountId, databaseId, apiToken: token, fetchImpl: fakeFetch });
  const result = await client.query('SELECT 1 AS ok', [1, 'x']);
  assert.equal(
    calls[0].url,
    'https://api.cloudflare.com/client/v4/accounts/' + accountId + '/d1/database/' + databaseId + '/query'
  );
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + token);
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { sql: 'SELECT 1 AS ok', params: [1, 'x'] });
  assert.deepEqual(result.results, [{ ok: 1 }]);
  assert.equal(result.meta.changes, 2);

  await client.query('SELECT 2');
  assert.equal(Object.hasOwn(JSON.parse(calls[1].init.body), 'params'), false);
});

test('D1 REST client errors never expose the API token or provider body', async () => {
  const token = 'synthetic-d1-token-' + 'q'.repeat(24);
  const clientFor = (fetchImpl) =>
    createD1RestClient({
      accountId: 'b'.repeat(32),
      databaseId: '11111111-2222-4333-8444-555555555555',
      apiToken: token,
      fetchImpl
    });

  await assert.rejects(
    () => clientFor(async () => ({ ok: false, status: 500, json: async () => ({ secret: token }) })).query('SELECT 1'),
    (error) => error.code === 'd1_http_error' && error.message.includes(token) === false
  );
  await assert.rejects(
    () => clientFor(async () => ({ ok: true, json: async () => ({ success: false, errors: [{ message: token }] }) })).query('SELECT 1'),
    (error) => error.code === 'd1_query_failed' && error.message.includes(token) === false
  );
  await assert.rejects(
    () =>
      clientFor(async () => ({
        ok: true,
        json: async () => ({ success: true, result: [{ success: false, results: [] }] })
      })).query('SELECT 1'),
    (error) => error.code === 'd1_query_failed'
  );
  await assert.rejects(
    () => clientFor(async () => { throw new Error('network down ' + token); }).query('SELECT 1'),
    (error) => error.code === 'd1_network_error' && error.message.includes(token) === false
  );
  await assert.rejects(
    () => clientFor(async () => ({ ok: true, json: async () => { throw new Error(token); } })).query('SELECT 1'),
    (error) => error.code === 'd1_invalid_response' && error.message.includes(token) === false
  );
});

test('repository refuses non-allowlisted command types at the storage layer', async () => {
  const d1 = createSqliteD1();
  const repository = createDiagnosticRepository(d1);
  const nowIso = '2026-12-21T12:00:00.000Z';
  const result = await repository.queueCommand({
    deviceId: 'android-diag-11111111-2222-4333-8444-555555555555',
    type: 'device.status',
    commandId: 'dc_11111111-2222-4333-8444-555555555555',
    payloadJson: '{}',
    nowIso,
    expiresAtIso: '2026-12-21T12:05:00.000Z'
  });
  assert.deepEqual(result, { ok: false, reason: 'command_not_allowed' });
  assert.equal(d1.raw.prepare('SELECT COUNT(*) AS n FROM diagnostic_commands').get().n, 0);
  d1.close();
});
