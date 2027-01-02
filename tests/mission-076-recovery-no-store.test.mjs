import test from "node:test";
import assert from "node:assert/strict";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

/**
 * Mission 076 focused regression: the authenticated self-healing GET response must never be
 * stored by a browser or shared cache, including its application-level error responses.
 * No network, D1 or live staging action.
 */

const AX_TOKEN = "ax-m076-test-secret";
const auth = { authorization: "Bearer " + AX_TOKEN };

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[String(name).toLowerCase()] = String(value); return this; },
    setHeader(name, value) { return this.set(name, value); },
    json(body) { this.body = body; return this; }
  };
}

async function invoke(app, key, req = {}) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "registered route: " + key);
  const res = responseRecorder();
  const request = { headers: {}, query: {}, body: {}, ...req };
  for (const handler of handlers) {
    let advanced = false;
    await handler(request, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function mount(selfHealingProvider) {
  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: AX_TOKEN },
    selfHealingProvider
  });
  return app;
}

test("authenticated self-healing GET success sends Cache-Control: no-store without changing the payload", async () => {
  const view = {
    ok: true,
    observations: [{ subsystem: "database", state: "HEALTHY" }],
    openIncidents: [],
    proposals: [],
    blockers: [],
    counts: { healthy: 1 }
  };
  const app = mount(() => ({ view: async () => structuredClone(view) }));
  const res = await invoke(app, "GET /ax/command/recovery/self-healing", { headers: auth });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(res.body, { schemaVersion: 1, ...view }, "no fields were added or removed");
});

test("authenticated self-healing GET unavailable response sends Cache-Control: no-store", async () => {
  const app = mount(null);
  const res = await invoke(app, "GET /ax/command/recovery/self-healing", { headers: auth });
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "self_healing_not_configured");
  assert.deepEqual(Object.keys(res.body).sort(), ["code", "error", "ok", "schemaVersion"]);
});

test("authenticated self-healing GET guarded failure sends Cache-Control: no-store", async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    const app = mount(() => ({ view: async () => { throw new Error("synthetic view failure"); } }));
    const res = await invoke(app, "GET /ax/command/recovery/self-healing", { headers: auth });
    assert.equal(res.statusCode, 502);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error, "The capability could not complete the request.");
  } finally {
    console.error = originalError;
  }
});
