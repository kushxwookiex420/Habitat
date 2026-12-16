import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CONTROL_SCHEMA, createQueryControlRepository } from "../ax-control-repository.mjs";
import { createExecutionControls, defaultControlRow } from "../ax-execution-controls.mjs";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createMissionRuntime } from "../ax-mission-runtime.mjs";
import { createMissionService } from "../mission-runtime.mjs";
import { createWorkforceRuntime } from "../ax-workforce-runtime.mjs";
import { createWorkforceRepository } from "../d1-workforce-repository.mjs";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkforceV1Repository } from "../d1-workforce-v1-repository.mjs";
import { applyMissionTransitionMigration } from "./helpers/mission-transition-fixture.mjs";

/**
 * Mission 079 — engine-level enforcement of the execution-control boundary.
 *
 * The engine no longer trusts its caller. `advance()`, `execute()`, `runTask()` and every
 * task-admission boundary ask the one plane the composition root passed down, and only an
 * affirmative, readable `{ok:true, state:"running"}` lets new work start.
 *
 * The control plane here is the real one (CONTROL_SCHEMA + createQueryControlRepository) on SQLite,
 * and the mission store, workforce and events are the harness's real SQLite DDL. Refusal tests assert
 * zero reads, writes, assignments, executions, verifications and events.
 */

const ROOT = process.cwd();
const quiet = { log() {}, warn() {}, error() {} };
const SPEC = {
  objective: "Produce a durable mission brief for the engine control boundary",
  acceptanceCriteria: ["The brief exists", "The brief is verified"],
  tasks: [
    { id: "t1", title: "Check worker-executors.mjs", requires: ["engineering"], dependsOn: [], criteria: [0, 1] }
  ]
};
const TWO_TASKS = {
  objective: "Two independent briefs for the pause boundary",
  acceptanceCriteria: ["Brief one based on worker-executors.mjs", "Brief two based on mission-runtime.mjs"],
  tasks: [
    { id: "t1", title: "Check worker-executors.mjs", requires: ["engineering"], dependsOn: [], criteria: [0] },
    { id: "t2", title: "Check mission-runtime.mjs", requires: ["engineering"], dependsOn: [], criteria: [1] }
  ]
};

function queryFrom(db) {
  return async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };
}

function realPlane() {
  const db = new DatabaseSync(":memory:");
  for (const sql of CONTROL_SCHEMA) db.exec(sql);
  return { db, controls: createExecutionControls({ repository: createQueryControlRepository({ query: queryFrom(db) }) }) };
}

async function runningPlane() {
  const plane = realPlane();
  assert.equal((await plane.controls.initialize()).ok, true);
  assert.equal((await plane.controls.resume({ by: "test-owner" })).ok, true);
  return plane;
}

async function pausedPlane() {
  const plane = await runningPlane();
  assert.equal((await plane.controls.pause({ by: "test-owner", reason: "probe" })).ok, true);
  return plane;
}

async function stoppedPlane() {
  const plane = await runningPlane();
  assert.equal((await plane.controls.emergencyStop({ by: "test-owner", reason: "probe" })).ok, true);
  return plane;
}

async function uninitializedPlane() {
  const plane = realPlane();
  assert.equal((await plane.controls.initialize()).ok, true);
  return plane; // tables exist, row does not: no owner resume has happened
}

function stubPlane(snapshot) {
  return { controls: { snapshot } };
}

/** A store that answers like the real one and counts every read and write. */
function countingFacade(target, counts) {
  const facade = {};
  for (const key of Object.keys(target)) {
    const value = target[key];
    facade[key] = typeof value === "function"
      ? (...args) => {
          if (key in counts) counts[key] += 1;
          return value.apply(target, args);
        }
      : value;
  }
  return facade;
}

function countingStore(store) {
  const counts = { get: 0, list: 0, save: 0, events: 0 };
  return { store: countingFacade(store, counts), counts };
}

function countingWorkforce(workforce) {
  const counts = { assign: 0, release: 0, record: 0 };
  return { workforce: countingFacade(workforce, counts), counts };
}

function countingExecutors(executors) {
  const counts = { computed: 0, verified: 0 };
  const wrapped = {};
  for (const [key, value] of Object.entries(executors)) {
    wrapped[key] = async (args) => {
      if (key === "verifier.recompute") counts.verified += 1;
      else counts.computed += 1;
      return value(args);
    };
  }
  return { executors: wrapped, counts };
}

