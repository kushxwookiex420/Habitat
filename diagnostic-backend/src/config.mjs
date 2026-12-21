// AX-M286 — fail-closed diagnostic service configuration.
// Reads ONLY diagnostic-specific environment variable names. It never reads
// HABITAT_D1_DATABASE_ID, HABITAT_D1_API_TOKEN, HABITAT_AX_BRIDGE_TOKEN,
// HABITAT_OWNER_DEVICE_IDS, or any production/staging service URL.
import {
  ENVIRONMENT,
  PRODUCTION_D1_ID,
  PRODUCTION_HOSTS,
  STAGING_D1_ID,
  STAGING_HOSTS,
  TOKEN_PREFIX
} from './policy.mjs';

export const DIAGNOSTIC_ENV_NAMES = Object.freeze([
  'HABITAT_ENVIRONMENT',
  'HABITAT_DIAGNOSTIC_D1_DATABASE_ID',
  'HABITAT_DIAGNOSTIC_D1_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'DIAGNOSTIC_OPERATOR_TOKEN',
  'HABITAT_DIAGNOSTIC_PUBLIC_URL'
]);

export class DiagnosticConfigError extends Error {
  constructor(code) {
    super(code);
    this.name = 'DiagnosticConfigError';
    this.code = code;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/i;

function read(env, name) {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

function hasWhitespace(value) {
  return /\s/.test(value);
}

function validateHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new DiagnosticConfigError('public_url_invalid');
  if (PRODUCTION_HOSTS.includes(host)) throw new DiagnosticConfigError('production_host_forbidden');
  if (STAGING_HOSTS.includes(host)) throw new DiagnosticConfigError('staging_host_forbidden');
  if (host.includes('staging') || host.includes('prod')) {
    throw new DiagnosticConfigError('unsafe_host_forbidden');
  }
  if (host.endsWith('.onrender.com')) {
    if (!/^habitat-diagnostic(-[a-z0-9]+)*\.onrender\.com$/.test(host)) {
      throw new DiagnosticConfigError('unsafe_render_host');
    }
    return host;
  }
  if (!host.split('.').some((label) => label.includes('diagnostic'))) {
    throw new DiagnosticConfigError('diagnostic_host_required');
  }
  return host;
}

function validatePublicUrl(raw) {
  if (!raw) throw new DiagnosticConfigError('missing_public_url');
  if (hasWhitespace(raw)) throw new DiagnosticConfigError('public_url_invalid');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new DiagnosticConfigError('public_url_invalid');
  }
  if (url.protocol !== 'https:') throw new DiagnosticConfigError('public_url_requires_https');
  if (url.username || url.password) throw new DiagnosticConfigError('public_url_userinfo_forbidden');
  if (url.search || url.hash) throw new DiagnosticConfigError('public_url_query_forbidden');
  if (url.pathname && url.pathname !== '/') throw new DiagnosticConfigError('public_url_path_forbidden');
  if (url.port && url.port !== '443') throw new DiagnosticConfigError('public_url_port_forbidden');
  return 'https://' + validateHost(url.hostname);
}

export function loadDiagnosticConfig(env = process.env) {
  const environment = read(env, 'HABITAT_ENVIRONMENT');
  if (!environment) throw new DiagnosticConfigError('missing_environment');
  if (environment !== ENVIRONMENT) throw new DiagnosticConfigError('environment_must_be_diagnostic_isolated');

  const rawD1Id = read(env, 'HABITAT_DIAGNOSTIC_D1_DATABASE_ID');
  if (!rawD1Id) throw new DiagnosticConfigError('missing_diagnostic_d1_database_id');
  if (!UUID_PATTERN.test(rawD1Id)) throw new DiagnosticConfigError('diagnostic_d1_database_id_invalid');
  const d1DatabaseId = rawD1Id.toLowerCase();
  if (d1DatabaseId === PRODUCTION_D1_ID) throw new DiagnosticConfigError('production_d1_id_forbidden');
  if (d1DatabaseId === STAGING_D1_ID) throw new DiagnosticConfigError('staging_d1_id_forbidden');

  const cloudflareAccountId = read(env, 'CLOUDFLARE_ACCOUNT_ID').toLowerCase();
  if (!cloudflareAccountId) throw new DiagnosticConfigError('missing_cloudflare_account_id');
  if (!ACCOUNT_ID_PATTERN.test(cloudflareAccountId)) {
    throw new DiagnosticConfigError('cloudflare_account_id_invalid');
  }

  const d1ApiToken = read(env, 'HABITAT_DIAGNOSTIC_D1_API_TOKEN');
  if (!d1ApiToken) throw new DiagnosticConfigError('missing_diagnostic_d1_api_token');
  if (d1ApiToken.length < 20 || d1ApiToken.length > 512 || hasWhitespace(d1ApiToken)) {
    throw new DiagnosticConfigError('diagnostic_d1_api_token_invalid');
  }

  const operatorToken = read(env, 'DIAGNOSTIC_OPERATOR_TOKEN');
  if (!operatorToken) throw new DiagnosticConfigError('missing_operator_token');
  if (operatorToken.length < 32 || operatorToken.length > 512 || hasWhitespace(operatorToken)) {
    throw new DiagnosticConfigError('operator_token_invalid');
  }
  if (operatorToken.startsWith(TOKEN_PREFIX) || operatorToken.startsWith('axg_')) {
    throw new DiagnosticConfigError('operator_token_namespace_conflict');
  }

  const publicUrl = validatePublicUrl(read(env, 'HABITAT_DIAGNOSTIC_PUBLIC_URL'));

  let port = 10000;
  const rawPort = read(env, 'PORT');
  if (rawPort) {
    if (!/^[0-9]{1,5}$/.test(rawPort)) throw new DiagnosticConfigError('port_invalid');
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DiagnosticConfigError('port_invalid');
  }

  return Object.freeze({
    environment,
    d1DatabaseId,
    cloudflareAccountId,
    d1ApiToken,
    operatorToken,
    publicUrl,
    port
  });
}

// Safe non-secret summary for startup/diagnostics. Never includes tokens.
export function redactConfig(config) {
  return Object.freeze({
    environment: config.environment,
    publicUrl: config.publicUrl,
    port: config.port
  });
}
