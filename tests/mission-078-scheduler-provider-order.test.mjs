import test from "node:test";
import assert from "node:assert/strict";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

function harness() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
}

async function invoke(handlers, request) {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader() {}
  };
  for (const handler of handlers) {
    let advanced = false;
    await handler(request, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

test("manual scheduler refusal happens before scheduler provider resolution", async () => {
  let providerResolutions = 0;
  let schedulerTicks = 0;
  const app = harness();
  registerUniversalCommandRoutes(app, {
    env: {
      HABITAT_AX_BRIDGE_TOKEN: "scheduler-order-test-token",
      AX_SCHEDULER_TOKEN: "scheduler-order-test-scheduler-token"
    },
    repository: {
      async initialize() {},
      async create() {},
      async get() { return null; },
      async update() {},
      async list() { return []; }
    },
    controls: { async snapshot() { return { ok: true, state: "paused" }; } },
    schedulerProvider: () => {
      providerResolutions += 1;
      return { async tick() { schedulerTicks += 1; return { ok: true }; } };
    }
  });

  const handlers = app.routes.get("POST /ax/command/scheduler/tick");
  assert.ok(handlers);
  const response = await invoke(handlers, {
    headers: {
      authorization: "Bearer scheduler-order-test-token",
      "x-scheduler-token": "scheduler-order-test-scheduler-token"
    },
    body: { trigger: "manual" },
    params: {}
  });

  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, "paused");
  assert.equal(providerResolutions, 0, "provider must not be constructed or resolved on refusal");
  assert.equal(schedulerTicks, 0, "scheduler must not be invoked on refusal");
});