async function environment(options = {}) {
  return buildMissionEnvironment({
    rootDir: ROOT,
    artifactsDir: ".scratch/mission-test-artifacts",
    log: quiet,
    ...options
  });
}

async function missionEvents(query) {
  const rows = await query("SELECT COUNT(*) AS c FROM habitat_ax_mission_events");
  return Number(rows?.[0]?.c || 0);
}

const REFUSALS = [
  ["missing controls", () => ({ controls: undefined }), "control_unavailable"],
  ["a thrown read", () => stubPlane(async () => { throw new Error("d1 down"); }), "control_unavailable"],
  ["an unreadable snapshot", () => stubPlane(async () => ({ ok: false, code: "control_unavailable" })), "control_unavailable"],
  ["a malformed snapshot", () => stubPlane(async () => ({ ok: true })), "control_state_unknown"],
  ["an unknown state", () => stubPlane(async () => ({ ok: true, state: "permission" })), "control_state_unknown"],
  ["a missing control row", () => uninitializedPlane(), "control_uninitialized"],
  ["a paused plane", () => pausedPlane(), "paused"],
  ["a stopped plane", () => stoppedPlane(), "stopped"]
];

/* ─────────────────────────────────────────────── advance() ─────────────────────────────── */

test("advance refuses before lease recovery and before any mission read, for every bad plane", async (t) => {
  for (const [name, planeFactory, code] of REFUSALS) {
    await t.test(name, async () => {
      const plane = await planeFactory();
      let recoveries = 0;
      const env = await environment({
        controls: plane.controls,
        leases: { recover: async () => { recoveries += 1; return { ok: true }; } }
      });
      const spy = countingStore(env.missionStore);
      // A second engine on the same real store and workforce, so the spy sees the exact reads.
      const { createMissionEngine } = await import("../ax-mission-engine.mjs");
      const engine = createMissionEngine({
        store: spy.store,
        workforce: env.workforce,
        executors: env.executors,
        leases: { recover: async () => { recoveries += 1; return { ok: true }; } },
        controls: plane.controls,
        now: () => new Date().toISOString(),
        log: quiet
      });
      const before = await missionEvents(env.query);
      const result = await engine.advance({ limit: 5 });
      assert.equal(result.ok, false, name);
      assert.equal(result.refused, true, name);
      assert.equal(result.code, code, name);
      assert.deepEqual(result.results, [], name);
      assert.equal(result.recovered, 0, name);
      assert.equal(recoveries, 0, name + ": lease recovery must not run");
      assert.equal(spy.counts.get + spy.counts.list, 0, name + ": no mission read");
      assert.equal(spy.counts.save, 0, name + ": no mission write");
      assert.equal(await missionEvents(env.query), before, name + ": no event appended");
      env.close();
    });
  }
});

test("advance runs when the plane affirmatively answers running", async () => {
  const plane = await runningPlane();
  const env = await environment({ controls: plane.controls });
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: "m079-run" });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const result = await env.missions.advance({ limit: 2, missionId: submitted.mission.id });
  assert.equal(result.refused, undefined, JSON.stringify(result).slice(0, 300));
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
  env.close();
});

/* ─────────────────────────────────────────────── execute() ─────────────────────────────── */

test("execute refuses before the mission read, release reconciliation, persistence and events", async () => {
  const plane = await pausedPlane();
  const env = await environment({ controls: plane.controls });
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: "m079-exec" });
  assert.equal(submitted.ok, true);
  const missionId = submitted.mission.id;
  const before = (await env.query("SELECT record_json FROM habitat_ax_missions WHERE id = ?", [missionId]))[0].record_json;
  const spy = countingStore(env.missionStore);
  const { createMissionEngine } = await import("../ax-mission-engine.mjs");
  const engine = createMissionEngine({
    store: spy.store,
    workforce: env.workforce,
    executors: env.executors,
    controls: plane.controls,
    log: quiet
  });
  const eventCount = await missionEvents(env.query);
  const result = await engine.execute(missionId, { maxTasks: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.code, "paused");
  assert.equal(spy.counts.get, 0);
  assert.equal(spy.counts.save, 0);
  assert.equal(await missionEvents(env.query), eventCount);
  const after = (await env.query("SELECT record_json FROM habitat_ax_missions WHERE id = ?", [missionId]))[0].record_json;
  assert.equal(after, before, "the mission row must be byte-identical after a refusal");
  env.close();
});

