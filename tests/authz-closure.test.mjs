import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * AUTH-001 mounted-route evidence.
 *
 * These tests start the real `server.mjs` and speak HTTP to it. They are the proof that middleware
 * is *wired*, not merely present: a unit test on a guard object cannot show that a route reaches it.
 *
 * No D1 credentials are supplied, so any request that gets past authorization then fails closed at
 * storage (503). That difference is the assertion throughout: 401/403 means the gate refused,
 * 503 means the gate accepted and storage was unavailable, and a 2xx would be a security failure.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const CONTENT = "content_token_for_tests_only";
const SCHEDULER = "scheduler_token_for_tests_only";
const BRIDGE = "bridge_token_for_tests_only";
const COMMAND = "command_token_for_tests_only";
const OPERATOR = "operator_token_for_tests_only";
const OWNER_ID = "owner-1";
const OWNER_DEVICE = "owner_device_token_for_tests_only";
const PORT = 8181;
const BASE = "http://127.0.0.1:" + PORT;

const ENV = {
  PATH: process.env.PATH,
  NODE_ENV: "test",
  PORT: String(PORT),
  NEXUS_RUNTIME_ENABLED: "false",
  HABITAT_CONTENT_API_TOKEN: CONTENT,
  HABITAT_AUTONOMOUS_SCHEDULER_TOKEN: SCHEDULER,
  HABITAT_AX_BRIDGE_TOKEN: BRIDGE,
  HABITAT_AX_COMMAND_TOKEN: COMMAND,
  HABITAT_OPERATOR_TOKEN: OPERATOR,
  HABITAT_OWNER_DEVICE_IDS: OWNER_ID,
  AX_MODEL_MAX_CONCURRENT: "1",
  AX_MODEL_RATE_MAX: "100",
  AX_MODEL_DAILY_BUDGET: "1"
};

async function startServer() {
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, env: ENV, stdio: "ignore" });
  const deadline = Date.now() + 60_000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(BASE + "/health");
      if (response.ok) return child;
    } catch (error) {
      last = error;
    }
    if (child.exitCode !== null) throw new Error("server exited early with " + child.exitCode);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  try { child.kill("SIGKILL"); } catch {}
  throw new Error("server did not start: " + String(last?.message || last));
}

async function stopServer(child) {
  if (!child) return;
  await new Promise(resolve => {
    child.once("exit", resolve);
    try { child.kill("SIGTERM"); } catch { resolve(); }
    setTimeout(resolve, 5000).unref?.();
  });
}

async function call(method, path, { token = null, body = null, owner = false, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.authorization = "Bearer " + token;
  if (owner) {
    init.headers["x-owner-device-id"] = OWNER_ID;
    init.headers["x-owner-device-token"] = OWNER_DEVICE;
  }
  if (body !== null) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  } else if (method !== "GET" && method !== "HEAD") {
    init.headers["content-type"] = "application/json";
    init.body = "{}";
  }
  const response = await fetch(BASE + path, init);
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, json };
}

/** Read the real inventory the server itself verifies, so the sweep cannot drift from it. */
function inventory() {
  const run = spawnSync(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: { ...ENV, AX_ROUTE_POLICY_PROBE: "1" },
    encoding: "utf8",
    timeout: 180_000
  });
  const line = String(run.stdout || "").split("\n").find(entry => entry.startsWith("AUTH_ROUTE_POLICY_PROBE "));
  assert.ok(line, "probe report missing\n" + String(run.stderr || "").slice(-2000));
  return JSON.parse(line.slice("AUTH_ROUTE_POLICY_PROBE ".length)).routes;
}

function concrete(path) {
  return path.replace(/:[A-Za-z0-9_]+/g, "probe");
}

