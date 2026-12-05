/**
 * Authentication for the `/content/*` surface.
 *
 * The content engine previously registered every route without a guard, so an anonymous caller could
 * enumerate jobs, create them and drive model/render stages on the production host. This module is the
 * single gate for that prefix: it is mounted before any content route is registered, so a new route
 * added later is protected by default instead of being forgotten.
 *
 * Rules:
 *   - fail closed: without `HABITAT_CONTENT_API_TOKEN` every guarded route answers 503, never open;
 *   - constant-time comparison, and an empty supplied value never matches;
 *   - the token may arrive as `Authorization: Bearer <token>` or `x-habitat-content-token`;
 *   - `/content/autonomous-run` keeps its own, stronger scheduler-token check, so it is exempt here
 *     rather than being doubly gated with a different credential.
 *
 * Nothing here reads or logs the token value.
 */

import crypto from "node:crypto";

export const CONTENT_TOKEN_ENV = "HABITAT_CONTENT_API_TOKEN";
export const CONTENT_TOKEN_HEADER = "x-habitat-content-token";
export const CONTENT_EXEMPT_PATHS = Object.freeze(["/autonomous-run"]);

function safeEqual(supplied, expected) {
  const left = Buffer.from(String(supplied || ""));
  const right = Buffer.from(String(expected || ""));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function suppliedContentToken(req) {
  const header = String(req.get?.("authorization") || "");
  if (header.startsWith("Bearer ")) {
    const bearer = header.slice(7).trim();
    if (bearer) return bearer;
  }
  return String(req.get?.(CONTENT_TOKEN_HEADER) || "").trim();
}

export function contentAuthGuard(req, res, next) {
  // Mounted at `/content`, so `req.path` is relative to that prefix.
  if (CONTENT_EXEMPT_PATHS.includes(String(req.path || ""))) return next();

  const expected = String(process.env[CONTENT_TOKEN_ENV] || "").trim();
  if (!expected) {
    return res.status(503).json({ ok: false, error: "content api token is not configured" });
  }
  if (!safeEqual(suppliedContentToken(req), expected)) {
    return res.status(401).json({ ok: false, error: "unauthorized content api request" });
  }
  return next();
}

/** Mount the guard for the whole `/content` prefix. Safe to call from more than one registration. */
export function protectContentRoutes(app) {
  app.use("/content", contentAuthGuard);
  return { protected: true, exempt: [...CONTENT_EXEMPT_PATHS], tokenEnv: CONTENT_TOKEN_ENV };
}
