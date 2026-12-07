/**
 * Durable mission graph repository.
 *
 * The graph is a sibling of the mission aggregate, not a replacement for it. Admission is only possible
 * for a mission row that already exists in `habitat_ax_missions`; this module never creates, updates or
 * re-versions that row, so the existing repository's compare-and-swap contract is untouched.
 *
 * Idempotency is keyed by mission identity: one graph per mission. Replay with the same objective
 * digest returns the stored graph and writes nothing; the same mission with a different objective is a
 * conflict. Progress is derived from durable task rows, never from an in-memory counter.
 */
import { decomposeMission, normalizeObjective, objectiveDigest, MissionGraphError } from "./ax-mission-graph.mjs";

export class MissionGraphAdmissionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "MissionGraphAdmissionError";
  }
}

const MISSION_ID = /^msn_[A-Za-z0-9_-]{4,160}$/;

/** The graph's own task vocabulary. It is not the command engine's status set: it records how far the
 * mission task has progressed through admission, execution and independent verification. */
export const GRAPH_TASK_STATES = Object.freeze([
  "planned", "queued", "working", "awaiting_approval", "verified", "failed", "blocked", "cancelled"
]);

const GRAPH_COLUMNS = "mission_id, objective_digest, normalized_objective, admitted_at, updated_at";

function mapGraph(row) {
  if (!row) return null;
  return {
    missionId: row.mission_id,
    objectiveDigest: row.objective_digest,
    normalizedObjective: row.normalized_objective,
    admittedAt: row.admitted_at,
    updatedAt: row.updated_at
  };
}

