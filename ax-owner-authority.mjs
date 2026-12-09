import { timingSafeEqual } from "node:crypto";
import { AUTH_LEVELS, markAuth } from "./ax-route-policy.mjs";

/**
 * Credential verifiers for the surfaces that previously had none.
 *
 * Two distinct proofs are kept apart on purpose:
 *
 *   - a service/operator token authenticates the caller, and
 *   - a paired owner device proves the owner.
 *
 * A shared service token can never produce the second proof. That is the AUTH-001 rule for publish
 * approval and mission approval, and it is enforced here rather than in each handler.
 */

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function bearer(req) {
  const value = String(req?.headers?.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

function header(req, name) {
  const headers = req?.headers || {};
  return String(headers[name] ?? headers[name.toLowerCase()] ?? "").trim();
}

function ownerIdSet(values) {
  const set = new Set();
  for (const value of values) {
    for (const part of String(value || "").split(",")) {
      const id = part.trim();
      if (id) set.add(id);
    }
  }
  return set;
}

/**
 * `verifyDevice(deviceId, token)` must come from the device repository and return strictly `true`.
 * Without it, owner approval is unavailable (503), never open.
 */
export function createOwnerAuthority({ env = process.env, verifyDevice = null, now = () => Date.now(), log = console } = {}) {
  const owners = ownerIdSet([env.HABITAT_OWNER_DEVICE_ID, env.HABITAT_OWNER_DEVICE_IDS]);

  async function authorize(req) {
    const deviceId = header(req, "x-owner-device-id");
    const token = header(req, "x-owner-device-token");
    if (!owners.size) return { ok: false, status: 503, code: "owner_unconfigured" };
    if (typeof verifyDevice !== "function") return { ok: false, status: 503, code: "owner_verification_unavailable" };
    if (!deviceId || !token) return { ok: false, status: 401, code: "owner_required" };
    let valid = false;
    try {
      valid = (await verifyDevice(deviceId, token)) === true;
    } catch (error) {
      log?.error?.("OWNER_VERIFY_FAILED", String(error?.message || error).slice(0, 160));
      return { ok: false, status: 503, code: "owner_verification_unavailable" };
    }
    if (!valid) return { ok: false, status: 401, code: "owner_invalid" };
    if (!owners.has(deviceId)) return { ok: false, status: 403, code: "not_owner" };
    return { ok: true, actor: "owner:" + deviceId, deviceId, at: now() };
  }

  /**
   * Express middleware. Marked `owner` so the route table verifier can prove the chain contains an
   * owner proof, not merely a service token.
   */
  const requireOwner = markAuth(async function requireOwnerProof(req, res, next) {
    const decision = await authorize(req);
    if (!decision.ok) {
      return res.status(decision.status).json({ ok: false, code: decision.code, error: ownerError(decision.code) });
    }
    req.ownerDeviceId = decision.deviceId;
    req.ownerActor = decision.actor;
    return next();
  }, AUTH_LEVELS.OWNER, "requireOwnerProof");

  return Object.freeze({ authorize, requireOwner, owners: Object.freeze([...owners]) });
}

function ownerError(code) {
  if (code === "owner_unconfigured") {
    return "Owner approval is not configured on this service: set HABITAT_OWNER_DEVICE_IDS. No action was taken.";
  }
  if (code === "owner_verification_unavailable") {
    return "Owner device verification is unavailable. No action was taken.";
  }
  if (code === "owner_invalid") return "The owner device credential is not valid. No action was taken.";
  if (code === "not_owner") return "This device is not a configured owner and cannot perform this action.";
  return "A verified owner device is required for this action.";
}

/**
 * The two guards the NEXUS runtime needs, kept here so that module stays inside the read limit its
 * own adapter enforces (`repo.inspect` refuses a source file above 64 KiB). Both are marked at
 * registration time, so the route table can see them.
 *
 * `authorizeOwner` and `refuseDevice` are supplied by the caller because they already own the device
 * store and the refusal wording. `bearer`/`safeEqual` are identical in behaviour to the local
 * helpers the runtime used before, minus the duplication.
 */
export function createDeviceGuards({ authorizeOwner, refuseDevice, env = process.env } = {}) {
  if (typeof authorizeOwner !== "function" || typeof refuseDevice !== "function") {
    throw new TypeError("createDeviceGuards needs authorizeOwner and refuseDevice");
  }
  const requireOwnerIdentity = markAuth(async function ownerDeviceToken(req, res, next) {
    const owner = await authorizeOwner(req);
    if (!owner?.deviceId) return refuseDevice(res, owner?.reason);
    req.ownerIdentity = owner;
    req.ownerActor = "phone:" + owner.deviceId;
    return next();
  }, AUTH_LEVELS.AUTHENTICATED, "ownerDeviceToken");

  const requireBridgeToken = markAuth(function requireBridgeToken(req, res, next) {
    const token = String(env.HABITAT_AX_BRIDGE_TOKEN || "");
    if (!token) return res.status(503).json({ ok: false, error: "Ax bridge authentication is not configured on this process." });
    if (!safeEqual(bearer(req), token)) return res.status(401).json({ ok: false, error: "Ax bridge authentication required." });
    return next();
  }, AUTH_LEVELS.AUTHENTICATED, "requireBridgeToken");

  return Object.freeze({ requireOwnerIdentity, requireBridgeToken });
}

/**
 * Operator/service authentication for read-only surfaces that touch stored account credentials
 * (Shopify catalog, TikTok profile) and for the legacy model routes. Accepts the operator token or
 * the Ax bridge token. It never grants owner-level approval.
 */
export function createServiceAuthority({ env = process.env } = {}) {
  const operatorToken = String(env.HABITAT_OPERATOR_TOKEN || "").trim();
  const bridgeToken = String(env.HABITAT_AX_BRIDGE_TOKEN || "").trim();
  const commandToken = String(env.HABITAT_AX_COMMAND_TOKEN || "").trim();

  function authenticate(req) {
    const token = bearer(req) || header(req, "x-habitat-service-token");
    if (!token) return { ok: false, status: 401, code: "service_credential_required" };
    if (operatorToken && safeEqual(token, operatorToken)) return { ok: true, actor: "operator" };
    if (bridgeToken && safeEqual(token, bridgeToken)) return { ok: true, actor: "ax:bridge" };
    if (commandToken && safeEqual(token, commandToken)) return { ok: true, actor: "ax:command" };
    if (!operatorToken && !bridgeToken && !commandToken) {
      return { ok: false, status: 503, code: "service_auth_unconfigured" };
    }
    return { ok: false, status: 401, code: "service_credential_invalid" };
  }

  const requireService = markAuth(function requireServiceCredential(req, res, next) {
    const decision = authenticate(req);
    if (!decision.ok) {
      return res.status(decision.status).json({
        ok: false,
        code: decision.code,
        error: decision.code === "service_auth_unconfigured"
          ? "This surface is unavailable: set HABITAT_OPERATOR_TOKEN or HABITAT_AX_BRIDGE_TOKEN."
          : "A service or operator credential is required."
      });
    }
    req.habitatActor = decision.actor;
    return next();
  }, AUTH_LEVELS.AUTHENTICATED, "requireServiceCredential");

  return Object.freeze({ authenticate, requireService });
}
