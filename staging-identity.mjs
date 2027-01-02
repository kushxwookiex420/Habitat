/**
 * Independently pinned staging identity.
 *
 * Mission 043 repair: staging harnesses must not prove isolation by comparing one environment
 * variable with another environment variable. The expected staging database, production guard
 * and Cloudflare account are pinned here to the independently established staging identity
 * (read-only deployment/D1 evidence recorded in AX_CONTINUITY.md and the staging workflow
 * policy). Every staging write, migration or diagnostic path validates its configured values
 * against these constants and refuses on any mismatch. The values are public identifiers, not
 * credentials; the D1 API token remains in the environment and is never returned or printed.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

export const STAGING_CLOUDFLARE_ACCOUNT_ID = "e43f2644d05e76ecbcf537d67480d607";
export const STAGING_D1_DATABASE_NAME = "ax-nexus-habitat-nonprod";
export const STAGING_D1_DATABASE_ID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
export const PRODUCTION_D1_DATABASE_ID = "3a906029-bc64-4e2a-b648-163e34a2d502";

export function normalizeCloudflareId(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function isValidCloudflareAccountId(value) {
  return ACCOUNT_ID.test(String(value ?? "").trim());
}

export function isValidD1DatabaseId(value) {
  return UUID.test(String(value ?? "").trim());
}

export function isPinnedStagingAccountId(value) {
  return normalizeCloudflareId(value) === STAGING_CLOUDFLARE_ACCOUNT_ID;
}

export function isPinnedStagingDatabaseId(value) {
  return normalizeCloudflareId(value) === STAGING_D1_DATABASE_ID;
}

export function isPinnedProductionDatabaseId(value) {
  return normalizeCloudflareId(value) === PRODUCTION_D1_DATABASE_ID;
}

/**
 * Validate a configured staging target against the independently pinned identity.
 *
 * Codes are stable and bounded. The returned object never contains a raw database id, account id
 * or token, so it is safe to log or include in evidence.
 */
export function validatePinnedStagingIdentity({ accountId, stagingId, productionId, token = null, requireToken = true } = {}) {
  const account = String(accountId ?? "").trim();
  const staging = String(stagingId ?? "").trim();
  const production = String(productionId ?? "").trim();

  if (!account) return { ok: false, code: "account_id_missing" };
  if (!ACCOUNT_ID.test(account)) return { ok: false, code: "account_id_malformed" };
  if (!isPinnedStagingAccountId(account)) return { ok: false, code: "account_id_not_pinned" };
  if (!staging) return { ok: false, code: "staging_id_missing" };
  if (!UUID.test(staging)) return { ok: false, code: "staging_id_malformed" };
  if (!production) return { ok: false, code: "production_id_missing" };
  if (!UUID.test(production)) return { ok: false, code: "production_id_malformed" };
  if (normalizeCloudflareId(staging) === normalizeCloudflareId(production)) {
    return { ok: false, code: "staging_is_production" };
  }
  if (!isPinnedProductionDatabaseId(production)) return { ok: false, code: "production_id_not_pinned" };
  if (!isPinnedStagingDatabaseId(staging)) return { ok: false, code: "staging_id_not_pinned" };
  if (requireToken && !String(token ?? "").trim()) return { ok: false, code: "token_missing" };
  return { ok: true, code: null };
}

export function pinnedIdentityFingerprint(databaseId) {
  // Non-reversible evidence marker. Kept here so all harnesses produce the same marker.
  const value = normalizeCloudflareId(databaseId);
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash * 31) + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
