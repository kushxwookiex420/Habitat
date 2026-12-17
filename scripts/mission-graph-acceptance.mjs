#!/usr/bin/env node
/**
 * Mission graph acceptance - phase 1 (A-E).
 *
 * Real SQLite, the real 0011 mission aggregate and repository, the real 0030 migration and the real
 * graph repository. No mocks: every assertion reads durable rows back, and foreign keys are enforced.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createQueryMissionGraphRepository } from "../ax-mission-graph-repository.mjs";
import { decomposeMission, MISSION_GRAPH_LIMITS, objectiveDigest } from "../ax-mission-graph.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(letter, name, passed, detail = null) {
  results.push({ letter, name, passed: Boolean(passed) });
  if (!passed && detail) console.log(`  detail ${letter}: ${JSON.stringify(detail)}`);
}

function missionIdFor(objective) {
  return "msn_" + createHash("sha256").update("habitat\u0000" + String(objective).replace(/\s+/g, " ").trim().slice(0, 2000)).digest("hex").slice(0, 24);
}

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON");
// 0002 is the command engine's task table, which graph tasks link to without owning. 0011 is the
// mission authority; 0030 is the sibling graph under test.
for (const file of ["0002_habitat_command_tasks.sql", "0011_ax_missions.sql", "0017_ax_approval_nonces.sql", "0030_ax_mission_graph.sql", "0042_ax_mission_transition_security.sql", "0043_ax_approval_lifecycle_integrity.sql", "0044_ax_approval_recovery_event_integrity.sql"]) {
  db.exec(readFileSync(join(root, "migrations", file), "utf8"));
}

async function query(sql, params = []) {
  const statement = db.prepare(sql);
  if (/\bRETURNING\b/i.test(sql)) return statement.all(...params);
  try {
    return statement.all(...params);
  } catch (error) {
    try {
      statement.run(...params);
      return [];
    } catch {
      throw error;
    }
  }
}

function countRows(table, missionId = null) {
  const sql = missionId
    ? `SELECT COUNT(*) AS n FROM ${table} WHERE mission_id = ?`
    : `SELECT COUNT(*) AS n FROM ${table}`;
  return db.prepare(sql).all(...(missionId ? [missionId] : []))[0].n;
}

const missions = createMissionRepository({ query });
const repo = createQueryMissionGraphRepository({ query });
const stamp = "2026-12-06T09:00:00.000Z";

async function createMission(objective) {
  const id = missionIdFor(objective);
  const created = await missions.create({
    id, project: "habitat", objective, status: "planned", version: 1, createdAt: stamp, updatedAt: stamp
  });
  return { id: created.record.id, created: created.created };
}

const objective = "Summarise the nightly build report and store the result";
const plan = [
  { id: "collect", capability: "artifact.read" },
  { id: "summarise", capability: "artifact.write", dependsOn: ["collect"] }
];

// A - durable admission, bound to a real mission record and never re-versioning it.
const missionA = await createMission(objective);
const missionBefore = db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").all(missionA.id)[0];
const admitted = await repo.admit({ missionId: missionA.id, objective, tasks: plan });
const missionAfter = db.prepare("SELECT status, version, record_json FROM habitat_ax_missions WHERE id = ?").all(missionA.id)[0];
const graphRows = db.prepare("SELECT mission_id, objective_digest FROM habitat_ax_mission_graphs").all();
const taskRows = db.prepare("SELECT mission_task_id, mission_id, task_key, state FROM habitat_ax_mission_graph_tasks ORDER BY ordinal").all();
let foreignKeyRejected = false;
try {
  await query("INSERT INTO habitat_ax_mission_graphs (mission_id, objective_digest, normalized_objective, admitted_at, updated_at) VALUES (?,?,?,?,?)",
    ["msn_doesnotexist", "sha256:x", "x", stamp, stamp]);
} catch (error) {
  foreignKeyRejected = /FOREIGN KEY/i.test(String(error?.message || error));
}
let missingCode = null;
try {
  await repo.admit({ missionId: "msn_" + "0".repeat(24), objective, tasks: plan });
} catch (error) {
  missingCode = error.code;
}
let mismatchCode = null;
try {
  await repo.admit({ missionId: missionA.id, objective: "A different objective entirely", tasks: plan });
} catch (error) {
  mismatchCode = error.code;
}
check("A", "admission writes a durable graph only for an existing mission and leaves its aggregate untouched",
  admitted.ok && admitted.replay === false && admitted.graph.missionId === missionA.id &&
  graphRows.length === 1 && graphRows[0].mission_id === missionA.id &&
  graphRows[0].objective_digest === objectiveDigest(objective) &&
  taskRows.length === 2 && taskRows.every(row => row.mission_id === missionA.id && row.mission_task_id.startsWith(missionA.id + ":")) &&
  taskRows[0].task_key === "collect" && taskRows[1].task_key === "summarise" &&
  taskRows.every(row => row.state === "planned") &&
  missionAfter.version === missionBefore.version && missionAfter.status === missionBefore.status &&
  missionAfter.record_json === missionBefore.record_json &&
  foreignKeyRejected && missingCode === "mission_missing" && mismatchCode === "mission_objective_mismatch" &&
  countRows("habitat_ax_mission_graphs", "msn_" + "0".repeat(24)) === 0,
  { graphRows, taskRows, versionBefore: missionBefore.version, versionAfter: missionAfter.version, foreignKeyRejected, missingCode, mismatchCode });

// B - identical replay returns the original graph and creates nothing.
const replay = await repo.admit({ missionId: missionA.id, objective, tasks: plan });
check("B", "an identical submission replays the stored graph with no new rows",
  replay.ok && replay.replay === true && replay.graph.missionId === admitted.graph.missionId &&
  replay.graph.admittedAt === admitted.graph.admittedAt &&
  replay.tasks.length === 2 && countRows("habitat_ax_mission_graphs") === 1 &&
  countRows("habitat_ax_mission_graph_tasks") === 2,
  { replay, graphs: countRows("habitat_ax_mission_graphs"), tasks: countRows("habitat_ax_mission_graph_tasks") });

// C - a mission key already bound to a different objective digest is refused, and nothing is written.
const missionC = await createMission("Draft the incident postmortem outline");
await query("INSERT INTO habitat_ax_mission_graphs (mission_id, objective_digest, normalized_objective, admitted_at, updated_at) VALUES (?,?,?,?,?)",
  [missionC.id, "sha256:" + "b".repeat(64), "another objective", stamp, stamp]);
let conflictCode = null;
try {
  await repo.admit({ missionId: missionC.id, objective: "Draft the incident postmortem outline", tasks: [{ id: "outline", capability: "artifact.write" }] });
} catch (error) {
  conflictCode = error.code;
}
const conflictGraph = db.prepare("SELECT objective_digest FROM habitat_ax_mission_graphs WHERE mission_id = ?").all(missionC.id);
check("C", "a conflicting graph key is rejected without overwriting the stored graph",
  conflictCode === "graph_conflict" && conflictGraph.length === 1 &&
  conflictGraph[0].objective_digest === "sha256:" + "b".repeat(64) &&
  countRows("habitat_ax_mission_graph_tasks", missionC.id) === 0,
  { conflictCode, conflictGraph, tasksForC: countRows("habitat_ax_mission_graph_tasks", missionC.id) });

// D - deterministic decomposition and persisted dependency edges.
const forward = decomposeMission({ objective, tasks: plan });
const reversed = decomposeMission({ objective, tasks: [...plan].reverse() });
const persisted = await repo.tasks(missionA.id);
const summarise = persisted.find(task => task.taskKey === "summarise");
const collect = persisted.find(task => task.taskKey === "collect");
check("D", "decomposition is deterministic and the dependency edge is persisted",
  forward.digest === reversed.digest &&
  forward.tasks.map(task => task.id).join(",") === "collect,summarise" &&
  reversed.tasks.map(task => task.id).join(",") === "collect,summarise" &&
  forward.tasks.every((task, index) => task.ordinal === reversed.tasks[index].ordinal && task.ordinal === index) &&
  forward.depth === 2 &&
  collect && collect.dependsOn.length === 0 && collect.ordinal === 0 &&
  summarise && summarise.ordinal === 1 && summarise.dependsOn.length === 1 && summarise.dependsOn[0] === "collect",
  { forward: forward.tasks, reversed: reversed.tasks, persisted, depth: forward.depth });

// E - invalid graphs are refused and leave no partial rows behind.
const objectiveE = "A bounded acceptance objective";
const missionE = await createMission(objectiveE);
async function rejects(code, taskList, opts = {}) {
  try {
    await repo.admit({ missionId: missionE.id, objective: objectiveE, tasks: taskList, limits: opts.limits });
    return false;
  } catch (error) {
    return error.code === code;
  }
}
const cyclic = await rejects("dependency_cycle", [
  { id: "a", capability: "artifact.read", dependsOn: ["b"] },
  { id: "b", capability: "artifact.write", dependsOn: ["a"] }
]);
const missing = await rejects("dependency_missing", [{ id: "a", capability: "artifact.read", dependsOn: ["ghost"] }]);
const duplicate = await rejects("task_duplicate", [
  { id: "a", capability: "artifact.read" },
  { id: "a", capability: "artifact.write" }
]);
const chain = Array.from({ length: 5 }, (_, index) => ({
  id: "t" + index,
  capability: "artifact.read",
  dependsOn: index === 0 ? [] : ["t" + (index - 1)]
}));
const tooDeep = await rejects("plan_too_deep", chain);
const tooMany = await rejects("plan_too_large", Array.from({ length: MISSION_GRAPH_LIMITS.maxTasks + 1 }, (_, index) => ({ id: "n" + index, capability: "artifact.read" })));
const consequential = await rejects("consequential_capability_refused", [{ id: "pay", capability: "purchase" }]);
const empty = await rejects("plan_empty", []);
check("E", "cycle, missing reference, duplicate, depth, size, empty and consequential plans are rejected with no rows written",
  cyclic && missing && duplicate && tooDeep && tooMany && consequential && empty &&
  countRows("habitat_ax_mission_graphs", missionE.id) === 0 &&
  countRows("habitat_ax_mission_graph_tasks", missionE.id) === 0 &&
  db.prepare("PRAGMA foreign_key_check").all().length === 0,
  { cyclic, missing, duplicate, tooDeep, tooMany, consequential, empty,
    graphsForE: countRows("habitat_ax_mission_graphs", missionE.id),
    tasksForE: countRows("habitat_ax_mission_graph_tasks", missionE.id) });

const failed = results.filter(entry => !entry.passed);
for (const entry of results) console.log(`${entry.passed ? "PASS" : "FAIL"} ${entry.letter} ${entry.name}`);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
