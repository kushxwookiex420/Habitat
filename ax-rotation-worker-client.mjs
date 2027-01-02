/**
 * Mission 065: Render-to-Worker client for the staging-only owner credential rotation Worker.
 *
 * The Render Node runtime has no Cloudflare D1 binding. This client calls the dedicated staging
 * Worker over HTTPS with a shared service token so the coupled device-token update and nonce
 * outcome transition run inside the Worker's documented env.DB.batch() transaction. It sends only
 * SHA-256 hex hashes and public identifiers, never the raw credential. It performs one attempt
 * (no automatic retry), follows no redirects, uses a bounded timeout and fails closed on every
 * unexpected response. Error messages and logs contain no URL token, credential or hash.
 */

export const OWNER_ROTATION_WORKER_NAME = "habitat-staging-owner-rotation";
export const OWNER_ROTATION_WORKER_TIMEOUT_MS = 10_000;
export const OWNER_ROTATION_WORKER_PATH = "/rotate";

const WORKER_ORIGIN = /^https:\/\/habitat-staging-owner-rotation\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROTATION_ID = /^rot_[A-Za-z0-9_-]{1,76}$/;

/** Returns the normalized pinned Worker origin, or null for any non-pinned/invalid URL. */
export function normalizeOwnerRotationWorkerUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 200) return null;
  const normalized = raw.replace(/\/+$/, "");
  if (!WORKER_ORIGIN.test(normalized)) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.origin !== normalized) return null;
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Creates a fail-closed client. Construction is safe when configuration is absent; rotate() throws
 * a generic error and performs no fetch. The shared token must be at least 32 characters.
 */
export function createOwnerRotationWorkerClient({
  url = process.env.HABITAT_ROTATION_WORKER_URL,
  token = process.env.HABITAT_ROTATION_WORKER_TOKEN,
  fetchImpl = fetch,
  timeoutMs = OWNER_ROTATION_WORKER_TIMEOUT_MS
} = {}) {
  const origin = normalizeOwnerRotationWorkerUrl(url);
  const secret = String(token ?? "").trim();
  const safeTimeout = Math.max(100, Math.min(30_000, Number(timeoutMs) || OWNER_ROTATION_WORKER_TIMEOUT_MS));
  const configured = Boolean(origin && secret.length >= 32);

  async function rotate({ deviceId, previousTokenHash, nextTokenHash, rotationId, rotatedAt } = {}) {
    if (!configured) throw new Error("Owner credential rotation Worker is not configured.");
    if (
      !DEVICE_ID.test(String(deviceId ?? "")) ||
      !ROTATION_ID.test(String(rotationId ?? "")) ||
      !HEX64.test(String(previousTokenHash ?? "")) ||
      !HEX64.test(String(nextTokenHash ?? "")) ||
      previousTokenHash === nextTokenHash ||
      typeof rotatedAt !== "string" ||
      rotatedAt.length > 40 ||
      !Number.isFinite(Date.parse(rotatedAt))
    ) {
      throw new Error("Owner credential rotation Worker request is invalid.");
    }
    const endpoint = origin + OWNER_ROTATION_WORKER_PATH;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), safeTimeout);
    timer.unref?.();
    let response;
    let payload = null;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + secret,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ deviceId, previousTokenHash, nextTokenHash, rotationId, rotatedAt }),
        redirect: "error",
        signal: controller.signal
      });
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    } catch {
      throw new Error("Owner credential rotation Worker request failed.");
    } finally {
      clearTimeout(timer);
    }
    if (response?.ok === true && payload?.ok === true) return { ok: true };
    if (response?.status === 409 && payload?.ok === false && payload?.code === "rotation_conflict") {
      return { ok: false, code: "rotation_conflict" };
    }
    if (payload?.ok === false && payload?.code === "rotation_outcome_not_recorded") {
      return { ok: false, code: "rotation_outcome_not_recorded" };
    }
    throw new Error("Owner credential rotation Worker request failed.");
  }

  return Object.freeze({
    configured,
    origin: configured ? origin : null,
    rotate
  });
}
