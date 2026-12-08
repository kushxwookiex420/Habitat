import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryObjectiveRepository } from "../ax-objective-repository.mjs";
import { createObjectiveService } from "../ax-objectives.mjs";
import { dispatchObjective, runObjectiveAutonomy } from "../ax-objective-dispatch.mjs";

/**
 * The autonomous bridge path.
 *
 * `runAutonomy` in device-command-bridge.mjs used to call `objectives.start` and then the work cycle
 * or the adapter dispatcher with no control-plane check at all. The loop now lives in
 * `ax-objective-dispatch.mjs` and is exercised here through the same function the bridge calls, so
 * these tests cover the bridge path itself rather than the HTTP route beside it.
 */

const quiet = { log() {}, warn() {}, error() {} };

function controlPlane(state = "running") {
  const ref = { state };
  return {
    ref,
    snapshot: async () => {
      if (ref.state === "unreadable") throw new Error("control row unavailable");
      return { ok: true, state: ref.state };
    }
  };
}

async function plannedObjective({ adapter = null } = {}) {
  const objectives = createObjectiveService({ repository: createMemoryObjectiveRepository(), log: quiet });
  const created = await objectives.create({
    objective: "Inspect the README evidence",
    requestedBy: "owner",
    criteria: [{ id: "c1", statement: "Evidence cites README.md" }],
    budgetUsd: 0.05
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.objective.id;
  assert.equal((await objectives.understand(id, { summary: "Read the repository evidence." })).ok, true);
  const steps = adapter
    ? [{ objective: "read runtime health", adapter: "runtime.health" }]
    : [{ objective: "inspect README.md", agent: "research" }];
  const planned = await objectives.plan(id, { steps, risk: "low" });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  return { objectives, id };
}

for (const state of ["paused", "stopped", "unreadable"]) {
  test(`the autonomous pass refuses before starting an objective when the control plane is ${state}`, async () => {
    const { objectives, id } = await plannedObjective();
    let started = false;
    const observed = {
      ...objectives,
      start: async (...args) => { started = true; return objectives.start(...args); }
    };
    let cycleRuns = 0;
    const result = await runObjectiveAutonomy({
      objectives: observed,
      controls: controlPlane(state),
      resolveWorkCycle: () => ({ run: async () => { cycleRuns += 1; return { ok: true, status: "completed" }; } }),
      log: quiet
    });
    assert.equal(result.advanced.length, 0, "no objective was advanced");
    assert.equal(result.refused, state === "unreadable" ? "control_unavailable" : state);
    assert.equal(started, false, "objectives.start was never called");
    assert.equal(cycleRuns, 0, "the work cycle was never invoked");
    assert.equal((await objectives.get(id)).status, "planned", "the objective keeps its truthful pre-start state");
  });
}

test("the autonomous pass starts and routes an agent objective once the control plane allows it", async () => {
  const { objectives, id } = await plannedObjective();
  const seen = [];
  const result = await runObjectiveAutonomy({
    objectives,
    controls: controlPlane("running"),
    resolveWorkCycle: () => ({
      run: async input => { seen.push(input); return { ok: true, status: "completed" }; }
    }),
    log: quiet
  });
  assert.equal(result.refused, undefined);
  assert.equal(seen.length, 1, "an agent plan is routed to the work cycle");
  assert.equal(seen[0].objectiveId, id);
  assert.equal(seen[0].by, "nexus-autonomy");
  assert.equal(result.advanced[0].ok, true);
  assert.equal((await objectives.get(id)).status, "executing", "the objective was started for the permitted run");
});

test("the autonomous pass routes an adapter objective through dispatchObjective with the same controls", async () => {
  const { objectives, id } = await plannedObjective({ adapter: true });
  const calls = [];
  const dispatch = async input => {
    calls.push(input);
    return { ok: false, code: "paused", run: null };
  };
  const result = await runObjectiveAutonomy({
    objectives,
    controls: controlPlane("running"),
    orchestrator: { enabled: true },
    dispatch,
    log: quiet
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].objectiveId, id);
  assert.ok(calls[0].controls, "the control plane is handed to the shared dispatcher");
  assert.equal(result.advanced[0].code, "paused");
});

test("dispatchObjective refuses before reserving budget or creating a run", async () => {
  const { objectives, id } = await plannedObjective({ adapter: true });
  assert.equal((await objectives.start(id)).ok, true, "the objective must be executing before dispatch");
  let reserved = 0;
  const observed = {
    ...objectives,
    reserveExecution: async (...args) => { reserved += 1; return objectives.reserveExecution(...args); }
  };
  let runCalls = 0;
  const orchestrator = {
    enabled: true,
    budgetUsd: 0.05,
    runObjective: async () => { runCalls += 1; return { ok: true, run: { id: "run_should_not_exist" } }; }
  };

  for (const state of ["paused", "stopped", "unreadable"]) {
    const outcome = await dispatchObjective({
      objectives: observed,
      orchestrator,
      objectiveId: id,
      controls: controlPlane(state)
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, state === "unreadable" ? "control_unavailable" : state);
  }
  assert.equal(reserved, 0, "no budget reservation was made");
  assert.equal(runCalls, 0, "no run was created");
  assert.equal(objectives.accountingOf(await objectives.get(id)).reservedUsd, 0);
});

test("dispatchObjective proceeds when the control plane is running", async () => {
  const { objectives, id } = await plannedObjective({ adapter: true });
  assert.equal((await objectives.start(id)).ok, true);
  let runCalls = 0;
  const orchestrator = {
    enabled: true,
    budgetUsd: 0.05,
    runObjective: async () => {
      runCalls += 1;
      return { ok: true, run: { id: "run_allowed", status: "completed", costUsd: 0, steps: [], evidence: [] } };
    }
  };
  const outcome = await dispatchObjective({ objectives, orchestrator, objectiveId: id, controls: controlPlane("running") });
  assert.equal(runCalls, 1, "the permitted dispatch runs");
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.run.id, "run_allowed");
});
