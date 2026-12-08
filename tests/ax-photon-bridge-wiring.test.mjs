import test from "node:test";
import assert from "node:assert/strict";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";

/**
 * Mission 081 wiring proof, at the HTTP surface the deployment actually mounts.
 *
 * Two facts matter here and neither is visible from the adapter's unit tests:
 *   1. `GET /ax/command/photon` is authenticated and reports an honest disabled state by default.
 *   2. The webhook route does not exist unless the owner enabled the transport, and when it does
 *      exist a delivery with the wrong secret is refused without any outbound call.
 */

function makeApp() {
  const routes = new Map();
  return {
    routes,
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
    get(path, ...handlers) { routes.set("GET " + path, handlers); }
  };
}

function recorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(key, value) { this.headers[key] = value; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function invoke(app, key, req) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "route exists: " + key);
  const res = recorder();
  let index = 0;
  while (index < handlers.length) {
    let advanced = false;
    await handlers[index](req, res, () => { advanced = true; index += 1; });
    if (!advanced) break;
  }
  return res;
}

// Only `initialize` is required to mount the bridge; every other repository call is a no-op so a
// missing method cannot silently become a route failure.
function inertRepository() {
  return new Proxy({ durable: true, async initialize() {} }, {
    get(target, key) {
      if (key in target) return target[key];
      return async () => null;
    }
  });
}

test("the diagnostics route is authenticated and reports the transport disabled by default", async () => {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: "command-secret" },
    repository: inertRepository()
  });
  await bridge.initialize();

  const unauthenticated = await invoke(app, "GET /ax/command/photon", { headers: {}, query: {} });
  assert.equal(unauthenticated.statusCode, 401);

  const authorized = await invoke(app, "GET /ax/command/photon", {
    headers: { authorization: "Bearer command-secret" },
    query: {}
  });
  assert.equal(authorized.statusCode, 200);
  assert.equal(authorized.body.enabled, false);
  assert.equal(authorized.body.state, "disabled");
  assert.equal(authorized.body.reason, "disabled_by_config");
  assert.equal(authorized.body.capabilities.approvals, false);
  assert.equal(JSON.stringify(authorized.body).includes("whsec_"), false);

  // Disabled means the inbound route is not mounted at all.
  assert.equal(app.routes.has("POST /ax/photon/webhook"), false);
});

test("an enabled transport mounts the webhook and refuses an unverified delivery", async () => {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: {
      HABITAT_AX_COMMAND_TOKEN: "command-secret",
      HABITAT_PHOTON_ENABLED: "true",
      HABITAT_PHOTON_PROVIDER: "telegram",
      HABITAT_PHOTON_TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(32),
      HABITAT_PHOTON_WEBHOOK_SECRET: "whsec_" + "s".repeat(24),
      HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS: "111111111"
    },
    repository: inertRepository()
  });
  await bridge.initialize();

  const status = await invoke(app, "GET /ax/command/photon", {
    headers: { authorization: "Bearer command-secret" },
    query: {}
  });
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.enabled, true);
  assert.equal(status.body.state, "ready");
  assert.equal(status.body.reason, null);

  const update = {
    update_id: 1,
    message: { message_id: 1, date: 1_700_000_000, text: "/help", from: { id: 111111111, is_bot: false }, chat: { id: 111111111, type: "private" } }
  };
  const refused = await invoke(app, "POST /ax/photon/webhook", {
    headers: { "x-telegram-bot-api-secret-token": "wrong" },
    body: update
  });
  assert.equal(refused.statusCode, 401);
  assert.equal(refused.body.code, "webhook_secret_invalid");
  assert.equal(refused.headers["cache-control"], "no-store");
});

test("the webhook refuses an oversized delivery before the adapter sees it", async () => {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: {
      HABITAT_AX_COMMAND_TOKEN: "command-secret",
      HABITAT_PHOTON_ENABLED: "true",
      HABITAT_PHOTON_TELEGRAM_BOT_TOKEN: "123456789:" + "A".repeat(32),
      HABITAT_PHOTON_WEBHOOK_SECRET: "whsec_" + "s".repeat(24),
      HABITAT_PHOTON_ALLOWED_TELEGRAM_USERS: "111111111"
    },
    repository: inertRepository()
  });
  await bridge.initialize();

  const oversized = await invoke(app, "POST /ax/photon/webhook", {
    headers: { "content-length": String(80 * 1024) },
    body: { update_id: 1 }
  });
  assert.equal(oversized.statusCode, 413);
  assert.equal(oversized.body.code, "payload_too_large");
  assert.equal(oversized.headers["cache-control"], "no-store");
});
