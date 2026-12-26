import test from "node:test";
import assert from "node:assert/strict";
import { registerControlRoutes } from "../ax-control-routes.mjs";

/**
 * Route-level tests with a fake Express app and injected dependencies. They pin the properties that
 * matter operationally: authentication first, owner authorization for consequential controls, the
 * post-write durable state returned instead of an optimistic acknowledgement, refusals surfaced as
 * machine codes, and a 503 (never fake data) when a subsystem is missing.
 */

function fakeApp() {
  const routes = [];
  return {
    routes,
    get(path, ...handlers) { routes.push({ method: "GET", path, handlers }); },
    post(path, ...handlers) { routes.push({ method: "POST", path, handlers }); }
  };
}

function fakeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    headers: {},
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; res.headersSent = true; return res; },
    set(key, value) { res.headers[key] = value; return res; },
    type() { return res; }
  };
  return res;
}

async function dispatch(app, method, path, { req = {}, params = {} } = {}) {
  const route = app.routes.find(item => item.method === method && item.path === path);
  assert.ok(route, "route " + method + " " + path + " is not mounted");
  const fullReq = { method, headers: {}, body: {}, query: {}, params, axRole: "command", ...req };
  const res = fakeRes();
  let index = 0;
  const next = async () => {
    const handler = route.handlers[index++];
    if (!handler) return;
    await handler(fullReq, res, next);
  };
  await next();
  return res;
}

const requireAx = (req, res, next) => {
  if (req.headers.authorization === "Bearer good") return next();
  return res.status(401).json({ ok: false, code: "auth_required", error: "Ax credential required." });
};

const requireOwnerDevice = (req, res, next) => {
  if (req.headers["x-owner-device-token"] === "owner-device") return next();
  return res.status(403).json({ ok: false, code: "owner_device_required", error: "The owner's paired device is required." });
};

function fakeControls(overrides = {}) {
  const calls = [];
  const state = { state: "running", limits: { maxTasksPerTick: 1, maxQueueSize: 100 }, version: 1 };
  const controls = {
    calls,
    state,
    async snapshot() { calls.push(["snapshot"]); return { ok: true, ...state }; },
    async pause({ by, reason }) { calls.push(["pause", by, reason]); state.state = "paused"; state.version += 1; return { ok: true }; },
    async resume({ by }) { calls.push(["resume", by]); state.state = "running"; state.version += 1; return { ok: true }; },
    async emergencyStop({ by, reason }) { calls.push(["stop", by, reason]); state.state = "stopped"; state.version += 1; return { ok: true }; },
    async reset({ by }) { calls.push(["reset", by]); state.state = "running"; state.version += 1; return { ok: true }; },
    async setLimits(patch, { by }) { calls.push(["limits", patch, by]); state.limits = { ...state.limits, ...patch }; state.version += 1; return { ok: true }; },
    async events({ limit }) { calls.push(["events", limit]); return { ok: true, events: [{ event: "control.pause" }] }; },
    ...overrides
  };
  return controls;
}

function fakeScheduler(overrides = {}) {
  const calls = [];
  return {
    calls,
    async configure(patch, { by }) { calls.push([patch, by]); return { ok: true }; },
    async status() { return { ok: true, enabled: true, intervalMs: 300000, state: "healthy" }; },
    ...overrides
  };
}

function deps(overrides = {}) {
  return {
    requireAx,
    requireOwnerDevice,
    controls: fakeControls(),
    scheduler: fakeScheduler(),
    cockpit: { async load() { return { ok: true, generatedAt: "2026-12-06T18:00:00.000Z", controls: { state: "running" }, secretsExposed: false }; } },
    audit: null,
    engine: null,
    taskRepository: null,
    exceptions: null,
    log: { warn() {} },
    ...overrides
  };
}

