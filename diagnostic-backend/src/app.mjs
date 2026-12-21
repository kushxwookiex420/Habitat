// AX-M286 — isolated diagnostic HTTP application.
// Mounts ONLY the approved diagnostic routes. No production/staging module is
// imported, and no task/mission/worker/gateway capability exists here.
import {
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  COMMAND_ID_PATTERN,
  COMMAND_TTL_MS,
  DEVICE_TOKEN_TTL_MS,
  ENVIRONMENT,
  MAX_BODY_BYTES,
  PAIRING_TTL_MS,
  SERVICE_NAME,
  TOKEN_PATTERN,
  generateCommandId,
  generateDeviceToken,
  generatePairingCode,
  hashDeviceToken,
  hashPairingCode,
  isDiagnosticDeviceId,
  timingSafeEqualText,
  toIso
} from './policy.mjs';
import {
  ValidationError,
  isPlainObject,
  requireDiagnosticDeviceId,
  validateCommandEnqueueRequest,
  validateDevicePairRequest,
  validateHeartbeatRequest,
  validateOperatorPairingRequest,
  validateResultRequest,
  validateRevokeRequest
} from './validate.mjs';

export const ROUTES = Object.freeze([
  Object.freeze({ name: 'health', method: 'GET', pattern: /^\/health$/ }),
  Object.freeze({ name: 'pairing_issue', method: 'POST', pattern: /^\/diagnostic\/v1\/pairings$/ }),
  Object.freeze({ name: 'pair_exchange', method: 'POST', pattern: /^\/device\/pair$/ }),
  Object.freeze({ name: 'heartbeat', method: 'POST', pattern: /^\/device\/heartbeat$/ }),
  Object.freeze({ name: 'command_poll', method: 'GET', pattern: /^\/device\/commands\/next$/ }),
  Object.freeze({
    name: 'command_result',
    method: 'POST',
    pattern: /^\/device\/commands\/([^/]+)\/result$/
  }),
  Object.freeze({ name: 'command_queue', method: 'POST', pattern: /^\/diagnostic\/v1\/commands$/ }),
  Object.freeze({ name: 'revoke', method: 'POST', pattern: /^\/diagnostic\/v1\/revoke$/ })
]);

export function defaultLogger(entry) {
  try {
    process.stdout.write(JSON.stringify(entry) + '\n');
  } catch {
    // Logging must never break a request.
  }
}

function baseHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { ...baseHeaders(), ...extraHeaders });
  res.end(payload);
}

const ERROR_TEXT = Object.freeze({
  invalid_request: 'Invalid request.',
  invalid_device_id: 'Diagnostic device id is invalid.',
  invalid_owner_acknowledgement: 'Owner acknowledgement is invalid.',
  invalid_reset_flag: 'Reset flag is invalid.',
  reset_flag_invalid: 'Reset flag is not applicable to this device.',
  invalid_pairing_code: 'Pairing code format is invalid.',
  diagnostic_marker_required: 'Diagnostic marker is required.',
  diagnostic_command_not_allowed: 'Diagnostic command is not allowed.',
  payload_not_allowed: 'Command payload is not allowed.',
  invalid_result: 'Diagnostic result is invalid.',
  invalid_command_id: 'Diagnostic command id is invalid.',
  diagnostic_client_header_required: 'Diagnostic client header is required.',
  credential_class_forbidden: 'Credential class is not allowed for this route.',
  diagnostic_unauthorized: 'Diagnostic credential is invalid or expired.',
  operator_unauthorized: 'Operator authentication failed.',
  pairing_invalid: 'Pairing code is invalid or expired.',
  pairing_consumed: 'Pairing code was already used.',
  device_revoked: 'Diagnostic device is revoked.',
  device_not_found: 'Diagnostic device not found.',
  device_expired: 'Diagnostic device credential has expired.',
  command_pending: 'A diagnostic command is already pending for this device.',
  command_conflict: 'Diagnostic command state does not allow this result.',
  storage_unavailable: 'Diagnostic storage is unavailable.',
  unsupported_media_type: 'Content-Type must be application/json.',
  payload_too_large: 'Request body is too large.',
  not_found: 'Not found.',
  method_not_allowed: 'Method not allowed.',
  internal_error: 'Request failed.'
});