test("runTask refuses before mutations, assignment, lease, executor and verifier", async () => {
  // Running at entry and at task admission, paused exactly when runTask asks. The task must stay
  // pending: no status change, no assignment, no execution, no verification, no event.
  let calls = 0;
  const controls = {
    async snapshot() {
      calls += 1;
      return calls <= 5 ? { ok: true, state: "running", limits: {} } : { ok: true, state: "paused", limits: {} };
    }
  };
  const env = await environment({ controls });
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: "m079-runtask" });
  assert.equal(submitted.ok, true);
  const spyStore = countingStore(env.missionStore);
  const spyWorkforce = countingWorkforce(env.workforce);
  const spyExecutors = countingExecutors(env.executors);
  const { createMissionEngine } = await import("../ax-mission-engine.mjs");
  const engine = createMissionEngine({
    store: spyStore.store,
    workforce: spyWorkforce.workforce,
    executors: spyExecutors.executors,
    controls,
    log: quiet
  });
  const eventCount = await missionEvents(env.query);
  const result = await engine.execute(submitted.mission.id, { maxTasks: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.code, "paused");
  assert.equal(spyWorkforce.counts.assign, 0, "no assignment");
  assert.equal(spyExecutors.counts.computed, 0, "no executor");
  assert.equal(spyExecutors.counts.verified, 0, "no verifier");
  // Everything before the task loop ran under a running plane (read, mission.run event, status save).
  // The refusal itself must add no task event and leave the task untouched.
  const events = await env.query("SELECT type FROM habitat_ax_mission_events ORDER BY seq");
  assert.equal(events.length - eventCount, 1, "only the already-started mission.run event")
  const stored = await env.missions.get(submitted.mission.id);
  const task = (stored.record || stored).tasks.find(item => item.id === "t1");
  assert.equal(task.status, "pending", "the task must not be mutated");
  assert.equal(task.assignmentId ?? null, null);
  env.close();
});

/* ────────────────────────────────────── pause between tasks ─────────────────────────────── */

test("a pause between tasks lets task one settle and never starts task two", async () => {
  const plane = await runningPlane();
  let paused = false;
  let executions = 0;
  const env = await environment({
    controls: plane.controls,
    executorOverrides: {
      // The verifier runs after the executor and before the task is finalized. Pausing here means
      // task one is already in flight; its settlement must finish normally.
      "verifier.recompute": async () => {
        if (!paused) {
          paused = true;
          const result = await plane.controls.pause({ by: "test-owner", reason: "between-tasks" });
          assert.equal(result.ok, true, JSON.stringify(result));
        }
        return { ok: true, evidence: ["verified:recompute"], tests: { ran: 1, passed: 1, failed: 0 } };
      },
      "eng.repo": async () => {
        executions += 1;
        return {
          result: {
            status: "completed",
            evidence: ["executor:checked"],
            changedFiles: [],
            tests: { ran: 0, passed: 0, failed: 0 }
          }
        };
      }
    }
  });
  const submitted = await env.missions.intake(TWO_TASKS, { submittedBy: "test-owner", idempotencyKey: "m079-pause" });
  assert.equal(submitted.ok, true);
  const run = await env.missions.execute(submitted.mission.id, { maxTasks: 5 });
  assert.equal(run.refused, true, JSON.stringify(run).slice(0, 300));
  assert.equal(run.code, "paused");
  const stored = await env.missions.get(submitted.mission.id);
  const mission = stored.record || stored;
  const first = mission.tasks.find(task => task.id === "t1");
  const second = mission.tasks.find(task => task.id === "t2");
  assert.equal(first.status, "completed", "task one settles normally");
  assert.equal(second.status, "pending", "task two never starts");
  assert.equal(second.assignmentId ?? null, null, "task two was never assigned");
  assert.equal(executions, 1, "only task one reached the executor");
  assert.notEqual(mission.status, "completed");
  env.close();
});

/* ───────────────────────────── the same object, both construction paths ───────────────────────── */

