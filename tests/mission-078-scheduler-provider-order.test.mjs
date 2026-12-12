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

function mount(controls, counters) {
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
    controls,
    schedulerProvider: () => {
      counters.providerResolutions += 1;
      return {
        async tick() {
          counters.schedulerTicks += 1;
          return { ok: true };
        }
      };
    }
  });
  return app.routes.get("POST /ax/command/scheduler/tick");
}

function request() {
  return {
    headers: {
      authorization: "Bearer scheduler-order-test-token",
      "x-scheduler-token": "scheduler-order-test-scheduler-token"
    },
    body: { trigger: "manual" },
    params: {}
  };
}

test("manual scheduler refusal happens before provider resolution for every non-running control state", async () => {
  const hostileControls = [
    undefined,
    { async snapshot() { throw new Error("D1 unavailable"); } },
    { async snapshot() { return { ok: false, code: "control_uninitialized" }; } },
    { async snapshot() { return { state: "running" }; } },
    { async snapshot() { return { ok: true, state: "paused" }; } },
    { async snapshot() { return { ok: true, state: "stopped" }; } },
    { async snapshot() { return { ok: true, state: "maintenance" }; } }
  ];

  for (const controls of hostileControls) {
    const counters = { providerResolutions: 0, schedulerTicks: 0 };
    const handlers = mount(controls, counters);
    assert.ok(handlers);
    const response = await invoke(handlers, request());

    assert.equal(response.statusCode, 409);
    assert.equal(response.body.ok, false);
    assert.equal(counters.providerResolutions, 0, "provider must not be constructed or resolved on refusal");
    assert.equal(counters.schedulerTicks, 0, "scheduler must not be invoked on refusal");
  }
});

test("affirmative running control state permits provider resolution and one scheduler tick", async () => {
  const counters = { providerResolutions: 0, schedulerTicks: 0 };
  const handlers = mount({ async snapshot() { return { ok: true, state: "running" }; } }, counters);
  const response = await invoke(handlers, request());

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.ok, true);
  assert.equal(counters.providerResolutions, 1);
  assert.equal(counters.schedulerTicks, 1);
});
