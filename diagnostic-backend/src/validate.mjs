// AX-M286 — strict request validation for the diagnostic-only contract.
// All validators reject unknown keys and fail closed with a stable code.
import {
  ALLOWED_DIAGNOSTIC_COMMANDS,
  OWNER_ACKNOWLEDGEMENT,
  PACKAGE_NAME,
  PAIRING_CODE_PATTERN,
  isDiagnosticDeviceId
} from './policy.mjs';

export class ValidationError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ValidationError';
    this.code = code;
  }
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(code) {
  throw new ValidationError(code);
}

function requireObject(value) {
  if (!isPlainObject(value)) fail('invalid_request');
  return value;
}

function requireExactKeys(obj, allowed, required = allowed) {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!allowed.includes(key)) fail('invalid_request');
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) fail('invalid_request');
  }
}

function requireBoundedString(value, min, max) {
  if (typeof value !== 'string' || value.length < min || value.length > max) fail('invalid_request');
  return value;
}

export function requireDiagnosticDeviceId(value) {
  if (!isDiagnosticDeviceId(value)) fail('invalid_device_id');
  return value.toLowerCase();
}

function requireAcknowledgement(obj) {
  if (obj.ownerAcknowledgement !== OWNER_ACKNOWLEDGEMENT) fail('invalid_owner_acknowledgement');
}

export function validateOperatorPairingRequest(body) {
  requireObject(body);
  requireExactKeys(body, ['deviceId', 'ownerAcknowledgement', 'resetRevokedDevice'], [
    'deviceId',
    'ownerAcknowledgement'
  ]);
  const deviceId = requireDiagnosticDeviceId(body.deviceId);
  requireAcknowledgement(body);
  let resetRevokedDevice = false;
  if (Object.prototype.hasOwnProperty.call(body, 'resetRevokedDevice')) {
    if (typeof body.resetRevokedDevice !== 'boolean') fail('invalid_reset_flag');
    resetRevokedDevice = body.resetRevokedDevice;
  }
  return { deviceId, resetRevokedDevice };
}

export function validateDevicePairRequest(body) {
  requireObject(body);
  if (body.diagnostic !== true) fail('diagnostic_marker_required');
  requireExactKeys(body, ['deviceId', 'code', 'diagnostic']);
  const deviceId = requireDiagnosticDeviceId(body.deviceId);
  if (typeof body.code !== 'string' || !PAIRING_CODE_PATTERN.test(body.code)) {
    fail('invalid_pairing_code');
  }
  return { deviceId, code: body.code };
}

export function validateHeartbeatRequest(body) {
  requireObject(body);
  if (body.diagnostic !== true) fail('diagnostic_marker_required');
  requireExactKeys(body, ['deviceId', 'diagnostic', 'details']);
  const deviceId = requireDiagnosticDeviceId(body.deviceId);
  const details = requireObject(body.details);
  requireExactKeys(details, [
    'manufacturer',
    'model',
    'androidSdk',
    'androidRelease',
    'appVersion',
    'packageName',
    'diagnostic'
  ]);
  const cleaned = {
    manufacturer: requireBoundedString(details.manufacturer, 0, 100),
    model: requireBoundedString(details.model, 0, 100),
    androidSdk: details.androidSdk,
    androidRelease: requireBoundedString(details.androidRelease, 1, 100),
    appVersion: requireBoundedString(details.appVersion, 0, 100),
    packageName: details.packageName,
    diagnostic: details.diagnostic
  };
  if (!Number.isInteger(cleaned.androidSdk) || cleaned.androidSdk < 1 || cleaned.androidSdk > 100) {
    fail('invalid_request');
  }
  if (cleaned.packageName !== PACKAGE_NAME) fail('invalid_package');
  if (cleaned.diagnostic !== true) fail('diagnostic_marker_required');
  return { deviceId, details: cleaned };
}

export function validateCommandEnqueueRequest(body) {
  requireObject(body);
  requireExactKeys(
    body,
    ['deviceId', 'type', 'ownerAcknowledgement', 'payload'],
    ['deviceId', 'type', 'ownerAcknowledgement']
  );
  const deviceId = requireDiagnosticDeviceId(body.deviceId);
  requireAcknowledgement(body);
  if (typeof body.type !== 'string' || !ALLOWED_DIAGNOSTIC_COMMANDS.has(body.type)) {
    fail('diagnostic_command_not_allowed');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'payload')) {
    if (!isPlainObject(body.payload) || Object.keys(body.payload).length !== 0) {
      fail('payload_not_allowed');
    }
  }
  return { deviceId, type: body.type };
}

export function validateRevokeRequest(body) {
  requireObject(body);
  requireExactKeys(body, ['deviceId', 'ownerAcknowledgement']);
  const deviceId = requireDiagnosticDeviceId(body.deviceId);
  requireAcknowledgement(body);
  return { deviceId };
}

export function validateResultRequest(body) {
  requireObject(body);
  if (body.diagnostic !== true) fail('diagnostic_marker_required');
  requireExactKeys(body, ['deviceId', 'diagnostic', 'result']);
  const deviceId = requireDiagnosticDeviceId(body.deviceId);
  const result = requireObject(body.result);
  const resultKeys = Object.keys(result);
  for (const key of resultKeys) {
    if (!['ok', 'summary', 'details'].includes(key)) fail('invalid_result');
  }
  if (!Object.prototype.hasOwnProperty.call(result, 'ok') || typeof result.ok !== 'boolean') {
    fail('invalid_result');
  }
  missingCheck(result, 'summary');
  missingCheck(result, 'details');
  const summary = requireBoundedString(result.summary, 1, 500);
  const details = requireObject(result.details);
  if (result.ok === true) {
    requireExactKeys(details, ['diagnostic', 'package', 'appVersion']);
    if (details.diagnostic !== true) fail('invalid_result');
    if (details.package !== PACKAGE_NAME) fail('invalid_result');
    requireBoundedString(details.appVersion, 1, 100);
    return {
      deviceId,
      result: {
        ok: true,
        summary,
        details: {
          diagnostic: true,
          package: details.package,
          appVersion: details.appVersion
        }
      }
    };
  }
  requireExactKeys(details, ['diagnostic', 'type'], ['diagnostic']);
  if (details.diagnostic !== true) fail('invalid_result');
  const cleanedDetails = { diagnostic: true };
  if (Object.prototype.hasOwnProperty.call(details, 'type')) {
    cleanedDetails.type = requireBoundedString(details.type, 0, 64);
  }
  return { deviceId, result: { ok: false, summary, details: cleanedDetails } };
}

function missingCheck(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) fail('invalid_result');
}