test("every route is mounted behind the Ax credential", () => {
  const app = fakeApp();
  registerControlRoutes(app, deps());
  assert.deepEqual(app.routes.map(r => r.method + " " + r.path).sort(), [
    "GET /ax/command/acceptance",
    "GET /ax/command/cockpit",
    "GET /ax/command/control/avatar",
    "GET /ax/command/control/events",
    "GET /ax/command/control/exceptions",
    "GET /ax/command/control/workloads",
    "GET /ax/command/readiness",
    "POST /ax/command/acceptance/reset",
    "POST /ax/command/acceptance/run",
    "POST /ax/command/control/cancel/:id",
    "POST /ax/command/control/limits",
    "POST /ax/command/control/pause",
    "POST /ax/command/control/reset",
    "POST /ax/command/control/resume",
    "POST /ax/command/control/scheduler",
    "POST /ax/command/control/stop",
    "POST /ax/command/control/writer-fence"
  ]);
  for (const route of app.routes) {
    assert.equal(route.handlers[0], requireAx, route.path + " must authenticate first");
  }
});

test("a request without a credential is refused before any control is touched", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const res = await dispatch(app, "POST", "/ax/command/control/pause", { req: { body: { reason: "x" } } });

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "auth_required");
  assert.equal(controls.calls.length, 0);
});

test("pause returns the durable post-write state and records the authenticated actor", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const res = await dispatch(app, "POST", "/ax/command/control/pause", {
    req: { headers: { authorization: "Bearer good" }, body: { reason: "owner review" } }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.action, "pause");
  assert.equal(res.body.control.state, "paused");
  assert.equal(res.body.control.version, 2);
  assert.deepEqual(controls.calls.map(call => call[0]), ["pause", "snapshot"], "state is read back after the write");
  assert.equal(controls.calls[0][1], "ax:command", "the actor comes from the credential, not the body");
  assert.equal(controls.calls[0][2], "owner review");

  const spoofed = await dispatch(app, "POST", "/ax/command/control/pause", {
    req: { headers: { authorization: "Bearer good" }, body: { reason: "x", by: "owner", actor: "owner" } }
  });
  assert.equal(spoofed.statusCode, 200);
  assert.equal(controls.calls[2][1], "ax:command", "a body-supplied actor is ignored");
});

test("a refused pause is surfaced as a machine code, not a success", async () => {
  const controls = fakeControls({ async pause() { return { ok: false, code: "invalid_state", error: "Already stopped." }; } });
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const res = await dispatch(app, "POST", "/ax/command/control/pause", { req: { headers: { authorization: "Bearer good" } } });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, "invalid_state");
});

test("stop and reset require the owner device, not just the Ax credential", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const refused = await dispatch(app, "POST", "/ax/command/control/stop", {
    req: { headers: { authorization: "Bearer good" }, body: { reason: "runaway" } }
  });
  assert.equal(refused.statusCode, 403);
  assert.equal(controls.calls.length, 0, "no state change without the owner device");

  const allowed = await dispatch(app, "POST", "/ax/command/control/stop", {
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: { reason: "runaway" } }
  });
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.body.control.state, "stopped");
  assert.equal(allowed.body.control.version, 2);
});

test("resume from stopped is refused by the control plane and returned as 409", async () => {
  const controls = fakeControls({ async resume() { return { ok: false, code: "invalid_state", error: "Use reset after an emergency stop." }; } });
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const res = await dispatch(app, "POST", "/ax/command/control/resume", { req: { headers: { authorization: "Bearer good" } } });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "invalid_state");
});

test("the limits route strips state fields and forwards only bounded limits", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const res = await dispatch(app, "POST", "/ax/command/control/limits", {
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: { maxTasksPerTick: 2, state: "running", version: 99, pausedAt: "x" } }
  });

  assert.equal(res.statusCode, 200);
  const sent = controls.calls.find(call => call[0] === "limits");
  assert.deepEqual(sent[1], { maxTasksPerTick: 2 });
  assert.equal(sent[2], "owner");
  assert.equal(res.body.control.limits.maxTasksPerTick, 2);
});

