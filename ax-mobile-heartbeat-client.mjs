import { GATEWAY_SCOPES, validGatewayClientCredential } from "./ax-gateway.mjs";
import { PRODUCTION_D1_DATABASE_ID, declaredEnvironment } from "./staging-guard.mjs";
import {
  isPinnedProductionDatabaseId,
  isPinnedStagingAccountId,
  isPinnedStagingDatabaseId,
  validatePinnedStagingIdentity
} from "./staging-identity.mjs";

/**
 * Mission 055: phone-generated, hash-only registration of the single read-only heartbeat client.
 *
 * The phone keeps the raw `axg_<clientId>_<secret>` token and sends only the public client id and
 * SHA-256 hash of the secret. The server pins this fixed label and the single scope, stores only the
 * hash in the existing gateway client table, and returns metadata only. Nothing here returns or logs
 * the raw token or its hash.
 */

export const HEARTBEAT_READ_CLIENT_LABEL = "chatgpt-heartbeat-readonly";
export const HEARTBEAT_READ_CLIENT_SCOPE = "status:read";
export const HEARTBEAT_READ_CLIENT_SCOPES = Object.freeze([HEARTBEAT_READ_CLIENT_SCOPE]);

const REGISTRATION_FIELDS = new Set(["deviceId", "clientId", "tokenHash", "label", "scopes"]);
const REVOKE_FIELDS = new Set(["deviceId", "label"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameStringArray(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

/** Refuse any target that is not the independently pinned staging account and D1 database. */
export function validateHeartbeatStagingTarget(env = process.env) {
  const accountId = String(env?.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const databaseId = String(env?.HABITAT_D1_DATABASE_ID ?? "").trim();
  if (declaredEnvironment(env) !== "staging") return { ok: false, code: "staging_environment_required" };
  if (isPinnedProductionDatabaseId(databaseId)) return { ok: false, code: "production_database_refused" };
  if (!databaseId || !isPinnedStagingDatabaseId(databaseId)) return { ok: false, code: "staging_database_not_pinned" };
  if (!isPinnedStagingAccountId(accountId)) return { ok: false, code: "staging_account_not_pinned" };
  const pinned = validatePinnedStagingIdentity({
    accountId,
    stagingId: databaseId,
    productionId: PRODUCTION_D1_DATABASE_ID,
    requireToken: false
  });
  if (!pinned.ok) {
    return { ok: false, code: pinned.code === "staging_id_not_pinned" ? "staging_database_not_pinned" : pinned.code };
  }
  return { ok: true, code: null };
}

/**
 * Validate the exact registration payload. Only the fixed label and sole `status:read` scope are
 * accepted, and the credential shape uses the same gateway constants as `resolveClientToken`.
 */
export function validateHeartbeatRegistration(body) {
  if (!isPlainObject(body)) return { ok: false, code: "invalid_request" };
  if (Object.keys(body).some(key => !REGISTRATION_FIELDS.has(key))) return { ok: false, code: "unexpected_field" };
  if (!validGatewayClientCredential({ clientId: body.clientId, tokenHash: body.tokenHash })) {
    const clientShape = typeof body.clientId === "string" && /^gw-[0-9a-f]{12}$/.test(body.clientId);
    const hashShape = typeof body.tokenHash === "string" && /^[0-9a-f]{64}$/.test(body.tokenHash);
    if (!clientShape) return { ok: false, code: "invalid_client_id" };
    if (!hashShape) return { ok: false, code: "invalid_token_hash" };
    return { ok: false, code: "invalid_credential_format" };
  }
  if (body.label !== HEARTBEAT_READ_CLIENT_LABEL) return { ok: false, code: "label_not_permitted" };
  if (!Array.isArray(body.scopes) || !sameStringArray(body.scopes, HEARTBEAT_READ_CLIENT_SCOPES)) {
    return { ok: false, code: "scope_not_permitted" };
  }
  if (!GATEWAY_SCOPES.includes(HEARTBEAT_READ_CLIENT_SCOPE)) return { ok: false, code: "scope_not_permitted" };
  return {
    ok: true,
    clientId: body.clientId,
    tokenHash: body.tokenHash,
    label: HEARTBEAT_READ_CLIENT_LABEL,
    scopes: [...HEARTBEAT_READ_CLIENT_SCOPES]
  };
}

export function validateHeartbeatRevoke(body) {
  if (!isPlainObject(body)) return { ok: false, code: "invalid_request" };
  if (Object.keys(body).some(key => !REVOKE_FIELDS.has(key))) return { ok: false, code: "unexpected_field" };
  if (body.label !== HEARTBEAT_READ_CLIENT_LABEL) return { ok: false, code: "label_not_permitted" };
  return { ok: true, label: HEARTBEAT_READ_CLIENT_LABEL };
}

/** Metadata only: never include a token, token hash, or any field derived from the secret. */
export function publicHeartbeatClientMetadata(client) {
  if (!client) return null;
  const revoked = Boolean(client.revokedAt);
  return {
    id: client.id,
    label: client.label,
    scopes: Array.isArray(client.scopes) ? client.scopes.slice() : [],
    createdAt: client.createdAt || null,
    state: revoked ? "revoked" : "active",
    active: !revoked
  };
}

export async function registerHeartbeatClient({ gatewayRepository, body } = {}) {
  const validation = validateHeartbeatRegistration(body);
  if (!validation.ok) {
    return { ok: false, status: 400, code: validation.code, error: "Invalid heartbeat client registration." };
  }
  if (!gatewayRepository || typeof gatewayRepository.registerFixedClient !== "function" ||
      typeof gatewayRepository.appendAudit !== "function") {
    return { ok: false, status: 503, code: "gateway_registration_unavailable", error: "The staging gateway is not available." };
  }
  let result;
  try {
    result = await gatewayRepository.registerFixedClient({
      id: validation.clientId,
      label: validation.label,
      tokenHash: validation.tokenHash,
      scopes: validation.scopes
    });
  } catch {
    // Do not log an exception message: a storage error must not risk echoing input or a hash.
    return { ok: false, status: 503, code: "gateway_registration_unavailable", error: "Heartbeat client registration is temporarily unavailable." };
  }
  if (!result || result.ok !== true) {
    const code = result?.code === "client_revoked" ? "gateway_client_revoked" : "gateway_client_conflict";
    return { ok: false, status: 409, code, error: "A conflicting heartbeat client already exists." };
  }
  const created = result.created === true;
  try {
    await gatewayRepository.appendAudit({
      clientId: validation.clientId,
      method: "POST",
      path: "/device/gateway-client",
      status: created ? 201 : 200,
      outcome: created ? "created" : "idempotent",
      detail: {
        label: validation.label,
        scopes: [...validation.scopes],
        source: "paired-device"
      }
    });
  } catch {
    return { ok: false, status: 503, code: "gateway_registration_unavailable", error: "Heartbeat client registration is temporarily unavailable." };
  }
  return {
    ok: true,
    status: created ? 201 : 200,
    created,
    idempotent: !created,
    client: publicHeartbeatClientMetadata(result.client)
  };
}

export async function revokeHeartbeatClient({ gatewayRepository, body } = {}) {
  const validation = validateHeartbeatRevoke(body);
  if (!validation.ok) {
    return { ok: false, status: 400, code: validation.code, error: "Invalid heartbeat client revocation." };
  }
  if (!gatewayRepository || typeof gatewayRepository.getClientByLabel !== "function" ||
      typeof gatewayRepository.revokeClient !== "function") {
    return { ok: false, status: 503, code: "gateway_revocation_unavailable", error: "The staging gateway is not available." };
  }
  let client = null;
  try {
    client = await gatewayRepository.getClientByLabel(validation.label);
  } catch {
    return { ok: false, status: 503, code: "gateway_revocation_unavailable", error: "Heartbeat client revocation is temporarily unavailable." };
  }
  if (!client) {
    return { ok: true, status: 200, revoked: false, alreadyRevoked: false, absent: true, client: null };
  }
  if (client.revokedAt) {
    return { ok: true, status: 200, revoked: false, alreadyRevoked: true, absent: false, client: publicHeartbeatClientMetadata(client) };
  }
  let result;
  try {
    result = await gatewayRepository.revokeClient(client.id, { reason: "owner_replace_or_revoke" });
  } catch {
    return { ok: false, status: 503, code: "gateway_revocation_unavailable", error: "Heartbeat client revocation is temporarily unavailable." };
  }
  if (!result || result.ok !== true) {
    // A concurrent revoke makes the second call idempotent instead of an error.
    try {
      const reread = typeof gatewayRepository.getClient === "function" ? await gatewayRepository.getClient(client.id) : null;
      if (reread?.revokedAt) {
        return { ok: true, status: 200, revoked: false, alreadyRevoked: true, absent: false, client: publicHeartbeatClientMetadata(reread) };
      }
    } catch { /* fall through to the bounded conflict */ }
    return { ok: false, status: 409, code: "gateway_client_conflict", error: "Heartbeat client could not be revoked." };
  }
  let updated = null;
  try {
    updated = typeof gatewayRepository.getClient === "function" ? await gatewayRepository.getClient(client.id) : null;
  } catch { /* metadata falls back to the pre-revoke row with state revoked */ }
  const metadata = publicHeartbeatClientMetadata(updated || { ...client, revokedAt: new Date().toISOString() });
  return { ok: true, status: 200, revoked: true, alreadyRevoked: false, absent: false, client: metadata };
}
