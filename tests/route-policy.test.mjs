import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  AUTH_LEVELS,
  ROUTE_POLICIES,
  instrumentApp,
  markAuth,
  policyFor,
  validateAuthConfiguration,
  verifyRouteTable
} from "../ax-route-policy.mjs";
import { createOwnerAuthority, createServiceAuthority } from "../ax-owner-authority.mjs";
import { createModelGate } from "../ax-model-guard.mjs";

/**
 * AUTH-001 route inventory.
 *
 * The first test is the important one: it starts the real `server.mjs` in probe mode, which mounts
 * every router and then verifies its own route table before listening. It fails if a new sensitive
 * endpoint is registered without a classification or without the proof that class requires.
 *
 * The rest pin the verifier itself so a future weakening of the policy is caught here, not in
 * staging: an unclassified route, a sensitive route with no guard, and an owner route guarded by a
 * shared service token must all be reported as violations.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function runProbe() {
  const run = spawnSync(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "test", AX_ROUTE_POLICY_PROBE: "1", NEXUS_RUNTIME_ENABLED: "false" },
    encoding: "utf8",
    timeout: 180_000
  });
  const line = String(run.stdout || "").split("\n").find(entry => entry.startsWith("AUTH_ROUTE_POLICY_PROBE "));
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, report: line ? JSON.parse(line.slice("AUTH_ROUTE_POLICY_PROBE ".length)) : null };
}

test("the real server refuses to start when any registered route lacks its declared authorization", () => {
  const run = runProbe();
  assert.equal(run.status, 0, "probe exited non-zero\n" + String(run.stderr || "").slice(-4000) + "\n" + String(run.stdout || "").slice(-2000));
  assert.ok(run.report, "probe report missing");
  assert.equal(run.report.ok, true);
  assert.ok(run.report.routes.length > 200, "route inventory is suspiciously small: " + run.report.routes.length);

  const counts = run.report.counts;
  assert.ok(counts.authenticated > 0 && counts.public > 0 && counts.internal > 0 && counts.owner > 0, JSON.stringify(counts));

  for (const route of run.report.routes) {
    assert.ok(Object.values(AUTH_LEVELS).includes(route.level), "unknown level on " + route.method + " " + route.path);
    if (route.level === "public") continue;
    assert.ok(route.proof, "sensitive route without proof: " + route.method + " " + route.path);
    assert.ok(String(route.reason || "").length > 0, "sensitive route without a stated reason: " + route.method + " " + route.path);
  }

  // The P0/P1 surfaces must be present and must not be public.
  const required = [
    ["POST", "/content/jobs", "authenticated"],
    ["POST", "/content/autonomous-run", "internal"],
    ["POST", "/content/jobs/:id/approve-publish", "owner"],
    ["POST", "/content/jobs/:id/publish", "owner"],
    ["GET", "/tasks", "authenticated"],
    ["POST", "/tasks/:id/retry", "authenticated"],
    ["POST", "/tasks/:id/delegate", "authenticated"],
    ["POST", "/worker/claude", "authenticated"],
    ["POST", "/orchestrate/dropilot", "authenticated"],
    ["POST", "/orchestrate/vicecity", "authenticated"],
    ["POST", "/system-check", "authenticated"],
    ["POST", "/chat", "authenticated"],
    ["GET", "/shopify/products", "authenticated"],
    ["GET", "/auth/tiktok/profile", "authenticated"],
    ["POST", "/ax/missions/:missionId/approve", "owner"],
    ["POST", "/ax/missions/:missionId/revoke", "owner"]
  ];
  for (const [method, path, level] of required) {
    const route = run.report.routes.find(entry => entry.method === method && entry.path === path);
    assert.ok(route, "route missing from inventory: " + method + " " + path);
    assert.equal(route.level, level, method + " " + path + " classified as " + route.level);
  }
});

test("an unclassified route is a violation, not a default", () => {
  const app = express();
  instrumentApp(app);
  app.get("/admin/secrets", (req, res) => res.json({ ok: true }));
  const report = verifyRouteTable(app.__axRouteRecords);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some(item => item.code === "unclassified_route" && item.path === "/admin/secrets"));
});

test("a new sensitive route with no credential step is a violation", () => {
  const app = express();
  instrumentApp(app);
  // Inside a known sensitive prefix, but registered without a guard.
  app.post("/content/jobs/new-kind", (req, res) => res.json({ ok: true }));
  const report = verifyRouteTable(app.__axRouteRecords);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some(item => item.path === "/content/jobs/new-kind" && item.code === "missing_authorization"));
});

test("a public route needs no proof, and a proof may be stronger than the class asks", () => {
  const publicApp = express();
  instrumentApp(publicApp);
  publicApp.get("/health", (req, res) => res.json({ ok: true }));
  assert.equal(verifyRouteTable(publicApp.__axRouteRecords).ok, true);

  const strongApp = express();
  instrumentApp(strongApp);
  const ownerProof = createOwnerAuthority({ env: { HABITAT_OWNER_DEVICE_IDS: "a" }, verifyDevice: async () => true }).requireOwner;
  // An owner proof satisfies an authenticated requirement: stronger, never weaker.
  strongApp.get("/tasks", ownerProof, (req, res) => res.json({ ok: true }));
  assert.equal(verifyRouteTable(strongApp.__axRouteRecords).ok, true);
});

test("an owner action guarded only by a shared service token is refused", () => {
  const app = express();
  instrumentApp(app);
  const service = createServiceAuthority({ env: { HABITAT_OPERATOR_TOKEN: "shared-token-value" } }).requireService;
  app.post("/content/jobs/:id/publish", service, (req, res) => res.json({ ok: true }));
  const report = verifyRouteTable(app.__axRouteRecords);
  assert.equal(report.ok, false);
  const violation = report.violations.find(item => item.path === "/content/jobs/:id/publish");
  assert.ok(violation, "owner route guarded by a service token was accepted");
  assert.equal(violation.required, "owner");

  const fixed = express();
  instrumentApp(fixed);
  const owner = createOwnerAuthority({ env: { HABITAT_OWNER_DEVICE_IDS: "a" }, verifyDevice: async () => true }).requireOwner;
  fixed.post("/content/jobs/:id/publish", owner, (req, res) => res.json({ ok: true }));
  assert.equal(verifyRouteTable(fixed.__axRouteRecords).ok, true);
});

test("policy lookup is stable for the documented surfaces", () => {
  assert.equal(policyFor("POST", "/content/jobs").level, "authenticated");
  assert.equal(policyFor("POST", "/content/jobs/j1/publish").level, "owner");
  assert.equal(policyFor("POST", "/ax/missions/m1/approve").level, "owner");
  assert.equal(policyFor("GET", "/health").level, "public");
  assert.ok(ROUTE_POLICIES.length > 5);
});

test("missing configuration is reported by name only and never by value", () => {
  const report = validateAuthConfiguration({});
  assert.ok(report.requiredMissing.includes("HABITAT_OWNER_DEVICE_IDS"));
  assert.ok(report.requiredMissing.includes("HABITAT_CONTENT_API_TOKEN"));
  const serialized = JSON.stringify(report);
  assert.ok(!/secret|token_value|password/i.test(serialized), "configuration report leaked a value-like string");
  const complete = validateAuthConfiguration({
    HABITAT_CONTENT_API_TOKEN: "a", HABITAT_AUTONOMOUS_SCHEDULER_TOKEN: "b", HABITAT_AX_BRIDGE_TOKEN: "c", HABITAT_OWNER_DEVICE_IDS: "d"
  });
  assert.deepEqual(complete.requiredMissing, []);
});

test("the model gate refuses before work: concurrency, rate and daily budget are separate limits", async () => {
  const gate = createModelGate({ env: { AX_MODEL_MAX_CONCURRENT: "1", AX_MODEL_RATE_MAX: "2", AX_MODEL_RATE_WINDOW_MS: "60000", AX_MODEL_DAILY_BUDGET: "10" } });
  const held = gate.acquire({ actor: "a", route: "test" });
  assert.equal(held.ok, true);
  const concurrent = gate.acquire({ actor: "b", route: "test" });
  assert.equal(concurrent.ok, false);
  assert.equal(concurrent.code, "model_concurrency_limited");
  held.release();
  held.release(); // idempotent: a double release must not free a slot twice.

  // Concurrency is 1, so each slot must be released before the next request can take one. The third
  // request in the window is then refused by the rate limit, not by concurrency.
  const c1 = gate.acquire({ actor: "c" });
  assert.equal(c1.ok, true);
  c1.release();
  const c2 = gate.acquire({ actor: "c" });
  assert.equal(c2.ok, true);
  c2.release();
  const third = gate.acquire({ actor: "c" });
  assert.equal(third.ok, false);
  assert.equal(third.code, "model_rate_limited");

  const tiny = createModelGate({ env: { AX_MODEL_DAILY_BUDGET: "1" } });
  assert.equal(tiny.acquire({ actor: "d" }).ok, true);
  const spent = tiny.acquire({ actor: "d" });
  assert.equal(spent.ok, false);
  assert.equal(spent.code, "model_budget_exhausted");

  assert.equal(gate.status().scope, "process-local");
  await assert.rejects(gate.run({ actor: "e" }, async () => { throw new Error("provider down"); }), /provider down/);
  assert.equal(gate.status().inFlight, 0, "a thrown provider error must release the slot");
});