function mapTask(row) {
  let dependsOn = [];
  try {
    dependsOn = JSON.parse(row.depends_on || "[]");
  } catch {
    dependsOn = [];
  }
  return {
    missionTaskId: row.mission_task_id,
    missionId: row.mission_id,
    commandTaskId: row.command_task_id,
    taskKey: row.task_key,
    capability: row.capability,
    dependsOn: Array.isArray(dependsOn) ? dependsOn : [],
    verification: row.verification,
    state: row.state,
    ordinal: Number(row.ordinal),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function parseRecord(json) {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function createQueryMissionGraphRepository({ query, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new Error("The mission graph repository needs a row query function.");

  const rows = async (sql, params = []) => {
    const result = await query(sql, params);
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.results)) return result.results;
    return [];
  };

  /** The mission authority, read directly. No cache: a missing mission must be seen as missing. */
  async function missionRow(missionId) {
    const found = await rows("SELECT id, status, version, record_json FROM habitat_ax_missions WHERE id = ?", [missionId]);
    return found[0] || null;
  }

  async function get(missionId) {
    const found = await rows("SELECT " + GRAPH_COLUMNS + " FROM habitat_ax_mission_graphs WHERE mission_id = ?", [String(missionId || "")]);
    return mapGraph(found[0]);
  }

  async function tasks(missionId) {
    const found = await rows(
      "SELECT * FROM habitat_ax_mission_graph_tasks WHERE mission_id = ? ORDER BY ordinal ASC",
      [String(missionId || "")]
    );
    return found.map(mapTask);
  }

  /** Counts derived from durable rows only; nothing is inferred from the call that admitted the graph. */
  async function progress(missionId) {
    const list = await tasks(missionId);
    const byState = {};
    for (const task of list) byState[task.state] = (byState[task.state] || 0) + 1;
    return { total: list.length, byState };
  }

  async function reconstruct(missionId) {
    const graph = await get(missionId);
    if (!graph) return null;
    const mission = await missionRow(graph.missionId);
    return {
      graph,
      mission: mission ? { id: mission.id, status: mission.status, version: Number(mission.version) } : null,
      tasks: await tasks(graph.missionId),
      progress: await progress(graph.missionId)
    };
  }

  /**
   * State compare-and-set on a graph task. The `from` state is part of the WHERE clause, so two runtimes
   * reconciling the same command task cannot both apply a transition. `commandTaskId` is written only when
   * supplied; COALESCE keeps an existing linkage otherwise.
   */
  async function transitionTask({ missionId, missionTaskId, from, to, commandTaskId = null } = {}) {
    const id = String(missionId ?? "").trim();
    const taskId = String(missionTaskId ?? "").trim();
    if (!id || !taskId) throw new MissionGraphAdmissionError("task_id_required", "a mission id and mission task id are required");
    if (!GRAPH_TASK_STATES.includes(String(to))) throw new MissionGraphAdmissionError("state_invalid", "unknown graph task state: " + to);
    const changed = await rows(
      "UPDATE habitat_ax_mission_graph_tasks SET state = ?, command_task_id = COALESCE(?, command_task_id), updated_at = ? " +
      "WHERE mission_id = ? AND mission_task_id = ? AND state = ? RETURNING mission_task_id",
      [String(to), commandTaskId === null ? null : String(commandTaskId), now(), id, taskId, String(from)]
    );
    if (changed.length === 0) return { ok: true, changed: false, task: null };
    const found = await rows("SELECT * FROM habitat_ax_mission_graph_tasks WHERE mission_task_id = ?", [taskId]);
    return { ok: true, changed: true, task: mapTask(found[0]) };
  }

  async function clear(missionId) {
    await rows("DELETE FROM habitat_ax_mission_graph_tasks WHERE mission_id = ?", [missionId]);
    await rows("DELETE FROM habitat_ax_mission_graphs WHERE mission_id = ?", [missionId]);
  }

  /**
   * Admit a graph for an existing mission.
   *
   * Identical replay returns the stored graph; a different objective for the same mission is a
   * conflict; a mission that does not exist is refused before anything is written.
   */
  async function admit({ missionId, objective, tasks: taskList, limits } = {}) {
    const id = String(missionId ?? "").trim();
    if (!id) throw new MissionGraphAdmissionError("mission_id_required", "a mission id is required");
    if (!MISSION_ID.test(id)) throw new MissionGraphAdmissionError("mission_id_invalid", "not a mission id: " + id);

    let plan;
    try {
      plan = decomposeMission({ objective, tasks: taskList, limits });
    } catch (error) {
      if (error instanceof MissionGraphError) throw new MissionGraphAdmissionError(error.code, error.message);
      throw error;
    }

    const mission = await missionRow(id);
    if (!mission) {
      throw new MissionGraphAdmissionError("mission_missing", "no mission record exists for " + id);
    }
    const record = parseRecord(mission.record_json);
    const missionObjective = record && typeof record.objective === "string" ? record.objective : "";
    if (!missionObjective.trim()) {
      throw new MissionGraphAdmissionError("mission_record_invalid", "mission " + id + " has no objective to bind a graph to");
    }
    if (objectiveDigest(missionObjective) !== plan.digest) {
      throw new MissionGraphAdmissionError(
        "mission_objective_mismatch",
        "the supplied objective does not match the objective stored on mission " + id
      );
    }

    const existing = await get(id);
    if (existing) {
      if (existing.objectiveDigest !== plan.digest) {
        throw new MissionGraphAdmissionError(
          "graph_conflict",
          "mission " + id + " already has a graph for a different objective"
        );
      }
      return { ok: true, replay: true, graph: existing, tasks: await tasks(id) };
    }

    const at = now();
    try {
      await rows(
        "INSERT INTO habitat_ax_mission_graphs (" + GRAPH_COLUMNS + ") VALUES (?,?,?,?,?)",
        [id, plan.digest, plan.normalized, at, at]
      );
    } catch (error) {
      // The primary key is the admission boundary: a racing writer either wins outright or is read back
      // here and answered as a replay or a conflict. A storage failure is not a replay.
      const raced = await get(id);
      if (raced) {
        if (raced.objectiveDigest === plan.digest) return { ok: true, replay: true, graph: raced, tasks: await tasks(id) };
        throw new MissionGraphAdmissionError("graph_conflict", "mission " + id + " already has a graph for a different objective");
      }
      throw new MissionGraphAdmissionError("graph_write_failed", String(error?.message || error).slice(0, 200));
    }

    try {
      for (const task of plan.tasks) {
        await rows(
          "INSERT INTO habitat_ax_mission_graph_tasks (mission_task_id, mission_id, command_task_id, task_key, " +
          "capability, depends_on, verification, state, ordinal, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [id + ":" + task.id, id, null, task.id, task.capability, JSON.stringify(task.dependsOn),
            task.verification, "planned", task.ordinal, at, at]
        );
      }
    } catch (error) {
      // Compensate: a half-written graph is worse than no graph, because a later replay would trust it.
      try {
        await clear(id);
      } catch {
        // The refusal below still reports the admission failure; the caller can inspect the rows.
      }
      throw new MissionGraphAdmissionError("graph_write_failed", String(error?.message || error).slice(0, 200));
    }

    return { ok: true, replay: false, graph: await get(id), tasks: await tasks(id) };
  }

  return Object.freeze({
    adapter: "sql",
    durable: true,
    admit,
    get,
    tasks,
    progress,
    transitionTask,
    reconstruct,
    digest: objectiveDigest,
    normalize: normalizeObjective
  });
}
