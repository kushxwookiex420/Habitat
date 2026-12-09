/**
 * Authentication for the `/content/*` surface.
 *
 * The content engine previously registered every route without a guard, so an anonymous caller could
 * enumerate jobs, create them and drive model/render stages on the production host. This module is the
 * single gate for that prefix: it is mounted before any content route is registered, so a new route
 * added later is protected by default instead of being forgotten.
 *
 * AUTH-001 changed one thing here. `/content/autonomous-run` used to be *exempt* from the guard, which
 * left a hole in a prefix-mounted guard and made the internal stage calls unauthenticated. It is no
 * longer exempt: the guard always runs, and the scheduled entry point accepts one additional,
 * narrowly scoped service identity (`HABITAT_AUTONOMOUS_SCHEDULER_TOKEN`) **for that exact path
 * only**. Every other path needs the content service token. The handler keeps its own scheduler-token
 * check as a second gate, so a leak of either credential alone is not enough.
 *
 * Rules:
 *   - fail closed: without `HABITAT_CONTENT_API_TOKEN` the content surface answers 503, never open;
 *   - constant-time comparison, and an empty supplied value never matches;
 *   - the token may arrive as `Authorization: Bearer <token>` or `x-habitat-content-token`;
 *   - a refusal writes no state and starts no stage.
 *
 * Nothing here reads or logs the token value.
 */

import crypto from "node:crypto";
import { AUTH_LEVELS, markAuth } from "./ax-route-policy.mjs";

export const CONTENT_TOKEN_ENV = "HABITAT_CONTENT_API_TOKEN";
export const CONTENT_TOKEN_HEADER = "x-habitat-content-token";
export const SCHEDULER_TOKEN_ENV = "HABITAT_AUTONOMOUS_SCHEDULER_TOKEN";
export const SCHEDULER_TOKEN_HEADER = "x-habitat-scheduler-token";
/** The one path a scheduler identity may reach. Not an exemption: a credential is still required. */
export const SCHEDULER_ALLOWED_PATH = "/autonomous-run";
/** Kept for callers that imported the old constant. The list is empty by design now. */
export const CONTENT_EXEMPT_PATHS = Object.freeze([]);

function safeEqual(supplied, expected) {
  const left = Buffer.from(String(supplied || ""));
  const right = Buffer.from(String(expected || ""));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function suppliedContentToken(req) {
  const header = String(req.get?.("authorization") || req.headers?.authorization || "");
  if (header.startsWith("Bearer ")) {
    const bearer = header.slice(7).trim();
    if (bearer) return bearer;
  }
  return String(req.get?.(CONTENT_TOKEN_HEADER) || req.headers?.[CONTENT_TOKEN_HEADER] || "").trim();
}

export function suppliedSchedulerToken(req) {
  return String(req.get?.(SCHEDULER_TOKEN_HEADER) || req.headers?.[SCHEDULER_TOKEN_HEADER] || "").trim();
}

/**
 * Mounted at `/content`, so `req.path` is relative to that prefix.
 * The scheduler identity is accepted only on `SCHEDULER_ALLOWED_PATH`.
 */
export function contentAuthGuard(req, res, next) {
  const expected = String(process.env[CONTENT_TOKEN_ENV] || "").trim();
  if (!expected) {
    return res.status(503).json({ ok: false, error: "content api token is not configured" });
  }

  const path = String(req.path || "");
  const schedulerToken = String(process.env[SCHEDULER_TOKEN_ENV] || "").trim();
  if (path === SCHEDULER_ALLOWED_PATH && schedulerToken && safeEqual(suppliedSchedulerToken(req), schedulerToken)) {
    req.contentActor = "service:scheduler";
    return next();
  }

  if (!safeEqual(suppliedContentToken(req), expected)) {
    return res.status(401).json({ ok: false, error: "unauthorized content api request" });
  }
  req.contentActor = "service:content";
  return next();
}

/** Mount the guard for the whole `/content` prefix. Safe to call from more than one registration. */
export function protectContentRoutes(app) {
  // Marked so the route-table verifier can prove the prefix guard is present. Every route registered
  // after this call is covered by it.
  // `internal`: this is a service-identity proof (content service token, or the narrow scheduler
  // identity on the one scheduled path). It satisfies every authenticated requirement and is the
  // exact proof `/content/autonomous-run` declares.
  markAuth(contentAuthGuard, AUTH_LEVELS.INTERNAL, "contentServiceToken");
  app.use("/content", contentAuthGuard);
  return {
    protected: true,
    exempt: [],
    tokenEnv: CONTENT_TOKEN_ENV,
    schedulerPath: SCHEDULER_ALLOWED_PATH,
    schedulerTokenEnv: SCHEDULER_TOKEN_ENV
  };
}
