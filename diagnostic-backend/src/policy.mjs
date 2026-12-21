// AX-M286 — diagnostic-only policy constants and helpers.
// No production/staging modules may be imported by this service.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const ENVIRONMENT = 'diagnostic-isolated';
export const SERVICE_NAME = 'habitat-diagnostic';
export const PACKAGE_NAME = 'com.habitat.axbridge.diag';
export const CLIENT_HEADER = 'x-habitat-diagnostic-client';
export const CLIENT_HEADER_VALUE = 'axbridge-diag';
export const OWNER_ACKNOWLEDGEMENT = 'diagnostic-only';

export const DEVICE_ID_PATTERN =
  /^android-diag-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TOKEN_PREFIX = 'axdiag_';
export const TOKEN_PATTERN = /^axdiag_[A-Za-z0-9_-]{43}$/;
export const GATEWAY_TOKEN_PREFIX = 'axg_';
export const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;
export const COMMAND_ID_PATTERN =
  /^dc_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The server-side command allowlist is a literal singleton. Do not extend it by
// copying or importing any generic device/staging allowlist.
export const ALLOWED_DIAGNOSTIC_COMMANDS = new Set(['diagnostic.ping']);

export const PRODUCTION_D1_ID = '3a906029-bc64-4e2a-b648-163e34a2d502';
export const STAGING_D1_ID = '0fdf1ac9-65a3-4e83-8042-f3fa52282068';
export const PRODUCTION_HOSTS = Object.freeze(['habitat-1-szzd.onrender.com']);
export const STAGING_HOSTS = Object.freeze(['habitat-staging-e3ie.onrender.com']);

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const COMMAND_TTL_MS = 5 * 60 * 1000;
export const MAX_BODY_BYTES = 32768;
export const MAX_AUDIT_DETAIL_CHARS = 1000;

export function isDiagnosticDeviceId(value) {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value);
}

export function isAllowedDiagnosticCommand(type) {
  return typeof type === 'string' && ALLOWED_DIAGNOSTIC_COMMANDS.has(type);
}

export function isForbiddenD1Id(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return clean === PRODUCTION_D1_ID || clean === STAGING_D1_ID;
}

export function hashDeviceToken(token) {
  return createHash('sha256').update('diagnostic-device-token-v1:' + token).digest('hex');
}

export function hashPairingCode(code) {
  return createHash('sha256').update('diagnostic-pairing-code-v1:' + code).digest('hex');
}

export function generateDeviceToken() {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export function generatePairingCode() {
  return randomBytes(32).toString('base64url');
}

export function generateCommandId() {
  return 'dc_' + randomUUID();
}

// Constant-time comparison for secrets of arbitrary length. Both inputs are
// hashed first so timingSafeEqual always receives equal-length buffers.
export function timingSafeEqualText(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function toIso(ms) {
  return new Date(ms).toISOString();
}