test("the limits route refuses an empty patch instead of writing nothing silently", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps());
  const res = await dispatch(app, "POST", "/ax/command/control/limits", {
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: { state: "running" } }
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "unknown_limit");
});

test("cancel goes through the engine, is audited, and returns the stored task", async () => {
  const audio = [];
  const cancelCalls = [];
  const engine = { async cancel(args) { cancelCalls.push(args); return { ok: true, cancelled: true, task: { id: args.taskId, status: "cancelled" } }; } };
  const taskRepository = { async get(id) { return { id, status: "cancelled", cancelReason: "duplicate work", updatedAt: "2026-12-06T18:02:00.000Z" }; } };
  const audit = { async record(event) { audio.push(event); return { ok: true, id: "evt_1" }; } };
  const app = fakeApp();
  registerControlRoutes(app, deps({ engine, taskRepository, audit, controls: fakeControls() }));

  const res = await dispatch(app, "POST", "/ax/command/control/cancel/:id", {
    params: { id: "cmd_123" },
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: { reason: "duplicate work" } }
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(cancelCalls[0], { taskId: "cmd_123", by: "owner", reason: "duplicate work" });
  assert.equal(res.body.task.updatedAt, "2026-12-06T18:02:00.000Z", "the stored row is returned, not the request's copy");
  assert.equal(res.body.audited, true);
  assert.equal(audio.length, 1);
  assert.equal(audio[0].event, "control.cancel");
  assert.equal(audio[0].subject, "task:cmd_123");
});

test("a cancelled task that the engine refuses is audited as refused and surfaced", async () => {
  const audio = [];
  const engine = { async cancel() { return { ok: false, code: "task_owned_by_worker", error: "Owned by a worker." }; } };
  const audit = { async record(event) { audio.push(event); return { ok: true }; } };
  const app = fakeApp();
  registerControlRoutes(app, deps({ engine, audit }));

  const res = await dispatch(app, "POST", "/ax/command/control/cancel/:id", {
    params: { id: "cmd_9" },
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" } }
  });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "task_owned_by_worker");
  assert.equal(audio[0].event, "control.cancel_refused");
});

test("cancel requires the owner device", async () => {
  const engine = { async cancel() { throw new Error("must not run"); } };
  const app = fakeApp();
  registerControlRoutes(app, deps({ engine }));
  const res = await dispatch(app, "POST", "/ax/command/control/cancel/:id", {
    params: { id: "cmd_1" },
    req: { headers: { authorization: "Bearer good" } }
  });
  assert.equal(res.statusCode, 403);
});

test("a missing control plane answers 503 and never a fabricated success", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls: null }));
  const res = await dispatch(app, "POST", "/ax/command/control/pause", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "control_unavailable");
});

test("a service without an auth middleware mounts deny-all, not open routes", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  const config = deps({ controls });
  delete config.requireAx;
  registerControlRoutes(app, config);

  const res = await dispatch(app, "POST", "/ax/command/control/pause", { req: { headers: { authorization: "Bearer good" } } });

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "control_auth_unconfigured");
  assert.equal(controls.calls.length, 0);
});

test("the workload catalogue is projected from ax-workloads and never claims execution readiness", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps());

  const res = await dispatch(app, "GET", "/ax/command/control/workloads", { req: { headers: { authorization: "Bearer good" } } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.count, 8);
  assert.deepEqual(res.body.workloads.map(item => item.kind).sort(), [
    "draft_creation", "lead_qualification", "listing_analysis", "product_analysis",
    "profit_calculation", "research", "website_analysis", "workflow_tracking"
  ]);
  for (const workload of res.body.workloads) {
    assert.equal(workload.economics.estimate, true, workload.kind + " economics are an estimate");
    assert.equal(typeof workload.requiresApproval, "boolean");
    assert.equal(workload.externalActions, 0);
    assert.notEqual(workload.executionReady, true, "planning readiness is not execution readiness");
  }
  assert.equal(JSON.stringify(res.body).includes("Bearer"), false);
});

