// Central route authorization policy.
//
// AUTH-001 requires that every externally reachable route has an explicit classification and that
// unknown routes and missing credentials fail closed. This module owns that classification, marks
// the middleware that satisfies it, and verifies the real registration table before the process
// starts listening.
//
// The classification describes what the *middleware chain* proves:
//
//   public         no credential is needed, and the handler has no owner-level effect
//   authenticated  a verified non-owner credential is required (Ax service token, operator token,
//                  paired device, scoped gateway client, internal service identity)
//   owner          a verified owner device proof is required before the handler runs
//   internal       a dedicated service identity is required (AX_NEXUS_TOKEN, scheduler token)
//   disabled       registered only to fail closed; no credential can reach the handler
//
// Owner proofs that happen *inside* a handler (the command surface's authorizeOwnerAction) are
// declared with `ownerProof: "handler"` so the matrix stays honest without pretending middleware
// proves something it does not.

export const AUTH_LEVELS = Object.freeze({
  PUBLIC: "public",
  AUTHENTICATED: "authenticated",
  OWNER: "owner",
  INTERNAL: "internal",
  DISABLED: "disabled"
});

const MARK = Symbol.for("habitat.route.auth");

export function markAuth(handler, level, name) {
  if (typeof handler !== "function") throw new TypeError("markAuth needs a middleware function");
  if (!Object.values(AUTH_LEVELS).includes(level)) throw new TypeError("unknown auth level: " + level);
  Object.defineProperty(handler, MARK, {
    value: Object.freeze({ level, name: String(name || handler.name || "auth") }),
    enumerable: false,
    configurable: true
  });
  return handler;
}

export function authLevelOf(handler) {
  return handler && handler[MARK] ? handler[MARK].level : null;
}

export function authNameOf(handler) {
  return handler && handler[MARK] ? handler[MARK].name : null;
}

/** A route requirement is satisfied by its own marker, or by a stronger one. */
export function satisfies(provided, required) {
  if (required === AUTH_LEVELS.PUBLIC) return true;
  if (required === AUTH_LEVELS.AUTHENTICATED) {
    return provided === AUTH_LEVELS.AUTHENTICATED || provided === AUTH_LEVELS.OWNER || provided === AUTH_LEVELS.INTERNAL;
  }
  // owner and internal are exact: one kind of proof never substitutes for the other.
  return provided === required;
}

const SENSITIVE_SEGMENTS = ["/content", "/tasks", "/worker", "/orchestrate", "/system-check", "/shopify",
  "/product-demo", "/product-image-video", "/promotion", "/device", "/bridge/console", "/ax/", "/mcp"];

/**
 * The policy table. Specific entries come before general ones; the first match wins.
 * `ownerProof: "handler"` means the route's middleware only authenticates and the handler performs
 * the owner-device check itself.
 */
