/**
 * Authentication for private Habitat API surfaces.
 *
 * The content engine and other resource-producing routes must never become public by omission.
 * A single guard is mounted before route registration; new routes under a protected prefix inherit it.
 *
 * Accepted identities:
 * - owner Ax bridge bearer, paired-device credential or owner device proof via the shared command
 *   authorizer;
 * - a scheduler-scoped credential, honoured only where the mount allows it with
 *   `allowScheduler: true` (and, on `/content`, only on `SCHEDULER_ALLOWED_PATH`);
 * - an optional dedicated content API token for server-to-server automation.
 *
 * AUTH-001 changed two things here:
 *
 *   1. `/content/autonomous-run` used to be *exempt* from the guard, which left a hole in a
 *      prefix-mounted guard. Nothing is exempt now. The scheduler identity
 *      (`HABITAT_AUTONOMOUS_SCHEDULER_TOKEN`) authenticates generation, is refused on every owner
 *      action, and the autonomous-run handler keeps its own scheduler check as a second gate.
 *   2. A credential that is not the owner (scheduler, Ax command token, content API token) is refused
 *      by name on publishing and owner-only routes, even though it authenticates a caller.
 *
 * Rules:
 *   - fail closed: without `HABITAT_CONTENT_API_TOKEN` the content surface answers 503, never open;
 *   - constant-time comparison, and an empty supplied value never matches;
 *   - the token may arrive as `Authorization: Bearer <token>` or `x-habitat-content-token`;
 *   - a refusal writes no state and starts no stage;
 *   - token values are never logged or returned.
 */
import crypto from "node:crypto";
import { AUTH_LEVELS, markAuth } from "./ax-route-policy.mjs";

export const CONTENT_TOKEN_ENV = "HABITAT_CONTENT_API_TOKEN";
export const CONTENT_TOKEN_HEADER = "x-habitat-content-token";
export const SCHEDULER_TOKEN_ENV = "HABITAT_AUTONOMOUS_SCHEDULER_TOKEN";
export const SCHEDULER_TOKEN_HEADER = "x-habitat-scheduler-token";
/** The one `/content` path a scheduler identity may reach. Not an exemption: a credential is still required. */
export const SCHEDULER_ALLOWED_PATH = "/autonomous-run";
/** Kept for callers that imported the old constant. The list is empty by design: nothing is exempt. */
export const CONTENT_EXEMPT_PATHS = Object.freeze([]);

const PUBLISH_ACTION = new RegExp("/(?:approve-publish|publish|upload-to-inbox|publish-result|publish-status|analytics)(?:/|$)");
const OWNER_ONLY_ACTION = new RegExp("/publisher/creator-info(?:/|$)");
/** Authenticates a caller, but never enough to take an owner decision. */
const NON_OWNER_AUTHORIZATIONS = Object.freeze(["scheduler_token", "ax_command", "content_api_token"]);

