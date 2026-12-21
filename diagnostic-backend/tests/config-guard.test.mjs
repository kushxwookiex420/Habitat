import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDiagnosticConfig, redactConfig } from '../src/config.mjs';
import { createFakeEnv, ROOT } from './helpers.mjs';

const PROD_D1 = '3a906029-bc64-4e2a-b648-163e34a2d502';
const STAGING_D1 = '0fdf1ac9-65a3-4e83-8042-f3fa52282068';

function expectRefused(overrides, code) {
  assert.throws(
    () => loadDiagnosticConfig(createFakeEnv(overrides)),
    (error) => {
      assert.equal(error.code, code);
      for (const value of Object.values(overrides || {})) {
        if (typeof value === 'string' && value.length > 8) {
          assert.equal(error.message.includes(value), false);
        }
      }
      return true;
    }
  );
}

test('valid diagnostic config loads and redacts secrets', () => {
  const env = createFakeEnv();
  const config = loadDiagnosticConfig(env);
  assert.equal(config.environment, 'diagnostic-isolated');
  assert.equal(config.d1DatabaseId, env.HABITAT_DIAGNOSTIC_D1_DATABASE_ID.toLowerCase());
  assert.equal(config.cloudflareAccountId, env.CLOUDFLARE_ACCOUNT_ID.toLowerCase());
  assert.equal(config.publicUrl, 'https://habitat-diagnostic-test.onrender.com');
  assert.ok(Object.isFrozen(config));
  const redacted = redactConfig(config);
  const text = JSON.stringify(redacted);
  assert.equal(text.includes(env.DIAGNOSTIC_OPERATOR_TOKEN), false);
  assert.equal(text.includes(env.HABITAT_DIAGNOSTIC_D1_API_TOKEN), false);
  assert.equal(text.includes(env.HABITAT_DIAGNOSTIC_D1_DATABASE_ID), false);
  assert.equal(text.includes(env.CLOUDFLARE_ACCOUNT_ID), false);
});

test('missing or unknown environment refuses to start', () => {
  expectRefused({ HABITAT_ENVIRONMENT: undefined }, 'missing_environment');
  expectRefused({ HABITAT_ENVIRONMENT: '' }, 'missing_environment');
  expectRefused({ HABITAT_ENVIRONMENT: 'production' }, 'environment_must_be_diagnostic_isolated');
  expectRefused({ HABITAT_ENVIRONMENT: 'staging' }, 'environment_must_be_diagnostic_isolated');
  expectRefused({ HABITAT_ENVIRONMENT: 'DIAGNOSTIC-ISOLATED' }, 'environment_must_be_diagnostic_isolated');
});

test('production and staging D1 ids are refused explicitly', () => {
  expectRefused({ HABITAT_DIAGNOSTIC_D1_DATABASE_ID: PROD_D1 }, 'production_d1_id_forbidden');
  expectRefused({ HABITAT_DIAGNOSTIC_D1_DATABASE_ID: PROD_D1.toUpperCase() }, 'production_d1_id_forbidden');
  expectRefused({ HABITAT_DIAGNOSTIC_D1_DATABASE_ID: STAGING_D1 }, 'staging_d1_id_forbidden');
  expectRefused({ HABITAT_DIAGNOSTIC_D1_DATABASE_ID: 'not-a-uuid' }, 'diagnostic_d1_database_id_invalid');
  expectRefused({ HABITAT_DIAGNOSTIC_D1_DATABASE_ID: '' }, 'missing_diagnostic_d1_database_id');
});