function fail(res, status, code, extraHeaders = {}) {
  sendJson(res, status, { ok: false, code, error: ERROR_TEXT[code] || 'Request rejected.' }, extraHeaders);
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function contentTypeIsJson(req) {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return false;
  if (raw.includes(',')) return false;
  return raw.split(';')[0].trim().toLowerCase() === 'application/json';
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large');
    chunks.push(chunk);
  }
  if (size === 0) throw new HttpError(400, 'invalid_request');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_request');
  }
  if (!isPlainObject(parsed)) throw new HttpError(400, 'invalid_request');
  return parsed;
}

function parseBearer(req) {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer ([A-Za-z0-9_\-+/=.]+)$/.exec(raw);
  return match ? match[1] : null;
}

function isOperatorRoute(name) {
  return name === 'pairing_issue' || name === 'command_queue' || name === 'revoke';
}

function isDeviceRoute(name) {
  return name === 'heartbeat' || name === 'command_poll' || name === 'command_result';
}

export function createDiagnosticApp({ config, repository, now = () => Date.now(), logger = defaultLogger }) {
  if (!config || !repository) throw new Error('config_and_repository_required');

  const log = (entry) => {
    try {
      logger(entry);
    } catch {
      // Ignore logger failures.
    }
  };

  const isoNow = () => toIso(now());

  async function auditStrict(category, outcome, deviceId, detail) {
    await repository.appendAudit({
      nowIso: isoNow(),
      category,
      deviceId: isDiagnosticDeviceId(deviceId) ? deviceId.toLowerCase() : null,
      outcome,
      detail: detail ?? {}
    });
  }

  async function auditBestEffort(category, outcome, deviceId, detail) {
    try {
      await auditStrict(category, outcome, deviceId, detail);
    } catch {
      log({ event: 'audit_write_failed', category, outcome });
    }
  }

  async function reject(res, status, code, { category, deviceId = null, detail = {}, extraHeaders = {} } = {}) {
    if (category) await auditBestEffort(category, 'denied', deviceId, { reason: code, ...detail });
    fail(res, status, code, extraHeaders);
    return { status, code };
  }

  function requireDiagnosticHeader(req) {
    const marker = req.headers[CLIENT_HEADER];
    return typeof marker === 'string' && marker === CLIENT_HEADER_VALUE;
  }

  async function authenticateOperator(req) {
    const token = parseBearer(req);
    if (!token) return { ok: false, status: 401, code: 'operator_unauthorized' };
    if (token.startsWith('axdiag_') || token.startsWith('axg_')) {
      return { ok: false, status: 403, code: 'credential_class_forbidden' };
    }
    if (!timingSafeEqualText(token, config.operatorToken)) {
      return { ok: false, status: 401, code: 'operator_unauthorized' };
    }
    return { ok: true };
  }

  async function authenticateDevice(req, deviceId, nowIso) {
    const token = parseBearer(req);
    if (!token) return { ok: false, status: 401, code: 'diagnostic_unauthorized' };
    if (!TOKEN_PATTERN.test(token)) {
      return { ok: false, status: 403, code: 'credential_class_forbidden' };
    }
    if (timingSafeEqualText(token, config.operatorToken)) {
      return { ok: false, status: 403, code: 'credential_class_forbidden' };
    }
    const result = await repository.authenticateDevice({
      deviceId,
      tokenHash: hashDeviceToken(token),
      nowIso
    });
    if (!result || result.ok !== true) {
      return { ok: false, status: 401, code: 'diagnostic_unauthorized' };
    }
    return { ok: true, device: result.device };
  }

  async function handleHealth(req, res) {
    if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', { Allow: 'GET' });
    try {
      await repository.ping();
    } catch {
      return fail(res, 503, 'storage_unavailable');
    }
    return sendJson(res, 200, { ok: true, service: SERVICE_NAME, environment: ENVIRONMENT });
  }

  async function handlePairingIssue(req, res) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    if (!contentTypeIsJson(req)) return fail(res, 415, 'unsupported_media_type');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof HttpError) return fail(res, error.status, error.code);
      throw error;
    }
    const auth = await authenticateOperator(req);
    if (!auth.ok) return reject(res, auth.status, auth.code, { category: 'auth_rejection' });
    let input;
    try {
      input = validateOperatorPairingRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, {
          category: 'request_rejected',
          detail: { reason: error.code }
        });
      }
      throw error;
    }
    const issuedAt = now();
    const expiresAt = toIso(issuedAt + PAIRING_TTL_MS);
    const code = generatePairingCode();
    const result = await repository.issuePairing({
      deviceId: input.deviceId,
      codeHash: hashPairingCode(code),
      nowIso: toIso(issuedAt),
      expiresAtIso: expiresAt,
      resetRevokedDevice: input.resetRevokedDevice
    });
    if (!result.ok) {
      if (result.reason === 'reset_not_applicable') {
        return reject(res, 400, 'reset_flag_invalid', {
          category: 'request_rejected',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      return reject(res, 409, 'device_revoked', {
        category: 'pairing_issue',
        deviceId: input.deviceId,
        detail: { reason: 'device_revoked' }
      });
    }
    await auditStrict('pairing_issue', 'ok', input.deviceId, { expiresAt });
    return sendJson(res, 201, {
      ok: true,
      pairing: { code, deviceId: input.deviceId, expiresAt, singleUse: true }
    });
  }

  async function handlePairExchange(req, res) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    if (!contentTypeIsJson(req)) return fail(res, 415, 'unsupported_media_type');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof HttpError) return fail(res, error.status, error.code);
      throw error;
    }
    let input;
    try {
      input = validateDevicePairRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, {
          category: 'request_rejected',
          detail: { reason: error.code }
        });
      }
      throw error;
    }
    const issuedAt = now();
    const token = generateDeviceToken();
    const result = await repository.exchangePairing({
      deviceId: input.deviceId,
      codeHash: hashPairingCode(input.code),
      tokenHash: hashDeviceToken(token),
      nowIso: toIso(issuedAt),
      expiresAtIso: toIso(issuedAt + DEVICE_TOKEN_TTL_MS)
    });
    if (!result.ok) {
      if (result.reason === 'pairing_consumed') {
        return reject(res, 409, 'pairing_consumed', {
          category: 'pair_exchange',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      if (result.reason === 'device_revoked') {
        return reject(res, 403, 'device_revoked', {
          category: 'pair_exchange',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      return reject(res, 401, 'pairing_invalid', {
        category: 'pair_exchange',
        deviceId: input.deviceId,
        detail: { reason: result.reason || 'pairing_invalid' }
      });
    }
    await auditStrict('pair_exchange', 'ok', input.deviceId, {});
    return sendJson(res, 200, {
      ok: true,
      diagnostic: true,
      deviceId: input.deviceId,
      device: { deviceId: input.deviceId, token }
    });
  }

  async function handleHeartbeat(req, res) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    if (!contentTypeIsJson(req)) return fail(res, 415, 'unsupported_media_type');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof HttpError) return fail(res, error.status, error.code);
      throw error;
    }
    let input;
    try {
      input = validateHeartbeatRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, {
          category: 'request_rejected',
          deviceId: isDiagnosticDeviceId(body?.deviceId) ? body.deviceId.toLowerCase() : null,
          detail: { reason: error.code }
        });
      }
      throw error;
    }
    const nowIso = isoNow();
    const auth = await authenticateDevice(req, input.deviceId, nowIso);
    if (!auth.ok) {
      return reject(res, auth.status, auth.code, {
        category: 'auth_rejection',
        deviceId: input.deviceId,
        detail: { reason: auth.code }
      });
    }
    const updated = await repository.recordHeartbeat({
      deviceId: input.deviceId,
      nowIso,
      detailsJson: JSON.stringify(input.details)
    });
    if (!updated) {
      return reject(res, 401, 'diagnostic_unauthorized', {
        category: 'auth_rejection',
        deviceId: input.deviceId,
        detail: { reason: 'not_active' }
      });
    }
    await auditStrict('heartbeat', 'ok', input.deviceId, {});
    return sendJson(res, 200, {
      ok: true,
      diagnostic: true,
      deviceId: input.deviceId,
      checkedAt: nowIso
    });
  }

  async function handleCommandPoll(req, res, url) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    const keys = [...url.searchParams.keys()];
    const values = url.searchParams.getAll('deviceId');
    if (keys.length !== 1 || keys[0] !== 'deviceId' || values.length !== 1) {
      return reject(res, 400, 'invalid_request', { category: 'request_rejected' });
    }
    let deviceId;
    try {
      deviceId = requireDiagnosticDeviceId(values[0]);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, { category: 'request_rejected' });
      }
      throw error;
    }
    const nowIso = isoNow();
    const auth = await authenticateDevice(req, deviceId, nowIso);
    if (!auth.ok) {
      return reject(res, auth.status, auth.code, {
        category: 'auth_rejection',
        deviceId,
        detail: { reason: auth.code }
      });
    }
    const claimed = await repository.claimNextCommand({ deviceId, nowIso });
    if (!claimed.ok) {
      return reject(res, 409, 'diagnostic_command_not_allowed', {
        category: 'command_claim',
        deviceId,
        detail: { reason: claimed.reason || 'stored_command_not_allowed', commandId: claimed.commandId }
      });
    }
    if (!claimed.command) {
      await auditStrict('command_claim', 'ok', deviceId, { delivered: false });
      return sendJson(res, 200, { ok: true, diagnostic: true, command: null });
    }
    let payload = null;
    try {
      payload = JSON.parse(claimed.command.payloadJson);
    } catch {
      payload = null;
    }
    if (!isPlainObject(payload) || Object.keys(payload).length !== 0) {
      await repository.cancelCommand({ deviceId, commandId: claimed.command.id, nowIso });
      return reject(res, 409, 'diagnostic_command_not_allowed', {
        category: 'command_claim',
        deviceId,
        detail: { reason: 'stored_payload_not_allowed', commandId: claimed.command.id }
      });
    }
    await auditStrict('command_claim', 'ok', deviceId, { commandId: claimed.command.id });
    return sendJson(res, 200, {
      ok: true,
      diagnostic: true,
      command: {
        id: claimed.command.id,
        type: 'diagnostic.ping',
        payload: {},
        expiresAt: claimed.command.expiresAt
      }
    });
  }

  async function handleCommandResult(req, res, commandIdRaw) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    if (!contentTypeIsJson(req)) return fail(res, 415, 'unsupported_media_type');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof HttpError) return fail(res, error.status, error.code);
      throw error;
    }
    if (typeof commandIdRaw !== 'string' || !COMMAND_ID_PATTERN.test(commandIdRaw)) {
      return reject(res, 400, 'invalid_command_id', { category: 'request_rejected' });
    }
    const commandId = commandIdRaw.toLowerCase();
    let input;
    try {
      input = validateResultRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, {
          category: 'request_rejected',
          deviceId: isDiagnosticDeviceId(body?.deviceId) ? body.deviceId.toLowerCase() : null,
          detail: { reason: error.code }
        });
      }
      throw error;
    }
    const nowIso = isoNow();
    const auth = await authenticateDevice(req, input.deviceId, nowIso);
    if (!auth.ok) {
      return reject(res, auth.status, auth.code, {
        category: 'auth_rejection',
        deviceId: input.deviceId,
        detail: { reason: auth.code }
      });
    }
    const recorded = await repository.recordCommandResult({
      deviceId: input.deviceId,
      commandId,
      ok: input.result.ok,
      resultJson: JSON.stringify(input.result),
      nowIso
    });
    if (!recorded.ok) {
      return reject(res, 409, 'command_conflict', {
        category: 'command_result',
        deviceId: input.deviceId,
        detail: { commandId, reason: recorded.reason || 'command_conflict' }
      });
    }
    await auditStrict('command_result', input.result.ok ? 'ok' : 'recorded_rejection', input.deviceId, {
      commandId,
      ok: input.result.ok
    });
    return sendJson(res, 200, { ok: true, diagnostic: true, status: recorded.status });
  }

  async function handleCommandQueue(req, res) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    if (!contentTypeIsJson(req)) return fail(res, 415, 'unsupported_media_type');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof HttpError) return fail(res, error.status, error.code);
      throw error;
    }
    const auth = await authenticateOperator(req);
    if (!auth.ok) return reject(res, auth.status, auth.code, { category: 'auth_rejection' });
    let input;
    try {
      input = validateCommandEnqueueRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, {
          category: 'request_rejected',
          deviceId: isDiagnosticDeviceId(body?.deviceId) ? body.deviceId.toLowerCase() : null,
          detail: { reason: error.code }
        });
      }
      throw error;
    }
    const queuedAt = now();
    const commandId = generateCommandId();
    const expiresAt = toIso(queuedAt + COMMAND_TTL_MS);
    const result = await repository.queueCommand({
      deviceId: input.deviceId,
      type: input.type,
      commandId,
      payloadJson: '{}',
      nowIso: toIso(queuedAt),
      expiresAtIso: expiresAt
    });
    if (!result.ok) {
      if (result.reason === 'device_not_found') {
        return reject(res, 404, 'device_not_found', {
          category: 'command_queue',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      if (result.reason === 'device_revoked') {
        return reject(res, 409, 'device_revoked', {
          category: 'command_queue',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      if (result.reason === 'device_expired') {
        return reject(res, 409, 'device_expired', {
          category: 'command_queue',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      if (result.reason === 'command_pending') {
        return reject(res, 409, 'command_pending', {
          category: 'command_queue',
          deviceId: input.deviceId,
          detail: { reason: result.reason }
        });
      }
      return reject(res, 400, 'diagnostic_command_not_allowed', {
        category: 'command_queue',
        deviceId: input.deviceId,
        detail: { reason: result.reason || 'command_not_allowed' }
      });
    }
    await auditStrict('command_queue', 'ok', input.deviceId, { commandId, type: input.type });
    return sendJson(res, 202, {
      ok: true,
      diagnostic: true,
      command: { id: commandId, type: 'diagnostic.ping', status: 'queued', expiresAt }
    });
  }

  async function handleRevoke(req, res) {
    if (!requireDiagnosticHeader(req)) {
      return fail(res, 403, 'diagnostic_client_header_required');
    }
    if (!contentTypeIsJson(req)) return fail(res, 415, 'unsupported_media_type');
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof HttpError) return fail(res, error.status, error.code);
      throw error;
    }
    const auth = await authenticateOperator(req);
    if (!auth.ok) return reject(res, auth.status, auth.code, { category: 'auth_rejection' });
    let input;
    try {
      input = validateRevokeRequest(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reject(res, 400, error.code, {
          category: 'request_rejected',
          deviceId: isDiagnosticDeviceId(body?.deviceId) ? body.deviceId.toLowerCase() : null,
          detail: { reason: error.code }
        });
      }
      throw error;
    }
    const result = await repository.revokeDevice({ deviceId: input.deviceId, nowIso: isoNow() });
    if (!result.ok) {
      return reject(res, 404, 'device_not_found', {
        category: 'revoke',
        deviceId: input.deviceId,
        detail: { reason: result.reason || 'device_not_found' }
      });
    }
    await auditStrict('revoke', 'ok', input.deviceId, {});
    return sendJson(res, 200, { ok: true, diagnostic: true, revoked: true });
  }

  async function handler(req, res) {
    let route = null;
    let match = null;
    let pathname = '';
    try {
      const url = new URL(req.url || '/', 'http://diagnostic.invalid');
      pathname = url.pathname;
      let pathMatched = null;
      for (const candidate of ROUTES) {
        const result = candidate.pattern.exec(pathname);
        if (result) {
          if (!pathMatched) pathMatched = candidate;
          if (candidate.method === req.method) {
            route = candidate;
            match = result;
            break;
          }
        }
      }
      if (!route) {
        if (pathMatched) {
          log({ event: 'request', route: pathMatched.name, method: req.method, status: 405 });
          return fail(res, 405, 'method_not_allowed', { Allow: pathMatched.method });
        }
        log({ event: 'request', route: 'not_found', method: req.method, status: 404 });
        return fail(res, 404, 'not_found');
      }
      if (route.name !== 'command_poll' && url.search) {
        log({ event: 'request', route: route.name, method: req.method, status: 400 });
        return fail(res, 400, 'invalid_request');
      }
      let result;
      if (route.name === 'health') result = await handleHealth(req, res);
      else if (route.name === 'pairing_issue') result = await handlePairingIssue(req, res);
      else if (route.name === 'pair_exchange') result = await handlePairExchange(req, res);
      else if (route.name === 'heartbeat') result = await handleHeartbeat(req, res);
      else if (route.name === 'command_poll') result = await handleCommandPoll(req, res, url);
      else if (route.name === 'command_result') result = await handleCommandResult(req, res, match[1]);
      else if (route.name === 'command_queue') result = await handleCommandQueue(req, res);
      else if (route.name === 'revoke') result = await handleRevoke(req, res);
      const status = result?.status ?? res.statusCode;
      log({ event: 'request', route: route.name, method: req.method, status });
      return undefined;
    } catch (error) {
      if (error instanceof ValidationError) {
        log({ event: 'request', route: route?.name || 'unknown', method: req.method, status: 400, code: error.code });
        if (!res.headersSent) fail(res, 400, error.code);
        return undefined;
      }
      const code = error?.code || error?.name || 'error';
      log({
        event: 'request_error',
        route: route?.name || 'unknown',
        method: req.method,
        status: 503,
        code: typeof code === 'string' ? code.slice(0, 64) : 'error'
      });
      if (!res.headersSent) {
        // Storage/provider failures fail closed. Unexpected errors use the same
        // generic storage response so no provider or secret detail is exposed.
        fail(res, 503, 'storage_unavailable');
      } else if (!res.writableEnded) {
        res.end();
      }
      return undefined;
    }
  }

  return {
    handler,
    routes: ROUTES,
    authenticateOperator,
    authenticateDevice,
    isOperatorRoute,
    isDeviceRoute
  };
}
