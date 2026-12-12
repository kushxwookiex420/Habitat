import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Route-level proof that the gate is wired, not merely available:
 *   - anonymous chat and task API requests are refused with 401;
 *   - owner-authenticated status and command requests get past the private API boundary;
 *   - no request queues work without a valid owner/device credential.
 *
 * No D1 credentials are supplied, so the authorized command is expected to fail closed at storage
 * (503) rather than queue. That distinction proves authorization passed but durable admission did not.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8177;
const BASE = "http://127.0.0.1:" + PORT;
const BRIDGE = "bridge_test_token_0123456789";

async function waitForServer(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("server did not become ready: " + String(lastError?.message || lastError));
}

test("chat and legacy task APIs require owner or paired-device authorization", async (t) => {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      PORT: String(PORT),
      HABITAT_AX_BRIDGE_TOKEN: BRIDGE,
      NEXUS_RUNTIME_ENABLED: "false",
      NODE_ENV: "test"
    },
    stdio: "ignore"
  });
  t.after(() => {
    try { child.kill("SIGTERM"); } catch {}
  });

  await waitForServer(BASE + "/health");

  const anonymous = await fetch(BASE + "/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "ax: inspect the repository state" })
  });
  assert.equal(anonymous.status, 401);
  const anonymousBody = await anonymous.json();
  assert.equal(anonymousBody.ok, false);
  assert.equal(anonymousBody.code, "missing_credential");

  const anonymousStatus = await fetch(BASE + "/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "ask ax system status" })
  });
  assert.equal(anonymousStatus.status, 401, "ordinary chat must not expose an unauthenticated model endpoint");

  const anonymousTasks = await fetch(BASE + "/tasks");
  assert.equal(anonymousTasks.status, 401, "legacy task listing must require authentication");
  const ownerTasks = await fetch(BASE + "/tasks", { headers: { authorization: "Bearer " + BRIDGE } });
  assert.notEqual(ownerTasks.status, 401, "owner credential must pass the legacy task API boundary");

  // Every provider-backed or data-bearing legacy surface must refuse anonymous callers
  // before it can read private records, call an external provider, or consume model resources.
  const privateRequests = [
    ["GET", "/workers"],
    ["GET", "/workers/habitat-qa-worker"],
    ["GET", "/storage/check"],
    ["GET", "/device/status"],
    ["GET", "/diagnostics/provider"],
    ["POST", "/worker/claude"],
    ["GET", "/auth/tiktok/profile"],
    ["GET", "/shopify/products?shop=example.myshopify.com"],
    ["GET", "/shopify/audit?shop=example.myshopify.com"]
  ];
  for (const [method, path] of privateRequests) {
    const response = await fetch(BASE + path, {
      method,
      headers: method === "POST" ? { "content-type": "application/json" } : {},
      ...(method === "POST" ? { body: JSON.stringify({ task: "must not run" }) } : {})
    });
    assert.equal(response.status, 401, method + " " + path + " must reject anonymous callers before side effects");
  }

  // Public workspace diagnostics are deliberately read-only and redacted. The OAuth
  // initiation links remain usable for the public app-review flow; callback state/HMAC is checked.
  const tiktokStatusResponse = await fetch(BASE + "/auth/tiktok/status");
  assert.equal(tiktokStatusResponse.status, 200);
  const tiktokStatus = await tiktokStatusResponse.json();
  assert.equal(tiktokStatus.connected, false);
  assert.equal(Object.hasOwn(tiktokStatus, "access_token"), false);
  const shopifyStatusResponse = await fetch(BASE + "/auth/shopify/status?shop=example.myshopify.com");
  assert.equal(shopifyStatusResponse.status, 200);
  const shopifyStatus = await shopifyStatusResponse.json();
  assert.equal(shopifyStatus.connected, false);
  assert.equal(Object.hasOwn(shopifyStatus, "access_token"), false);
  assert.equal((await fetch(BASE + "/auth/tiktok")).status, 503, "public OAuth start must fail closed without app credentials");
  assert.equal((await fetch(BASE + "/auth/shopify?shop=example.myshopify.com")).status, 503, "public Shopify start must fail closed without app credentials");

  // OAuth provider callbacks cannot carry the app's bearer credential. They remain reachable,
  // but their own state/HMAC checks must reject requests without a valid callback.
  const tikTokCallback = await fetch(BASE + "/auth/tiktok/callback");
  assert.equal(tikTokCallback.status, 503, "TikTok callback must fail closed when durable OAuth state storage is unavailable");
  const shopifyCallback = await fetch(BASE + "/auth/shopify/callback");
  assert.equal(shopifyCallback.status, 400, "Shopify callback must reject a missing HMAC/state");

  const ownerWorkers = await fetch(BASE + "/workers", { headers: { authorization: "Bearer " + BRIDGE } });
  assert.equal(ownerWorkers.status, 200, "owner credential must pass worker detail boundary");
  const ownerWorkerProvider = await fetch(BASE + "/worker/claude", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + BRIDGE },
    body: JSON.stringify({ task: "must fail before provider because no key is configured" })
  });
  assert.notEqual(ownerWorkerProvider.status, 401, "owner credential must pass provider worker boundary");

  const status = await fetch(BASE + "/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + BRIDGE
    },
    body: JSON.stringify({ message: "ask ax system status" })
  });
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.deterministic, true);
  assert.equal(statusBody.secretsExposed, false);
  assert.match(statusBody.response, /^AX SYSTEM STATUS/);

  const authorized = await fetch(BASE + "/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + BRIDGE
    },
    body: JSON.stringify({ message: "ax: inspect the repository state" })
  });
  assert.notEqual(authorized.status, 401, "owner credential must pass authorization");
  assert.ok([202, 503].includes(authorized.status), "authorized request either queues or fails closed at storage");
});