test("the workload catalogue still requires the Ax credential", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps());
  const res = await dispatch(app, "GET", "/ax/command/control/workloads");
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "auth_required");
});

test("the cockpit route returns the composed payload and refuses when unmounted", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps({}));
  const res = await dispatch(app, "GET", "/ax/command/cockpit", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.controls.state, "running");
  assert.equal(res.headers["cache-control"], "no-store");

  const empty = fakeApp();
  registerControlRoutes(empty, deps({ cockpit: null }));
  const missing = await dispatch(empty, "GET", "/ax/command/cockpit", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(missing.statusCode, 503);
  assert.equal(missing.body.code, "cockpit_unavailable");
});

test("the audit tail is bounded whatever the caller asks for", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));

  const res = await dispatch(app, "GET", "/ax/command/control/events", {
    req: { headers: { authorization: "Bearer good" }, query: { limit: "5000" } }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.count, 1);
  const listed = controls.calls.find(call => call[0] === "events");
  assert.equal(listed[1], 200, "the limit is clamped to 200");
});

test("the exception feed refuses when it is not mounted", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps({ exceptions: null }));
  const res = await dispatch(app, "GET", "/ax/command/control/exceptions", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "exceptions_unavailable");
});

test("scheduler configuration forwards only known settings and returns the read-back status", async () => {
  const scheduler = fakeScheduler();
  const app = fakeApp();
  registerControlRoutes(app, deps({ scheduler }));

  const res = await dispatch(app, "POST", "/ax/command/control/scheduler", {
    req: {
      headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" },
      body: { enabled: true, intervalMs: 300000, state: "running", secret: "nope" }
    }
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(scheduler.calls[0][0], { enabled: true, intervalMs: 300000 });
  assert.equal(res.body.scheduler.enabled, true);

  const empty = fakeApp();
  registerControlRoutes(empty, deps({ scheduler: fakeScheduler() }));
  const refused = await dispatch(empty, "POST", "/ax/command/control/scheduler", {
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: { state: "on" } }
  });
  assert.equal(refused.statusCode, 400);
});

test("no response body echoes a credential", async () => {
  const controls = fakeControls();
  const app = fakeApp();
  registerControlRoutes(app, deps({ controls }));
  const headers = { authorization: "Bearer good", "x-owner-device-token": "owner-device" };
  const bodies = [];
  for (const route of app.routes) {
    const res = await dispatch(app, route.method, route.path, {
      params: { id: "cmd_1" },
      req: { headers, body: { reason: "check", maxTasksPerTick: 1 } }
    });
    bodies.push(JSON.stringify(res.body ?? {}));
  }
  const text = bodies.join("\n");
  assert.equal(text.includes("Bearer"), false);
  assert.equal(text.includes("owner-device"), false);
});

// ------------------------------------------------------- readiness, avatar and acceptance mode

function fakeReadiness(payload) {
  return { async load() { return payload; } };
}

function fakeAvatar(state) {
  return { async load() { return { ok: true, avatar: state }; } };
}

function fakeAcceptance(overrides = {}) {
  const calls = [];
  return {
    calls,
    scenarios() { return [{ id: "read_only_task", title: "Submit", description: "d", risk: "safe" }]; },
    async run({ scenario, actor }) {
      calls.push(["run", scenario, actor]);
      if (scenario === "nope") return { ok: false, code: "invalid_scenario", error: "Unknown acceptance scenario." };
      return { ok: true, scenario, passed: true, checks: [{ id: "submitted", ok: true, detail: null }], observed: { status: "queued" } };
    },
    async reset({ actor }) { calls.push(["reset", actor]); return { ok: true, removed: { cancelled: 2, keptWorking: 0, keptTerminal: 1 }, audit: "untouched" }; },
    lastRuns() { return [{ scenario: "read_only_task", at: "2026-12-06T20:00:00.000Z" }]; },
    ...overrides
  };
}

test("readiness is authenticated first and answers 503 when unwired", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps());
  const unauthenticated = await dispatch(app, "GET", "/ax/command/readiness");
  assert.equal(unauthenticated.statusCode, 401);

  const wired = fakeApp();
  registerControlRoutes(wired, deps({ readiness: null }));
  const res = await dispatch(wired, "GET", "/ax/command/readiness", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "readiness_unavailable");
});