export const ROUTE_POLICIES = Object.freeze([
  // ---------------------------------------------------------------- public by design
  { method: "*", pattern: "/", level: "public", reason: "service banner" },
  { method: "GET", pattern: "/health", level: "public", reason: "readiness and non-sensitive deployment facts" },
  { method: "GET", pattern: "/brain/status", level: "public", reason: "provider presence booleans, no values" },
  { method: "GET", pattern: "/diagnostics/providers", level: "public", reason: "provider presence booleans, no call" },
  { method: "GET", pattern: "/capabilities", level: "public", reason: "read-only capability summary" },
  // These four are read-only, but server.mjs mounts a private guard on them. Classify them by what the
  // chain actually proves: calling them public would hide the mount from the matrix.
  { method: "GET", pattern: "/workers", level: "authenticated", reason: "worker inventory; private mount" },
  { method: "GET", pattern: "/workers/:id", level: "authenticated", reason: "worker detail; private mount" },
  { method: "GET", pattern: "/storage/check", level: "authenticated", reason: "storage health; private mount" },
  { method: "GET", pattern: "/system/status", level: "public", reason: "redacted status, names only (P3)" },
  { method: "GET", pattern: "/system/autonomy", level: "public", reason: "redacted autonomy reading (P3)" },
  { method: "GET", pattern: "/continuity", level: "public", reason: "committed checkpoint text (P3)" },
  { method: "GET", pattern: "/continuity/status", level: "public", reason: "checkpoint pointer" },
  { method: "GET", pattern: "/device/status", level: "authenticated", reason: "device presence; private mount" },
  { method: "GET", pattern: "/tiktok*.txt", level: "public", reason: "domain verification file" },
  { method: "GET", pattern: "/control", level: "public", reason: "console shell; data comes from authenticated routes" },
  { method: "GET", pattern: "/workspace", level: "public", reason: "public marketing page" },
  { method: "GET", pattern: "/features", level: "public", reason: "public marketing page" },
  { method: "GET", pattern: "/workflow", level: "public", reason: "public marketing page" },
  { method: "GET", pattern: "/demo", level: "public", reason: "public marketing page" },
  { method: "GET", pattern: "/terms", level: "public", reason: "public legal page" },
  { method: "GET", pattern: "/privacy", level: "public", reason: "public legal page" },
  { method: "GET", pattern: "/support", level: "public", reason: "public support page" },
  { method: "GET", pattern: "/ax/v1/chatgpt/openapi.json", level: "public", reason: "schema only, no secret" },
  { method: "GET", pattern: "/control/app.js", level: "public", reason: "console shell asset" },
  { method: "GET", pattern: "/ax/command/openapi.json", level: "public", reason: "schema only, no secret" },
  { method: "GET", pattern: "/ax/v1/openapi.json", level: "public", reason: "schema only, no secret" },
  { method: "GET", pattern: "/product-demo/status", level: "public", reason: "feature description only" },
  { method: "GET", pattern: "/product-demo/render/status", level: "public", reason: "toolchain check only" },
  { method: "GET", pattern: "/product-image-video/status", level: "public", reason: "toolchain check only" },
  { method: "GET", pattern: "/promotion/status", level: "public", reason: "feature description only" },
  { method: "GET", pattern: "/auth/tiktok/status", level: "public", reason: "presence booleans for the connect page" },
  { method: "GET", pattern: "/auth/shopify/status", level: "public", reason: "presence booleans for the connect page" },
  { method: "GET", pattern: "/auth/tiktok", level: "public", reason: "OAuth start; state is stored server-side" },
  { method: "GET", pattern: "/auth/shopify", level: "public", reason: "OAuth start; state is stored server-side" },
  { method: "GET", pattern: "/auth/tiktok/callback", level: "public", reason: "OAuth callback; state + cookie checked" },
  { method: "GET", pattern: "/auth/shopify/callback", level: "public", reason: "OAuth callback; HMAC + state checked" },
  { method: "GET", pattern: "/bridge/console", level: "public", reason: "console HTML shell, no data" },
  { method: "GET", pattern: "/bridge/console/session", level: "public", reason: "reports whether the caller is authenticated" },
  { method: "POST", pattern: "/bridge/console/login", level: "public", reason: "credential exchange" },
  { method: "POST", pattern: "/bridge/console/logout", level: "public", reason: "clears the caller's own cookie" },
  { method: "POST", pattern: "/device/pair", level: "public", reason: "one-time pairing code exchange" },
  { method: "POST", pattern: "/ax/v1/github/events", level: "public", reason: "authenticated by the GitHub HMAC, not a bearer" },

  // ---------------------------------------------------------------- internal service identities
  { method: "POST", pattern: "/content/autonomous-run", level: "internal", reason: "scheduler token or content service token" },
  { method: "*", pattern: "/ax/nexus/**", level: "internal", reason: "AX_NEXUS_TOKEN service identity" },

  // ---------------------------------------------------------------- owner-only effects
  { method: "POST", pattern: "/content/jobs/:id/approve-publish", level: "owner", reason: "irreversible publish approval" },
  { method: "POST", pattern: "/content/jobs/:id/publish", level: "owner", reason: "external publish" },
  { method: "POST", pattern: "/content/jobs/:id/upload-to-inbox", level: "owner", reason: "hands media to an external service" },

  // ---------------------------------------------------------------- authenticated surfaces
  { method: "*", pattern: "/content/**", level: "authenticated", reason: "content service token" },
  { method: "POST", pattern: "/backend-capability", level: "authenticated", reason: "reserved" },
  { method: "POST", pattern: "/chat", level: "authenticated", reason: "model + device effects; status branch stays public inside the handler" },
  { method: "*", pattern: "/tasks/**", level: "authenticated", reason: "task write and read" },
  { method: "GET", pattern: "/tasks", level: "authenticated", reason: "task read" },
  { method: "POST", pattern: "/tasks", level: "authenticated", reason: "task write" },
  { method: "POST", pattern: "/worker/claude", level: "authenticated", reason: "paid model call" },
  { method: "POST", pattern: "/orchestrate/dropilot", level: "authenticated", reason: "paid model calls" },
  { method: "POST", pattern: "/orchestrate/vicecity", level: "authenticated", reason: "paid model calls" },
  { method: "POST", pattern: "/system-check", level: "authenticated", reason: "model call and task write" },
  { method: "GET", pattern: "/diagnostics/provider", level: "authenticated", reason: "outbound provider call" },
  { method: "GET", pattern: "/shopify/products", level: "authenticated", reason: "store catalog with the stored token" },
  { method: "GET", pattern: "/shopify/audit", level: "authenticated", reason: "store-wide catalog audit" },
  { method: "GET", pattern: "/auth/tiktok/profile", level: "authenticated", reason: "outbound TikTok call with the owner token" },
  { method: "*", pattern: "/product-demo/**", level: "authenticated", reason: "outbound research, download and render" },
  { method: "*", pattern: "/product-image-video/**", level: "authenticated", reason: "download and render" },
  { method: "*", pattern: "/promotion/**", level: "authenticated", reason: "planning compute" },
  { method: "*", pattern: "/bridge/console/**", level: "authenticated", reason: "operator session or token" },
  { method: "*", pattern: "/device/habitat/**", level: "authenticated", reason: "paired device token" },
  { method: "*", pattern: "/device/commands/**", level: "authenticated", reason: "paired device token" },
  { method: "POST", pattern: "/device/screenshots", level: "authenticated", reason: "paired device token" },
  { method: "POST", pattern: "/device/heartbeat", level: "authenticated", reason: "paired device token" },
  { method: "POST", pattern: "/device/credential/verify", level: "authenticated", reason: "paired device token; staging-only read-only credential verification with per-client rate limit" },
  { method: "POST", pattern: "/device/gateway-client", level: "authenticated", reason: "paired device token; staging-only hash-only heartbeat client registration" },
  { method: "POST", pattern: "/device/gateway-client/revoke", level: "authenticated", reason: "paired device token; owner-controlled heartbeat client revocation" },
  { method: "*", pattern: "/device/command/**", level: "authenticated", reason: "owner device proof in the handler", ownerProof: "handler" },
  { method: "GET", pattern: "/nexus/runtime", level: "authenticated", reason: "Ax bridge token" },
  { method: "*", pattern: "/ax/device/**", level: "authenticated", reason: "Ax bridge token" },
  { method: "*", pattern: "/ax/missions/**", level: "authenticated", reason: "Ax service token" },
  // P1: a decision is an owner act. The command token is refused inside the handler and the device
  // is verified there, so the chain carries the service proof and the handler carries the owner one.
  { method: "POST", pattern: "/ax/missions/:id/approve", level: "owner", reason: "verified owner device; command token refused", ownerProof: "handler" },
  { method: "POST", pattern: "/ax/missions/:id/revoke", level: "owner", reason: "verified owner device; command token refused", ownerProof: "handler" },
  { method: "POST", pattern: "/ax/command/device/:deviceId/rotate", level: "owner", reason: "staging-only owner credential rotation; service auth plus device-bound owner attestation and durable nonce in the handler", ownerProof: "handler" },
  { method: "*", pattern: "/ax/command/**", level: "authenticated", reason: "Ax service token; owner-only actions verify the owner device in the handler", ownerProof: "handler" },
  { method: "*", pattern: "/ax/v1/**", level: "authenticated", reason: "scoped gateway client token" },
  { method: "POST", pattern: "/mcp", level: "authenticated", reason: "scoped gateway client token" }
]);

