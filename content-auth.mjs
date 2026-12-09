/**
 * Authentication for private Habitat API surfaces.
 *
 * The content engine and other resource-producing routes must never become public by omission.
 * A single guard is mounted before route registration; new routes under a protected prefix inherit it.
 *
 * Accepted identities:
 * - owner Ax bridge/command bearer or paired-device credential via the shared command authorizer;
 * - a scheduler-scoped credential for content generation and product research/rendering only;
 * - an optional dedicated content API token for server-to-server automation.
 *
 * Scheduler/content tokens cannot approve or publish. Publishing requires an owner or paired-device
 * credential and an explicit confirmation in the request body. Token values are never logged or returned.
 */
import crypto from "node:crypto";

export const CONTENT_TOKEN_ENV = "HABITAT_CONTENT_API_TOKEN";
export const CONTENT_TOKEN_HEADER = "x-habitat-content-token";
export const CONTENT_EXEMPT_PATHS = Object.freeze(["/autonomous-run"]);
const PUBLISH_ACTION = new RegExp("/(?:approve-publish|publish|upload-to-inbox|publish-result|publish-status|analytics)(?:/|$)");
const OWNER_ONLY_ACTION = new RegExp("/publisher/creator-info(?:/|$)");

function safeEqual(supplied, expected) {
  const left = Buffer.from(String(supplied || ""));
  const right = Buffer.from(String(expected || ""));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function suppliedContentToken(req) {
  const authorization = String(req.get?.("authorization") || "");
  if (authorization.startsWith("Bearer ")) {
    const bearer = authorization.slice(7).trim();
    if (bearer) return bearer;
  }
  return String(req.get?.(CONTENT_TOKEN_HEADER) || "").trim();
}

export function createPrivateApiGuard({
  env = process.env,
  authorize = null,
  allowScheduler = false,
  allowContentToken = false,
  exemptPaths = [],
  messageForRequest = null
} = {}) {
  return async function privateApiGuard(req, res, next) {
    const relativePath = String(req.path || "");
    if (exemptPaths.includes(relativePath)) return next();

    const fullPath = String(req.originalUrl || req.url || relativePath).split("?")[0];
    const publishAction = PUBLISH_ACTION.test(relativePath);
    const ownerOnlyAction = OWNER_ONLY_ACTION.test(relativePath);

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

    if (typeof authorize === "function") {
      try {
        const result = await authorize({
          headers: req.headers,
          message: typeof messageForRequest === "function"
            ? String(messageForRequest(req) || String(req.method || "GET").toUpperCase() + " " + fullPath)
            : String(req.method || "GET").toUpperCase() + " " + fullPath,
          method: req.method,
          path: fullPath,
          allowScheduler: allowScheduler === true
        });
        if (result?.ok === true) {
          if ((publishAction || ownerOnlyAction) && ["scheduler_token", "ax_command", "content_api_token"].includes(result.authorization)) {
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

export function contentAuthGuard(req, res, next) {
  return createPrivateApiGuard({
    allowContentToken: true,
    exemptPaths: [...CONTENT_EXEMPT_PATHS]
  })(req, res, next);
}

/** Mount the guard for the whole /content prefix before any content or publisher route is registered. */
export function protectContentRoutes(app, options = {}) {
  app.use("/content", createPrivateApiGuard({
    ...options,
    allowScheduler: true,
    allowContentToken: true,
    exemptPaths: [...CONTENT_EXEMPT_PATHS]
  }));
  return { protected: true, exempt: [...CONTENT_EXEMPT_PATHS], tokenEnv: CONTENT_TOKEN_ENV };
}

/** Mount a shared authorization boundary before registering a private route family. */
export function protectApiRoutes(app, prefix, options = {}) {
  app.use(prefix, createPrivateApiGuard(options));
  return { protected: true, prefix, allowScheduler: options.allowScheduler === true };
}