function safeEqual(supplied, expected) {
  const left = Buffer.from(String(supplied || ""));
  const right = Buffer.from(String(expected || ""));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function suppliedContentToken(req) {
  const authorization = String(req.get?.("authorization") || req.headers?.authorization || "");
  if (authorization.startsWith("Bearer ")) {
    const bearer = authorization.slice(7).trim();
    if (bearer) return bearer;
  }
  return String(req.get?.(CONTENT_TOKEN_HEADER) || req.headers?.[CONTENT_TOKEN_HEADER] || "").trim();
}

export function suppliedSchedulerToken(req) {
  return String(req.get?.(SCHEDULER_TOKEN_HEADER) || req.headers?.[SCHEDULER_TOKEN_HEADER] || "").trim();
}

export function createPrivateApiGuard({
  env = process.env,
  authorize = null,
  allowScheduler = false,
  allowContentToken = false,
  exemptPaths = [],
  schedulerPaths = [],
  messageForRequest = null
} = {}) {
  return async function privateApiGuard(req, res, next) {
    const relativePath = String(req.path || "");
    if (exemptPaths.includes(relativePath)) return next();

    const fullPath = String(req.originalUrl || req.url || relativePath).split("?")[0];
    const publishAction = PUBLISH_ACTION.test(relativePath);
    const ownerOnlyAction = OWNER_ONLY_ACTION.test(relativePath);
    // A scheduler identity is honoured only where this mount permits it, and only on the listed
    // paths. An empty list means the whole mount (the research/render prefixes the scheduler drives).
    const schedulerHere = allowScheduler === true && (schedulerPaths.length === 0 || schedulerPaths.includes(relativePath));

    if (allowContentToken) {
      const expected = String(env?.[CONTENT_TOKEN_ENV] || "").trim();
      if (expected && safeEqual(suppliedContentToken(req), expected)) {
        if (publishAction || ownerOnlyAction) {
          return res.status(403).json({ ok: false, error: "owner or paired-device authorization is required" });
        }
        req.habitatAuthorization = { ok: true, actor: "content-api", authorization: "content_api_token" };
        return next();
      }
    }

    // The scheduler identity is a first-class credential of this guard, not an exemption: a mount that
    // allows it verifies the token itself, so scheduling keeps working when no command authorizer is
    // wired. It can never take an owner action.
    if (allowScheduler && schedulerHere) {
      const schedulerExpected = String(env?.[SCHEDULER_TOKEN_ENV] || "").trim();
      if (schedulerExpected && safeEqual(suppliedSchedulerToken(req), schedulerExpected)) {
        if (publishAction || ownerOnlyAction) {
          return res.status(403).json({ ok: false, error: "owner or paired-device authorization is required for this action" });
        }
        req.habitatAuthorization = { ok: true, actor: "scheduler", authorization: "scheduler_token" };
        return next();
      }
    }

    if (typeof authorize === "function") {
      try {
        const result = await authorize({
          headers: req.headers,
          message: typeof messageForRequest === "function"
            ? String(messageForRequest(req) || String(req.method || "GET").toUpperCase() + " " + fullPath)
            : String(req.method || "GET").toUpperCase() + " " + fullPath,
          method: req.method,
          path: fullPath,
          allowScheduler: schedulerHere
        });
        if (result?.ok === true) {
          if ((publishAction || ownerOnlyAction) && NON_OWNER_AUTHORIZATIONS.includes(result.authorization)) {
            return res.status(403).json({ ok: false, error: "owner or paired-device authorization is required for this action" });
          }
          req.habitatAuthorization = result;
          return next();
        }
        return res.status(401).json({
          ok: false,
          error: "owner, paired-device, or authorized scheduler credential required",
          code: result?.code || "unauthorized"
        });
      } catch (error) {
        return res.status(503).json({ ok: false, error: "authorization service unavailable" });
      }
    }

    const expected = allowContentToken ? String(env?.[CONTENT_TOKEN_ENV] || "").trim() : "";
    if (!expected) {
      return res.status(503).json({ ok: false, error: "private api authorization is not configured" });
    }
    return res.status(401).json({ ok: false, error: "unauthorized private api request" });
  };
}

export const contentAuthGuard = markAuth(function contentAuthGuard(req, res, next) {
  return createPrivateApiGuard({ allowContentToken: true })(req, res, next);
}, AUTH_LEVELS.INTERNAL, "contentServiceToken");

/**
 * Mount the guard for the whole `/content` prefix before any content or publisher route is
 * registered. Marked `internal`: it is a service-identity proof (content service token, or the narrow
 * scheduler identity on the one scheduled path), and it satisfies every authenticated requirement.
 */
export function protectContentRoutes(app, options = {}) {
  const guard = markAuth(createPrivateApiGuard({
    ...options,
    allowScheduler: true,
    allowContentToken: true,
    exemptPaths: [...CONTENT_EXEMPT_PATHS],
    // The scheduler identity drives generation (job creation and the stage calls) and is refused by
    // name on every owner action below. It is not a path exemption: the guard still runs everywhere.
    schedulerPaths: []
  }), AUTH_LEVELS.INTERNAL, "contentServiceToken");
  app.use("/content", guard);
  return {
    protected: true,
    exempt: [...CONTENT_EXEMPT_PATHS],
    tokenEnv: CONTENT_TOKEN_ENV,
    schedulerPath: SCHEDULER_ALLOWED_PATH,
    schedulerTokenEnv: SCHEDULER_TOKEN_ENV
  };
}

/**
 * Mount a shared authorization boundary before registering a private route family. Marked
 * `authenticated`: the caller is a known owner/paired-device/scheduler identity, but this mount
 * alone never proves an owner decision (publishing is refused on the action, not by the mount).
 */
export function protectApiRoutes(app, prefix, options = {}) {
  const guard = markAuth(createPrivateApiGuard(options), AUTH_LEVELS.AUTHENTICATED, "privateApiGuard");
  app.use(prefix, guard);
  return { protected: true, prefix, allowScheduler: options.allowScheduler === true };
}