test("readiness returns the composed payload, never a fabricated one", async () => {
  const payload = { ok: true, ready: false, generatedAt: "2026-12-06T20:00:00.000Z", checks: [], blockers: ["control: unknown (not reported)"] };
  const app = fakeApp();
  registerControlRoutes(app, deps({ readiness: fakeReadiness(payload) }));
  const res = await dispatch(app, "GET", "/ax/command/readiness", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, payload);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("the avatar route returns the derived state and 503s when unmounted", async () => {
  const app = fakeApp();
  registerControlRoutes(app, deps({ avatar: fakeAvatar({ mode: "idle", label: "Online", connected: true }) }));
  const res = await dispatch(app, "GET", "/ax/command/control/avatar", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.avatar.mode, "idle");
  assert.equal(res.body.ok, true);

  const empty = fakeApp();
  registerControlRoutes(empty, deps());
  const refused = await dispatch(empty, "GET", "/ax/command/control/avatar", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(refused.statusCode, 503);
  assert.equal(refused.body.code, "avatar_unavailable");
});

test("acceptance scenarios are readable with the Ax credential only", async () => {
  const acceptance = fakeAcceptance();
  const app = fakeApp();
  registerControlRoutes(app, deps({ acceptance }));
  const res = await dispatch(app, "GET", "/ax/command/acceptance", { req: { headers: { authorization: "Bearer good" } } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.count, 1);
  assert.equal(res.body.scenarios[0].id, "read_only_task");
  assert.equal(Array.isArray(res.body.lastRuns), true);
});

test("acceptance run requires the owner device and returns the scenario's own result", async () => {
  const acceptance = fakeAcceptance();
  const app = fakeApp();
  registerControlRoutes(app, deps({ acceptance }));

  const refused = await dispatch(app, "POST", "/ax/command/acceptance/run", {
    req: { headers: { authorization: "Bearer good" }, body: { scenario: "read_only_task" } }
  });
  assert.equal(refused.statusCode, 403);
  assert.equal(acceptance.calls.length, 0, "nothing ran without the owner device");

  const res = await dispatch(app, "POST", "/ax/command/acceptance/run", {
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: { scenario: "read_only_task" } }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.passed, true);
  assert.equal(res.body.observed.status, "queued");
  assert.equal(acceptance.calls[0][0], "run");
  assert.equal(acceptance.calls[0][1], "read_only_task");
});

test("acceptance run refuses an unknown or missing scenario", async () => {
  const acceptance = fakeAcceptance();
  const app = fakeApp();
  registerControlRoutes(app, deps({ acceptance }));
  const headers = { authorization: "Bearer good", "x-owner-device-token": "owner-device" };

  const missing = await dispatch(app, "POST", "/ax/command/acceptance/run", { req: { headers, body: {} } });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.body.code, "invalid_scenario");

  const unknown = await dispatch(app, "POST", "/ax/command/acceptance/run", { req: { headers, body: { scenario: "nope" } } });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.body.code, "invalid_scenario");
});

test("acceptance reset requires the owner and reports what it removed", async () => {
  const acceptance = fakeAcceptance();
  const app = fakeApp();
  registerControlRoutes(app, deps({ acceptance }));

  const refused = await dispatch(app, "POST", "/ax/command/acceptance/reset", {
    req: { headers: { authorization: "Bearer good" }, body: {} }
  });
  assert.equal(refused.statusCode, 403);

  const res = await dispatch(app, "POST", "/ax/command/acceptance/reset", {
    req: { headers: { authorization: "Bearer good", "x-owner-device-token": "owner-device" }, body: {} }
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.removed, { cancelled: 2, keptWorking: 0, keptTerminal: 1 });
  assert.equal(acceptance.calls[0][0], "reset");
});
