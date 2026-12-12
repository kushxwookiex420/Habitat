#!/usr/bin/env node
/**
 * Read-only authenticated probe of the staging service.
 *
 * Purpose: turn "implemented" into "observed" for the control-center routes without sending a single
 * provider request or writing anything. Every call is a GET. The report records the HTTP status and a
 * shape summary (JSON key names and the `code` field), never a full body and never a credential, so
 * it is safe to attach to a public Actions run.
 *
 * Authentication is optional on purpose: the same script produces the signed-out boundary evidence
 * when no token is available, so a missing scope is reported as `401` rather than hidden.
 *
 * Usage: node scripts/staging-authenticated-probe.mjs [--json-out <path>]
 * Exit code 0 when every route answered with an expected status, 1 otherwise. A 401 is an expected,
 * reported result, not a crash.
 */

import { writeFileSync } from "node:fs";

const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
const BASE = String(process.env.STAGING_BASE_URL || process.env.HABITAT_BASE_URL || "https://" + STAGING_HOST)
  .trim()
  .replace(/\/$/, "");
const TOKEN = String(process.env.AX_TOKEN || "").trim();
const SESSION_ID = String(process.env.STAGING_SESSION_ID || "").trim();

let host = "";
try {
  host = new URL(BASE).hostname;
} catch {
  host = "";
}
if (host !== STAGING_HOST) {
  console.log(JSON.stringify({ ok: false, code: "not_staging", base: BASE }, null, 2));
  process.exit(1);
}

const ROUTES = [
  { path: "/health", expected: [200], auth: "none" },
  { path: "/diagnostics/providers", expected: [200], auth: "none" },
  { path: "/diagnostics/provider", expected: [200, 500], auth: "none", note: "no key => 500 before any provider call" },
  { path: "/ax/v1/status", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/cockpit", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/supervisor", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/supervisor/incidents", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/session", expected: [200, 400, 401], auth: "gateway" },
  { path: "/ax/v1/browser", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/browser/history", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/consults", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/vision", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/vision/demos", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/vision/health", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/opportunities", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/opportunities/summary", expected: [200, 401], auth: "gateway" },
  { path: "/ax/v1/workforce/health", expected: [200, 401], auth: "gateway" }
];

// A stable, small shape summary: key names for objects, length for arrays, the `code` field when set.
function shape(body) {
  if (body === null || body === undefined) return { type: "empty" };
  if (Array.isArray(body)) return { type: "array", length: body.length };
  if (typeof body !== "object") return { type: typeof body };
  const keys = Object.keys(body);
  const out = { type: "object", keys: keys.slice(0, 14), keyCount: keys.length };
  if (typeof body.code === "string") out.code = body.code;
  if (typeof body.ok === "boolean") out.ok = body.ok;
  if (typeof body.commit === "string") out.commit = body.commit;
  if (typeof body.version === "string") out.version = body.version;
  for (const counter of ["total", "count", "records", "items", "sessions", "incidents", "demos", "opportunities"]) {
    if (Array.isArray(body[counter])) out[counter + "Count"] = body[counter].length;
    else if (typeof body[counter] === "number") out[counter] = body[counter];
  }
  if (body.summary && typeof body.summary === "object" && !Array.isArray(body.summary)) {
    out.summaryKeys = Object.keys(body.summary).slice(0, 12);
  }
  return out;
}

async function probe(route) {
  const headers = { accept: "application/json" };
  if (TOKEN && route.auth === "gateway") headers.authorization = "Bearer " + TOKEN;
  const started = Date.now();
  let response;
  try {
    response = await fetch(BASE + route.path, { method: "GET", headers, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    return { path: route.path, status: null, error: String(error?.message || error).slice(0, 120) };
  }
  const text = await response.text().catch(() => "");
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text ? { nonJson: true } : null;
  }
  return {
    path: route.path,
    status: response.status,
    expected: route.expected,
    ok: route.expected.includes(response.status),
    ms: Date.now() - started,
    auth: route.auth,
    authAttempted: Boolean(TOKEN && route.auth === "gateway"),
    shape: shape(body),
    ...(route.note ? { note: route.note } : {})
  };
}

if (SESSION_ID && TOKEN) {
  ROUTES.push({ path: "/ax/v1/session?sessionId=" + encodeURIComponent(SESSION_ID), expected: [200, 401, 404], auth: "gateway" });
}

const results = [];
for (const route of ROUTES) {
  results.push(await probe(route));
}

const gateway = results.filter(r => r.auth === "gateway");
const authorised = gateway.filter(r => r.status === 200);
const unauthorised = gateway.filter(r => r.status === 401);
const failed = results.filter(r => r.ok === false);

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  base: BASE,
  host,
  tokenProvided: Boolean(TOKEN),
  readOnly: true,
  providerRequests: 0,
  routes: results,
  summary: {
    total: results.length,
    gatewayRoutes: gateway.length,
    authorised,
    unauthorised: unauthorised.length,
    failed: failed.length,
    failurePaths: failed.map(r => r.path),
    note: TOKEN
      ? "A 401 with a token present means the credential does not hold that gateway scope."
      : "No token supplied: every gateway route is expected to fail closed with 401."
  },
  ok: failed.length === 0
};

const jsonOut = process.argv.indexOf("--json-out");
const text = JSON.stringify(report, null, 2) + "\n";
if (jsonOut !== -1 && process.argv[jsonOut + 1]) writeFileSync(process.argv[jsonOut + 1], text);
process.stdout.write(text);
process.exitCode = report.ok ? 0 : 1;
