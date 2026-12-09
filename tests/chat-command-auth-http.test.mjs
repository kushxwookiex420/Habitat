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