const TAIL = "\u0000TAIL\u0000";

function patternToRegex(pattern) {
  const escaped = String(pattern)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    // The tail marker must not be rewritten by the single-star pass that follows.
    .split("/**").join("/" + TAIL)
    .replace(/\*/g, "[^/]*")
    .split("/" + TAIL).join("(?:/.*)?")
    .replace(/:([A-Za-z0-9_]+)/g, "([^/]+)");
  return new RegExp("^" + escaped + "$");
}

const compiled = ROUTE_POLICIES.map((entry) => ({ ...entry, regex: patternToRegex(entry.pattern) }));

export function policyFor(method, path) {
  const upper = String(method || "GET").toUpperCase();
  const target = String(path || "/");
  // Most specific match wins, not first-listed. A prefix rule such as `/ax/missions/**` must never
  // shadow the exact owner rule for `/ax/missions/:id/approve`, whatever order they appear in.
  let best = null;
  let bestScore = -1;
  for (const entry of compiled) {
    if (entry.method !== "*" && entry.method !== upper) continue;
    if (!entry.regex.test(target)) continue;
    const score = (entry.method === upper ? 2000 : 0) + (entry.pattern.includes("**") ? 0 : 1000) + entry.pattern.length;
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

export function isSensitivePath(path) {
  const value = String(path || "");
  return SENSITIVE_SEGMENTS.some((segment) => value === segment || value.startsWith(segment + "/") || value.startsWith(segment));
}

/**
 * Record every registration the moment it happens. Express does not expose its layers in a stable
 * shape across major versions, and a table read after the fact cannot tell you which middleware was
 * present in front of which route. This wrapper answers that question exactly.
 */
export function instrumentApp(app) {
  if (app.__axRouteRecords) return app.__axRouteRecords;
  const records = [];
  Object.defineProperty(app, "__axRouteRecords", { value: records, enumerable: false });

  for (const method of ["get", "post", "put", "patch", "delete", "all"]) {
    if (typeof app[method] !== "function") continue;
    const original = app[method].bind(app);
    app[method] = (path, ...handlers) => {
      records.push({ index: records.length, method: method.toUpperCase(), path: String(path), handlers });
      return original(path, ...handlers);
    };
  }
  const originalUse = app.use.bind(app);
  app.use = (path, ...handlers) => {
    if (typeof path === "function") {
      records.push({ index: records.length, method: "USE", path: "/", handlers: [path, ...handlers] });
      return originalUse(path, ...handlers);
    }
    records.push({ index: records.length, method: "USE", path: String(path), handlers });
    return originalUse(path, ...handlers);
  };
  return records;
}

function isMountPrefix(mountPath, routePath) {
  if (!mountPath || mountPath === "/") return true;
  const prefix = String(mountPath).replace(/\/+$/, "");
  return routePath === prefix || routePath.startsWith(prefix + "/");
}

/**
 * Verify the recorded table against the policy. Returns every route with its effective proof and
 * every violation, so the caller can refuse to start instead of serving an unclassified route.
 */
export function verifyRouteTable(records) {
  const list = Array.isArray(records) ? records : [];
  const mounts = list.filter((record) => record.method === "USE");
  const routes = [];
  const violations = [];

  for (const record of list) {
    if (record.method === "USE") continue;
    const inherited = mounts
      .filter((mount) => mount.index < record.index && isMountPrefix(mount.path, record.path))
      .flatMap((mount) => mount.handlers);
    const chain = [...record.handlers, ...inherited];
    const levels = chain.map(authLevelOf).filter(Boolean);
    const policy = policyFor(record.method, record.path);
    const entry = {
      method: record.method,
      path: record.path,
      level: policy ? policy.level : null,
      reason: policy ? policy.reason : null,
      ownerProof: policy?.ownerProof || null,
      proof: levels.length ? levels[0] : null,
      mountedBy: mounts.filter((mount) => mount.index < record.index && isMountPrefix(mount.path, record.path) && mount.handlers.some(authLevelOf)).map((mount) => mount.path)
    };
    routes.push(entry);

    if (!policy) {
      violations.push({ code: "unclassified_route", method: entry.method, path: entry.path });
      continue;
    }
    // A public route needs no proof. Every other class must find one in its chain; an empty chain
    // is a refusal, never a silent pass.
    // A declared handler proof (`ownerProof: "handler"`) accepts an authenticated chain: the owner
    // device is checked inside the handler by `authorizeOwnerAction`, and the behavioral tests prove
    // it. It is never accepted for a class whose proof must be middleware (publish approval).
    const handlerProof = policy.ownerProof === "handler" && levels.includes(AUTH_LEVELS.AUTHENTICATED);
    const satisfied = policy.level === AUTH_LEVELS.PUBLIC || handlerProof || levels.some((level) => satisfies(level, policy.level));
    if (!satisfied) {
      violations.push({
        code: policy.level === "public" ? "unexpected" : "missing_authorization",
        method: entry.method,
        path: entry.path,
        required: policy.level,
        proof: levels.length ? levels : null
      });
    }
  }

  const sensitive = routes.filter((route) => isSensitivePath(route.path));
  const unprotected = sensitive.filter((route) => route.level === "public");
  return {
    ok: violations.length === 0,
    routes,
    sensitive,
    unprotected,
    violations,
    counts: routes.reduce((accumulator, route) => {
      const key = route.level || "unclassified";
      accumulator[key] = (accumulator[key] || 0) + 1;
      return accumulator;
    }, {})
  };
}

/** Required configuration NAMES (never values). Missing entries are a safe, explicit failure. */
export const AUTH_CONFIGURATION = Object.freeze([
  { name: "HABITAT_CONTENT_API_TOKEN", surface: "content", required: true },
  { name: "HABITAT_AUTONOMOUS_SCHEDULER_TOKEN", surface: "content-scheduler", required: true },
  { name: "HABITAT_AX_BRIDGE_TOKEN", surface: "ax-service", required: true },
  { name: "HABITAT_OWNER_DEVICE_IDS", surface: "owner-approval", required: true },
  { name: "HABITAT_OPERATOR_TOKEN", surface: "operator-console", required: false },
  { name: "AX_NEXUS_TOKEN", surface: "nexus-channel", required: false },
  { name: "AX_SCHEDULER_TOKEN", surface: "scheduler-tick, scheduler-status (read-only)", required: false }
]);

export function validateAuthConfiguration(env = process.env) {
  const present = [];
  const missing = [];
  for (const entry of AUTH_CONFIGURATION) {
    (String(env?.[entry.name] || "").trim() ? present : missing).push({ name: entry.name, surface: entry.surface, required: entry.required });
  }
  return {
    ok: missing.every((entry) => entry.required === false),
    requiredMissing: missing.filter((entry) => entry.required).map((entry) => entry.name),
    optionalMissing: missing.filter((entry) => !entry.required).map((entry) => entry.name),
    present: present.map((entry) => entry.name),
    missing: missing.map((entry) => entry.name)
  };
}