test('legacy production/staging env names are ignored and do not satisfy config', () => {
  const legacyOnly = {
    HABITAT_ENVIRONMENT: '',
    HABITAT_DIAGNOSTIC_D1_DATABASE_ID: '',
    HABITAT_DIAGNOSTIC_D1_API_TOKEN: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    DIAGNOSTIC_OPERATOR_TOKEN: '',
    HABITAT_DIAGNOSTIC_PUBLIC_URL: '',
    HABITAT_D1_DATABASE_ID: '0fdf1ac9-65a3-4e83-8042-f3fa52282068',
    HABITAT_D1_API_TOKEN: 'legacy-staging-secret-value-1234567890',
    HABITAT_AX_BRIDGE_TOKEN: 'legacy-ax-bridge-secret-value-1234567890',
    HABITAT_OWNER_DEVICE_IDS: 'owner-phone-id',
    RENDER_EXTERNAL_URL: 'https://habitat-staging-e3ie.onrender.com'
  };
  assert.throws(() => loadDiagnosticConfig(legacyOnly), (error) => {
    assert.equal(error.code, 'missing_environment');
    assert.equal(error.message.includes('legacy-staging-secret'), false);
    assert.equal(error.message.includes('legacy-ax-bridge-secret'), false);
    return true;
  });

  const env = createFakeEnv({
    HABITAT_D1_DATABASE_ID: STAGING_D1,
    HABITAT_D1_API_TOKEN: 'legacy-staging-secret-value-1234567890',
    HABITAT_AX_BRIDGE_TOKEN: 'legacy-ax-bridge-secret-value-1234567890',
    HABITAT_OWNER_DEVICE_IDS: 'owner-phone-id'
  });
  const config = loadDiagnosticConfig(env);
  assert.notEqual(config.d1DatabaseId, STAGING_D1);
  assert.notEqual(config.d1ApiToken, env.HABITAT_D1_API_TOKEN);
  assert.equal(Object.hasOwn(config, 'axBridgeToken'), false);
  assert.equal(Object.hasOwn(config, 'ownerDeviceIds'), false);
  const text = JSON.stringify(redactConfig(config));
  assert.equal(text.includes('legacy-staging-secret'), false);
});

test('operator, D1, and account tokens must be well formed and namespace-separated', () => {
  expectRefused({ DIAGNOSTIC_OPERATOR_TOKEN: 'short' }, 'operator_token_invalid');
  expectRefused({ DIAGNOSTIC_OPERATOR_TOKEN: 'x'.repeat(20) + ' ' + 'x'.repeat(20) }, 'operator_token_invalid');
  expectRefused({ DIAGNOSTIC_OPERATOR_TOKEN: 'axdiag_' + 'a'.repeat(40) }, 'operator_token_namespace_conflict');
  expectRefused({ DIAGNOSTIC_OPERATOR_TOKEN: 'axg_' + 'a'.repeat(40) }, 'operator_token_namespace_conflict');
  expectRefused({ HABITAT_DIAGNOSTIC_D1_API_TOKEN: 'short' }, 'diagnostic_d1_api_token_invalid');
  expectRefused({ HABITAT_DIAGNOSTIC_D1_API_TOKEN: 'a'.repeat(15) + ' ' + 'a'.repeat(15) }, 'diagnostic_d1_api_token_invalid');
  expectRefused({ CLOUDFLARE_ACCOUNT_ID: 'xyz' }, 'cloudflare_account_id_invalid');
  expectRefused({ CLOUDFLARE_ACCOUNT_ID: '' }, 'missing_cloudflare_account_id');
});

test('public URL host must be diagnostic https without production/staging hosts', () => {
  expectRefused({ HABITAT_DIAGNOSTIC_PUBLIC_URL: '' }, 'missing_public_url');
  expectRefused({ HABITAT_DIAGNOSTIC_PUBLIC_URL: 'http://habitat-diagnostic-x.onrender.com' }, 'public_url_requires_https');
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-1-szzd.onrender.com' },
    'production_host_forbidden'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-staging-e3ie.onrender.com' },
    'staging_host_forbidden'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-diagnostic-staging.onrender.com' },
    'unsafe_host_forbidden'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-other.onrender.com' },
    'unsafe_render_host'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://example.com' },
    'diagnostic_host_required'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-diagnostic-x.onrender.com/path' },
    'public_url_path_forbidden'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-diagnostic-x.onrender.com?x=1' },
    'public_url_query_forbidden'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://user:pass@habitat-diagnostic-x.onrender.com' },
    'public_url_userinfo_forbidden'
  );
  expectRefused(
    { HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-diagnostic-x.onrender.com:8443' },
    'public_url_port_forbidden'
  );
  const explicit443 = loadDiagnosticConfig(
    createFakeEnv({ HABITAT_DIAGNOSTIC_PUBLIC_URL: 'https://habitat-diagnostic-x.onrender.com:443' })
  );
  assert.equal(explicit443.publicUrl, 'https://habitat-diagnostic-x.onrender.com');
});

