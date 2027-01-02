import { createHash } from "node:crypto";

/**
 * Mission 056 ownership binding for the phone-owned heartbeat client.
 *
 * The existing gateway client schema has no owner column. Ownership is bound into the existing
 * primary key (`id`) as a domain-separated SHA-256 of the authenticated paired-device identity and
 * the credential hash:
 *
 *   id = "gw-" + hex(sha256("habitat-heartbeat-client-v1\0" + deviceId + "\0" + tokenHash))[0..12]
 *
 * The server derives and verifies this id from the paired-device identity that `requireDevice`
 * authenticated; a caller cannot choose another device's owner id, and the stored row keeps enough
 * information (`id` plus `token_hash`) to recompute and verify the owner on later requests.
 */

export const HEARTBEAT_CLIENT_ID_DOMAIN = "habitat-heartbeat-client-v1";

// Matches validDeviceId in device-command-bridge.mjs so the derivation input is unambiguous.
const OWNER_DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;
const CLIENT_ID_PATTERN = /^gw-[0-9a-f]{12}$/;

export function isValidHeartbeatOwnerDeviceId(value) {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= 128 && OWNER_DEVICE_ID_PATTERN.test(id);
}

export function heartbeatClientIdForDevice({ deviceId, tokenHash } = {}) {
  const owner = String(deviceId ?? "").trim();
  const hash = String(tokenHash ?? "");
  if (!isValidHeartbeatOwnerDeviceId(owner) || !TOKEN_HASH_PATTERN.test(hash)) return null;
  const digest = createHash("sha256")
    .update(HEARTBEAT_CLIENT_ID_DOMAIN + "\0" + owner + "\0" + hash, "utf8")
    .digest("hex");
  return "gw-" + digest.slice(0, 12);
}

/** Verify that a stored or submitted client id was derived from this device and its credential hash. */
export function heartbeatClientOwnedByDevice(client, deviceId) {
  if (!client || typeof client !== "object") return false;
  const id = String(client.id ?? "");
  const tokenHash = String(client.tokenHash ?? "");
  if (!CLIENT_ID_PATTERN.test(id) || !TOKEN_HASH_PATTERN.test(tokenHash)) return false;
  const expected = heartbeatClientIdForDevice({ deviceId, tokenHash });
  return Boolean(expected && expected === id);
}
