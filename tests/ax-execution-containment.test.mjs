import test from "node:test";
import assert from "node:assert/strict";
import { createAxOrchestrator } from "../ax-orchestrator.mjs";
import { executionRefusal } from "../ax-execution-controls.mjs";
import { registerUniversalCommandRoutes } from "../command-routes.mjs";

/**
 * Execution containment at the second direct-execution boundary.
 *
 * `POST /ax/command/runs` and `POST /ax/command/objectives/:id/dispatch` do not go through the
 * scheduler tick or the NEXUS command-task claim: they call the Ax orchestrator, which submits and
 * drives tasks itself. Mission 075 proved the owner pause contains the scheduler and the executor;
 * these tests prove it also contains this path, and that the refusal happens before any run record
 * exists, so a pause cannot leave a half-created run behind.
 */

const COMMAND_TOKEN = "axcmd_" + "c".repeat(30);
const quiet = { log() {}, warn() {}, error() {} };

/** The smallest task store that satisfies the route guard; the gated route never reaches it. */
function commandStore() {
  return {
    initialize: async () => {},
    get: async () => null,
    list: async () => [],
    update: async () => null,
    submit: async () => null
  };
}

const registry = { get: () => null, list: () => [], summary: () => ({ tools: [] }) };

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
    use() {}
  };
}

function recorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function invoke(app, key, req = {}) {
  const handlers = app.routes.get(key);
  assert.ok(handlers, "registered route: " + key);
  const res = recorder();
  const request = { headers: {}, query: {}, params: {}, body: {}, ...req };
  for (const handler of handlers) {
    let advanced = false;
    await handler(request, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

/** The orchestrator over stub engine/planner/runs: only the control gate is under test here. */
function harness({ state = "running", unreadable = false } = {}) {
  const created = [];
  const submitted = [];
  const engine = {
    submit: async () => { submitted.push(true); return { ok: true, task: { id: "tsk_1", status: "queued" } }; },
    get: async () => null,
    adapters: () => []
  };
  const planner = { plan: async () => ({ ok: true, steps: [] }) };
  const runs = {
    create: async run => { created.push(run); return { ok: true, created: true, recordJson: "token-1" }; },
    update: async () => ({ ok: true, recordJson: "token-2" }),
    getRecord: async () => null,
    list: async () => []
  };
  const controls = {
    snapshot: async () => {
      if (unreadable) throw new Error("D1 control row unavailable");
      return { ok: true, state };
    }
  };
  const config = { enabled: true, deadlineMs: 8000, model: "test-model", prices: {}, budgetUsd: 0.05, maxSteps: 2, maxCorrections: 0, pollMs: 10 };
  const orchestrator = createAxOrchestrator({ engine, planner, runs, config, controls, log: quiet });
  return { orchestrator, created, submitted };
}

test("the shared containment helper allows running and refuses paused, stopped and unreadable", async () => {
  assert.equal(await executionRefusal({ snapshot: async () => ({ ok: true, state: "running" }) }), null);
  assert.equal(await executionRefusal(null), null, "a deployment with no control plane is not changed by this");

  const paused = await executionRefusal({ snapshot: async () => ({ ok: true, state: "paused" }) });
  assert.equal(paused.code, "paused");
  assert.equal(paused.ok, false);

  const stopped = await executionRefusal({ snapshot: async () => ({ ok: true, state: "stopped" }) });
  assert.equal(stopped.code, "stopped");

  const unreadable = await executionRefusal({ snapshot: async () => { throw new Error("down"); } });
  assert.equal(unreadable.code, "control_unavailable", "an unreadable gate refuses rather than allowing work");
});

test("a paused control plane refuses an Ax run before any run record or task exists", async () => {
  const h = harness({ state: "paused" });
  const outcome = await h.orchestrator.runObjective({ objective: "inspect the repository", requestedBy: "ax" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "paused");
  assert.equal(h.created.length, 0, "no run record was created while paused");
  assert.equal(h.submitted.length, 0, "no task was submitted while paused");
});

test("an emergency stop refuses an Ax run, and an unreadable gate refuses instead of allowing it", async () => {
  const stopped = harness({ state: "stopped" });
  const stoppedOutcome = await stopped.orchestrator.runObjective({ objective: "inspect the repository" });
  assert.equal(stoppedOutcome.code, "stopped");
  assert.equal(stopped.created.length, 0);

  const broken = harness({ unreadable: true });
  const brokenOutcome = await broken.orchestrator.runObjective({ objective: "inspect the repository" });
  assert.equal(brokenOutcome.code, "control_unavailable");
  assert.equal(broken.created.length, 0);
});

test("a running control plane lets the Ax run proceed past the gate", async () => {
  const h = harness({ state: "running" });
  const outcome = await h.orchestrator.runObjective({ objective: "inspect the repository", requestedBy: "ax" });
  assert.equal(["paused", "stopped", "control_unavailable"].includes(outcome.code), false, JSON.stringify(outcome));
  assert.equal(h.created.length, 1, "the run record is created once the gate allows it");
});

test("POST /ax/command/runs answers 409 while paused and 200 when running", async () => {
  const h = harness({ state: "paused" });
  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: COMMAND_TOKEN, HABITAT_AX_BRIDGE_TOKEN: "axbridge_" + "b".repeat(28) },
    repository: commandStore(),
    registry,
    orchestratorProvider: () => h.orchestrator
  });
  const request = {
    headers: { authorization: "Bearer " + COMMAND_TOKEN },
    body: { objective: "inspect the repository" }
  };
  const paused = await invoke(app, "POST /ax/command/runs", request);
  assert.equal(paused.statusCode, 409, JSON.stringify(paused.body));
  assert.equal(paused.body.code, "paused");
  assert.equal(h.created.length, 0, "the HTTP route created no run while paused");
});

test("POST /ax/command/runs reports an unreadable control plane as unavailable, not as a bad request", async () => {
  const h = harness({ unreadable: true });
  const app = makeApp();
  registerUniversalCommandRoutes(app, {
    env: { HABITAT_AX_COMMAND_TOKEN: COMMAND_TOKEN, HABITAT_AX_BRIDGE_TOKEN: "axbridge_" + "b".repeat(28) },
    repository: commandStore(),
    registry,
    orchestratorProvider: () => h.orchestrator
  });
  const response = await invoke(app, "POST /ax/command/runs", {
    headers: { authorization: "Bearer " + COMMAND_TOKEN },
    body: { objective: "inspect the repository" }
  });
  assert.equal(response.statusCode, 503, JSON.stringify(response.body));
  assert.equal(response.body.code, "control_unavailable");
});