test('PORT validation accepts only integer ports', () => {
  expectRefused({ PORT: 'abc' }, 'port_invalid');
  expectRefused({ PORT: '70000' }, 'port_invalid');
  const config = loadDiagnosticConfig(createFakeEnv({ PORT: '8080' }));
  assert.equal(config.port, 8080);
});

test('server entrypoint refuses to start with missing config and prints no secrets', () => {
  const result = spawnSync(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH },
    encoding: 'utf8'
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DIAGNOSTIC_START_REFUSED missing_environment/);
  assert.equal(result.stdout, '');

  const legacy = spawnSync(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HABITAT_ENVIRONMENT: 'staging',
      HABITAT_D1_DATABASE_ID: STAGING_D1,
      HABITAT_D1_API_TOKEN: 'legacy-staging-secret-value-1234567890',
      HABITAT_AX_BRIDGE_TOKEN: 'legacy-ax-bridge-secret-value-1234567890'
    },
    encoding: 'utf8'
  });
  assert.equal(legacy.status, 1);
  assert.match(legacy.stderr, /DIAGNOSTIC_START_REFUSED environment_must_be_diagnostic_isolated/);
  assert.equal(legacy.stderr.includes('legacy-staging-secret'), false);
  assert.equal(legacy.stderr.includes('legacy-ax-bridge-secret'), false);
  assert.equal(legacy.stdout, '');
});

test('diagnostic Render blueprint is free, manual, and diagnostic-only', () => {
  const yaml = readFileSync(join(ROOT, '..', 'render.diagnostic.yaml'), 'utf8');
  assert.match(yaml, /^\s*name:\s*habitat-diagnostic\s*$/m);
  assert.match(yaml, /^\s*runtime:\s*node\s*$/m);
  assert.match(yaml, /^\s*plan:\s*free\s*$/m);
  assert.match(yaml, /^\s*autoDeploy:\s*false\s*$/m);
  assert.match(yaml, /^\s*healthCheckPath:\s*\/health\s*$/m);
  assert.match(yaml, /^\s*branch:\s*mission\/286-diagnostic-backend\s*$/m);
  assert.equal(/plan:\s*(starter|standard|pro|0\.5c|1c|2c)/.test(yaml), false);
  assert.equal(/autoDeploy:\s*(true|yes)/.test(yaml), false);
  for (const forbidden of [
    'HABITAT_D1_DATABASE_ID',
    'HABITAT_D1_API_TOKEN',
    'HABITAT_AX_BRIDGE_TOKEN',
    'HABITAT_OWNER_DEVICE_IDS',
    'habitat-staging',
    'habitat-1-szzd',
    'fromDatabase',
    'fromService',
    'fromGroup'
  ]) {
    assert.equal(yaml.includes(forbidden), false, 'blueprint must not include ' + forbidden);
  }
  const keys = [...yaml.matchAll(/^\s*-\s*key:\s*([A-Z0-9_]+)\s*$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(keys, [
    'CLOUDFLARE_ACCOUNT_ID',
    'DIAGNOSTIC_OPERATOR_TOKEN',
    'HABITAT_DIAGNOSTIC_D1_API_TOKEN',
    'HABITAT_DIAGNOSTIC_D1_DATABASE_ID',
    'HABITAT_DIAGNOSTIC_PUBLIC_URL',
    'HABITAT_ENVIRONMENT'
  ]);
  assert.match(yaml, /key:\s*HABITAT_ENVIRONMENT\s*\n\s*value:\s*diagnostic-isolated/);
  const secretBlocks = yaml.split(/\n\s*-\s*key:/).slice(2);
  for (const block of secretBlocks) assert.match(block, /sync:\s*false/);
});

test('synthetic random diagnostic D1 id passes config guard', () => {
  const id = randomUUID();
  const config = loadDiagnosticConfig(createFakeEnv({ HABITAT_DIAGNOSTIC_D1_DATABASE_ID: id }));
  assert.equal(config.d1DatabaseId, id);
});