test("the runtime fallback engine and the mission service receive the same plane object", async () => {
  const plane = await runningPlane();
  const env = await environment({ controls: plane.controls });
  const seen = [];
  const spyPlane = {
    ...plane.controls,
    async snapshot(...args) {
      seen.push(args);
      return plane.controls.snapshot(...args);
    }
  };

  // Fallback engine: createMissionRuntime builds its own engine when no shared service is attached.
  const runtime = createMissionRuntime({
    env: {
      HABITAT_MISSIONS_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "a",
      HABITAT_D1_DATABASE_ID: "d",
      HABITAT_D1_API_TOKEN: "t"
    },
    query: env.query,
    repository: env.missionStore,
    workforce: env.workforce,
    executors: env.executors,
    controls: spyPlane,
    log: quiet
  });
  const initialized = await runtime.initialize();
  assert.equal(initialized.state, "initialized", JSON.stringify(initialized));
  const ticked = await runtime.tick();
  assert.equal(ticked.ok, true, JSON.stringify(ticked).slice(0, 400));
  assert.ok(seen.length > 0, "the fallback engine asked the injected plane");

  // Mission service: the service forwards the same object to its engine.
  const service = await createMissionService({
    workforce: env.workforce,
    query: env.query,
    controls: spyPlane,
    leases: null,
    env: { HABITAT_MISSIONS_ENABLED: "true" },
    log: quiet
  });
  const serviceRun = await service.engine.advance({ limit: 1 });
  assert.equal(serviceRun.refused, undefined, JSON.stringify(serviceRun).slice(0, 300));
  assert.ok(seen.length > 1, "the service engine asked the injected plane");

  // Refusal through the same object proves identity: pausing it stops both paths.
  assert.equal((await plane.controls.pause({ by: "test-owner", reason: "identity" })).ok, true);
  assert.equal((await service.engine.advance({ limit: 1 })).code, "paused");
  env.close();
});

/* ───────────────── asynchronously landing pause, at each side-effect boundary ───────────────── */

test("a pause during lease recovery blocks the next mission read, resume event and run", async () => {
  const plane = await runningPlane();
  let recovered = 0;
  const env = await environment({
    controls: plane.controls,
    leases: {
      recover: async () => {
        const result = await plane.controls.pause({ by: "test-owner", reason: "during-recovery" });
        assert.equal(result.ok, true, JSON.stringify(result));
        recovered += 1;
        return { ok: true, expired: 1, uncertain: 0 };
      }
    }
  });
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: "m079-recovery" });
  assert.equal(submitted.ok, true);
  const spy = countingStore(env.missionStore);
  const { createMissionEngine } = await import("../ax-mission-engine.mjs");
  const engine = createMissionEngine({
    store: spy.store,
    workforce: env.workforce,
    executors: env.executors,
    leases: {
      recover: async () => {
        const result = await plane.controls.pause({ by: "test-owner", reason: "during-recovery" });
        assert.equal(result.ok, true, JSON.stringify(result));
        recovered += 1;
        return { ok: true, expired: 1, uncertain: 0 };
      }
    },
    controls: plane.controls,
    log: quiet
  });
  const eventCount = await missionEvents(env.query);
  const result = await engine.advance({ limit: 2 });
  assert.equal(result.refused, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.code, "paused");
  assert.equal(recovered, 1, "recovery itself ran exactly once");
  assert.equal(result.leaseRecovery?.ok, true, "the completed recovery is reported, not undone");
  assert.equal(spy.counts.list + spy.counts.get, 0, "no mission list or mission read after the pause");
  assert.equal(spy.counts.save, 0);
  assert.equal(await missionEvents(env.query), eventCount, "no mission.resumed event");
  env.close();
});

test("a pause during release reconciliation blocks completion repair and every new task", async () => {
  const plane = await runningPlane();
  const env = await environment({ controls: plane.controls });
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: "m079-release" });
  assert.equal(submitted.ok, true);
  const missionId = submitted.mission.id;
  const stored = await env.missionStore.get(missionId);
  const record = stored.record || stored;
  record.tasks[0].assignmentReleasePending = { assignmentId: "asn_probe", code: "reconciliation_retry" };
  record.tasks[0].assignmentId = "asn_probe";
  const saved = await env.missionStore.save(record, record.version);
  assert.equal(saved.ok !== false, true, JSON.stringify(saved));

  // Pause exactly after the release repair has been persisted: the repair is legitimate settlement,
  // and everything after it (completion repair, reconcile, run event, task admission) must not happen.
  const spy = countingStore(env.missionStore);
  let armed = false;
  const pausingStore = {
    ...spy.store,
    async save(...args) {
      const result = await spy.store.save(...args);
      if (armed) {
        armed = false;
        const stopped = await plane.controls.pause({ by: "test-owner", reason: "during-release" });
        assert.equal(stopped.ok, true, JSON.stringify(stopped));
      }
      return result;
    },
    async transition(...args) {
      const result = await spy.store.transition(...args);
      if (armed) {
        armed = false;
        const stopped = await plane.controls.pause({ by: "test-owner", reason: "during-release" });
        assert.equal(stopped.ok, true, JSON.stringify(stopped));
      }
      return result;
    }
  };
  const spyExecutors = countingExecutors(env.executors);
  const { createMissionEngine } = await import("../ax-mission-engine.mjs");
  const engine = createMissionEngine({
    store: pausingStore,
    workforce: env.workforce,
    executors: spyExecutors.executors,
    controls: plane.controls,
    log: quiet
  });
  const eventCount = await missionEvents(env.query);
  armed = true;
  const result = await engine.execute(missionId, { maxTasks: 2 });
  assert.equal(result.refused, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.code, "paused");
  assert.equal(spyExecutors.counts.computed, 0, "no executor started");
  assert.equal(spyExecutors.counts.verified, 0, "no verifier started");
  const after = (await env.missionStore.get(missionId)).record || (await env.missionStore.get(missionId));
  const task = after.tasks.find(item => item.id === "t1");
  assert.equal(task.assignmentReleasePending ?? null, null, "the settled release is durable");
  assert.equal(task.status, "pending", "the task itself was not started or failed");
  const types = (await env.query("SELECT type FROM habitat_ax_mission_events ORDER BY seq")).map(row => row.type);
  assert.equal(types.includes("mission.run"), false, "no run event after the pause");
  assert.equal(await missionEvents(env.query), eventCount + 1, "only the release settlement event");
  env.close();
});