const P0_P1 = [
  ["POST", "/content/jobs"],
  ["POST", "/content/jobs/probe/approve-publish"],
  ["POST", "/content/jobs/probe/publish"],
  ["POST", "/content/autonomous-run"],
  ["GET", "/tasks"],
  ["POST", "/tasks"],
  ["POST", "/tasks/probe/retry"],
  ["POST", "/tasks/probe/delegate"],
  ["POST", "/worker/claude"],
  ["POST", "/orchestrate/dropilot"],
  ["POST", "/orchestrate/vicecity"],
  ["POST", "/system-check"],
  ["GET", "/shopify/products"],
  ["GET", "/auth/tiktok/profile"],
  ["POST", "/ax/missions/probe/approve"],
  ["POST", "/ax/missions/probe/revoke"]
];

test("AUTH-001: an anonymous caller is refused by every P0/P1 route on the mounted server", async (t) => {
  const child = await startServer();
  t.after(() => stopServer(child));

  for (const [method, path] of P0_P1) {
    const answer = await call(method, path);
    assert.equal(answer.status, 401, "anonymous " + method + " " + path + " returned " + answer.status);
    assert.equal(answer.json?.ok, false, method + " " + path + " did not report a refusal body");
  }

  // The inventory sweep: every registered sensitive route that is not public by design must refuse
  // an anonymous caller. A new sensitive route with no guard shows up here the day it is added.
  const sensitive = inventory().filter(route =>
    route.level !== "public" &&
    ["/content", "/tasks", "/shopify", "/auth/tiktok", "/worker", "/orchestrate", "/system-check",
      "/ax/missions", "/ax/command", "/product-demo", "/product-image-video", "/promotion",
      "/device", "/bridge/console"].some(prefix => route.path === prefix || route.path.startsWith(prefix + "/"))
  );
  assert.ok(sensitive.length > 20, "sweep found too few sensitive routes: " + sensitive.length);

  const failures = [];
  for (const route of sensitive) {
    const answer = await call(route.method, concrete(route.path));
    if (answer.status < 400) failures.push(route.method + " " + route.path + " -> " + answer.status);
  }
  assert.deepEqual(failures, [], "anonymous callers reached sensitive routes:\n" + failures.join("\n"));
});

test("AUTH-001: credentials are scoped and cannot be interchanged across surfaces", async (t) => {
  const child = await startServer();
  t.after(() => stopServer(child));

  // Wrong bearer on a content route.
  assert.equal((await call("POST", "/content/jobs", { token: "not-a-real-token" })).status, 401);

  // The shared content token creates jobs, but it is not the scheduler identity.
  const autonomous = await call("POST", "/content/autonomous-run", { token: CONTENT });
  assert.equal(autonomous.status, 401, "content token must not run the autonomous pipeline");

  // The scheduler credential is narrow: only the scheduled path accepts it.
  assert.equal((await call("POST", "/content/jobs", { token: SCHEDULER })).status, 401);

  // Owner-level publish approval is never granted by a shared content token.
  const publish = await call("POST", "/content/jobs/probe/approve-publish", { token: CONTENT, body: {} });
  assert.notEqual(publish.status, 200);
  assert.ok([401, 403, 503].includes(publish.status), "publish answered " + publish.status);

  // The command token can never act as the owner, even with a device header.
  const commandApprove = await call("POST", "/ax/missions/probe/approve", { token: COMMAND, owner: true, body: {} });
  assert.equal(commandApprove.status, 403, "command token must not approve a mission");
  assert.equal(commandApprove.json?.code, "command_token_cannot_approve");

  // The command bearer is an ingress credential, not a general private-API credential.
  // Each unrelated protected family must refuse it before the handler (401/403, never 503).
  const commandForbiddenSurfaces = [
    ["GET", "/tasks"],
    ["POST", "/tasks"],
    ["POST", "/worker/claude"],
    ["GET", "/workers"],
    ["GET", "/diagnostics/provider"],
    ["GET", "/shopify/products"],
    ["GET", "/auth/tiktok/profile"],
    ["POST", "/product-demo/research"],
    ["POST", "/promotion/plan"]
  ];
  for (const [method, path] of commandForbiddenSurfaces) {
    const answer = await call(method, path, { token: COMMAND, body: method === "GET" ? null : {} });
    assert.ok([401, 403].includes(answer.status),
      "command token reached unrelated protected surface " + method + " " + path + " with " + answer.status);
  }

  // A bridge token with a device header still needs the device to verify; storage is absent here, so
  // the outcome must be a refusal, never a decision.
  const bridgeApprove = await call("POST", "/ax/missions/probe/approve", { token: BRIDGE, owner: true, body: {} });
  assert.notEqual(bridgeApprove.status, 200, "an unverified device produced an approval");

  // Cross-identity: a device header without a credential is anonymous.
  const deviceOnly = await call("POST", "/tasks", { owner: true, body: { objective: "x" } });
  assert.equal(deviceOnly.status, 401);
});

