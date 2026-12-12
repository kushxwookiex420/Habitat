import test from "node:test";
import assert from "node:assert/strict";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

function appHarness() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); }
  };
}

async function invoke(app, key, req = {}) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "registered route: " + key);
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  const request = { headers: { authorization: "Bearer route-test-token" }, params: {}, body: {}, ...req };
  for (const handler of handlers) {
    let advanced = false;
    await handler(request, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function repository() {
  const rows = new Map();
  return {
    async initialize() {},
    async create(row) { rows.set(row.id, row); return row; },
    async get(id) { return rows.get(id) || null; },
    async update(id, row) { rows.set(id, row); return row; },
    async list() { return [...rows.values()]; }
  };
}

function mount({ controls = undefined, mission = null, objective = null, orchestrator = null, work = null, scheduler = null } = {}) {
  const app = appHarness();
  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: "route-test-token", AX_SCHEDULER_TOKEN: "scheduler-test-token" },
    repository: repository(),
    controls,
    missionProvider: mission ? () => mission : null,
    objectiveProvider: objective ? () => objective : null,
    orchestratorProvider: orchestrator ? () => orchestrator : null,
    workProvider: work ? () => work : null,
    schedulerProvider: scheduler ? () => scheduler : null
  });
  return app;
}

test("mission run refuses when the control plane is missing, unreadable, malformed, paused or stopped", async () => {
  for (const controls of [
    undefined,
    { async snapshot() { throw new Error("D1 unavailable"); } },
    { async snapshot() { return { ok: false, code: "control_unavailable" }; } },
    { async snapshot() { return { state: "running" }; } },
    { async snapshot() { return { ok: true, state: "maintenance" }; } },
    { async snapshot() { return { ok: true, state: "paused" }; } },
    { async snapshot() { return { ok: true, state: "stopped" }; } }
  ]) {
    let reads = 0;
    let runs = 0;
    const mission = {
      async get() { reads += 1; return { id: "mission-1", status: "running" }; },
      async run() { runs += 1; return { ok: true }; }
    };
    const app = mount({ controls, mission });
    const result = await invoke(app, "POST /ax/missions/:missionId/run", {
      params: { missionId: "mission-1" }, body: { maxRounds: 2 }
    });
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.ok, false);
    assert.equal(reads, 0, "mission state is not read before the control gate");
    assert.equal(runs, 0, "mission execution never starts");
  }
});

test("objective dispatch refuses before reservation or orchestrator invocation unless controls affirm running", async () => {
  for (const controls of [
    undefined,
    { async snapshot() { throw new Error("D1 unavailable"); } },
    { async snapshot() { return { ok: false, code: "control_unavailable" }; } },
    { async snapshot() { return { ok: true, state: "paused" }; } },
    { async snapshot() { return { ok: true, state: "stopped" }; } },
    { async snapshot() { return { ok: true, state: "maintenance" }; } }
  ]) {
    let reads = 0;
    let reservations = 0;
    let launches = 0;
    const objective = {
      async get() { reads += 1; return { id: "objective-1", status: "executing", objective: "inspect", plan: { steps: [] } }; },
      accountingOf() { throw new Error("accounting must not be read before gate"); },
      async reserveExecution() { reservations += 1; return { ok: true }; }
    };
    const orchestrator = {
      enabled: true,
      budgetUsd: 0,
      async runObjective() { launches += 1; return { ok: true, run: { id: "run-1" } }; }
    };
    const app = mount({ controls, objective, orchestrator });
    const result = await invoke(app, "POST /ax/command/objectives/:id/dispatch", {
      params: { id: "objective-1" }, body: {}
    });
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.ok, false);
    assert.equal(reads, 0, "objective is not read before the control gate");
    assert.equal(reservations, 0, "budget is not reserved on refusal");
    assert.equal(launches, 0, "orchestrator/provider is never invoked");
  }
});


test("autonomous objective work-cycle refuses before any work unless controls affirm running", async () => {
  for (const controls of [
    undefined,
    { async snapshot() { throw new Error("D1 unavailable"); } },
    { async snapshot() { return { ok: false, code: "control_unavailable" }; } },
    { async snapshot() { return { state: "running" }; } },
    { async snapshot() { return { ok: true, state: "paused" }; } },
    { async snapshot() { return { ok: true, state: "stopped" }; } },
    { async snapshot() { return { ok: true, state: "maintenance" }; } }
  ]) {
    let runs = 0;
    const app = mount({
      controls,
      objective: {},
      work: { async run() { runs += 1; return { ok: true }; } }
    });
    const result = await invoke(app, "POST /ax/command/objectives/:id/work", {
      params: { id: "objective-1" }, body: {}
    });
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.ok, false);
    assert.equal(runs, 0, "the autonomous work cycle is never invoked on refusal");
  }
});


test("scheduler manual tick refuses before scheduler invocation for missing, unreadable, malformed, paused and stopped controls", async () => {
  const hostileControls = [
    undefined,
    { async snapshot() { throw new Error("D1 unavailable"); } },
    { async snapshot() { return { ok: false, code: "control_unavailable" }; } },
    { async snapshot() { return { state: "running" }; } },
    { async snapshot() { return { ok: true, state: "paused" }; } },
    { async snapshot() { return { ok: true, state: "stopped" }; } }
  ];
  for (const controls of hostileControls) {
    let ticks = 0;
    const app = mount({
      controls,
      scheduler: { async tick() { ticks += 1; return { ok: true }; } }
    });
    const result = await invoke(app, "POST /ax/command/scheduler/tick", {
      headers: { "x-scheduler-token": "scheduler-test-token" },
      body: { trigger: "manual" }
    });
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.ok, false);
    assert.equal(ticks, 0, "scheduler is not invoked before the execution-control gate");
  }
});