test("a pause during the mission list stops before mission.resumed and before any mission runs", async () => {
  const plane = await runningPlane();
  const env = await environment({ controls: plane.controls });
  const submitted = await env.missions.intake(SPEC, { submittedBy: "test-owner", idempotencyKey: "m079-list" });
  assert.equal(submitted.ok, true);
  const spy = countingStore(env.missionStore);
  let paused = false;
  const pausingStore = {
    ...spy.store,
    async list(...args) {
      const result = await spy.store.list(...args);
      if (!paused) {
        paused = true;
        const stopped = await plane.controls.pause({ by: "test-owner", reason: "during-list" });
        assert.equal(stopped.ok, true, JSON.stringify(stopped));
      }
      return result;
    }
  };
  const spyExecutors = countingExecutors(env.executors);
  const { createMissionEngine } = await import("../ax-mission-engine.mjs");
  const engine = createMissionEngine({
    store: pausingStore,
    workforce: env.workforce,
    executors: spyExecutors.executors,
    controls: plane.controls,
    log: quiet
  });
  const eventCount = await missionEvents(env.query);
  const result = await engine.advance({ limit: 2 });
  assert.equal(result.refused, undefined, "the loop reports a blocked mission admission, not an entry refusal");
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.code, "paused");
  assert.equal(spyExecutors.counts.computed, 0, "no mission ran");
  const types = (await env.query("SELECT type FROM habitat_ax_mission_events ORDER BY seq")).map(row => row.type);
  assert.equal(types.includes("mission.resumed"), false, "no resume event after the pause");
  assert.equal(types.includes("mission.run"), false, "no mission ran");
  assert.equal(await missionEvents(env.query), eventCount);
  env.close();
});

test("the workforce runtime passes the same plane into the mission service engine", async () => {
  const db = new DatabaseSync(":memory:");
  const query = queryFrom(db);
  await createWorkforceRepository({ query, now: () => new Date().toISOString() }).initialize();
  await createMissionRepository({ query, now: () => new Date().toISOString() }).initialize();
  applyMissionTransitionMigration(db);
  await createWorkforceV1Repository({ query, now: () => new Date().toISOString() }).initialize();
  let snapshots = 0;
  const controls = {
    async snapshot() {
      snapshots += 1;
      return { ok: true, state: "paused", limits: {} };
    }
  };
  const runtime = createWorkforceRuntime({
    controls,
    env: {
      HABITAT_WORKFORCE_ENABLED: "true",
      CLOUDFLARE_ACCOUNT_ID: "test-account",
      HABITAT_D1_DATABASE_ID: "test-database",
      HABITAT_D1_API_TOKEN: "test-token"
    },
    query,
    log: quiet
  });
  const initialized = await runtime.initialize();
  assert.equal(initialized.state, "initialized", JSON.stringify(initialized));
  const service = runtime.missionService();
  assert.ok(service?.engine, "the shared mission service is mounted");
  const result = await service.engine.advance();
  assert.equal(result.code, "paused");
  assert.equal(snapshots, 1, "the mission engine asked the injected plane exactly once");
  runtime.shutdown?.();
  db.close();
});