test("AUTH-001: /chat authorizes before any effect, and the model budget refuses before work", async (t) => {
  let child = await startServer();
  t.after(() => stopServer(child));

  const anonymousCommand = await call("POST", "/chat", { body: { message: "ax: inspect the repository state" } });
  assert.equal(anonymousCommand.status, 401);
  assert.equal(anonymousCommand.json?.ok, false);
  assert.equal(anonymousCommand.json?.taskId, undefined, "a refused chat created a task");
  // The refusal comes from the prefix guard, before the handler: no command router ran at all.
  assert.match(String(anonymousCommand.json?.error || ""), /credential/i);

  // The consolidated stack closes the whole /chat surface. The Android bridge attaches its paired
  // device credential to every call, so the status reply stays reachable for the phone, not for the
  // public internet.
  const anonymousStatus = await call("POST", "/chat", { body: { message: "ask ax system status" } });
  assert.equal(anonymousStatus.status, 401, "anonymous status read from /chat must be refused");
  const authorizedStatus = await call("POST", "/chat", { token: BRIDGE, body: { message: "ask ax system status" } });
  assert.equal(authorizedStatus.status, 200);
  assert.equal(authorizedStatus.json?.deterministic, true);

  // Two model slots exist for the whole process. The first call may fail for lack of a provider or
  // of storage, but it must not be refused by the gate; the second must be refused by the budget.
  const first = await call("POST", "/worker/claude", { token: BRIDGE, body: { task: "noop" } });
  assert.notEqual(first.status, 429, "the first model call must not hit a limit");
  const second = await call("POST", "/worker/claude", { token: BRIDGE, body: { task: "noop" } });
  assert.equal(second.status, 429, "daily model budget was not enforced");
  assert.equal(second.json?.code, "model_budget_exhausted");
  assert.match(String(second.json?.error || ""), /No provider call was made/);

  // The content research stage calls a paid model too. It must take a slot from the same budget, so
  // with the budget spent it is refused before the provider, not after paying for the call.
  const contentStage = await call("POST", "/content/jobs/probe/research", { token: CONTENT });
  assert.equal(contentStage.status, 429, "a content stage must use the model budget");
  assert.equal(contentStage.json?.code, "model_budget_exhausted");

  // Restart must preserve the posture: authorization is configuration, not accumulated state.
  await stopServer(child);
  child = await startServer();
  for (const [method, path] of [["POST", "/content/jobs"], ["GET", "/tasks"], ["POST", "/system-check"]]) {
    assert.equal((await call(method, path)).status, 401, "after restart: " + method + " " + path);
  }
  const stillScoped = await call("POST", "/ax/missions/probe/approve", { token: COMMAND, owner: true, body: {} });
  assert.equal(stillScoped.status, 403, "after restart the command token could still try to approve");
});

test("AUTH-001: /health reports authorization presence without exposing a credential", async () => {
  const child = await startServer();
  try {
    const response = await fetch(BASE + "/health");
    const body = await response.json();
    assert.equal(body.authorization?.routePolicy, "enforced");
    assert.equal(body.authorization?.contentGuard, true);
    assert.equal(body.authorization?.ownerApprovals, true);
    assert.equal(body.authorization?.serviceCredentials, true);
    const serialized = JSON.stringify(body);
    for (const secret of [CONTENT, SCHEDULER, BRIDGE, COMMAND, OPERATOR, OWNER_DEVICE]) {
      assert.ok(!serialized.includes(secret), "health leaked a credential value");
    }
  } finally {
    await stopServer(child);
  }
});
