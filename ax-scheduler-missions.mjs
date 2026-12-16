/**
 * Mission advancement for the bounded scheduler.
 *
 * This module is the only bridge between the scheduler and the mission graph runtime. It adds no
 * scheduler, no queue and no state of its own: it selects non-terminal missions from the mission
 * aggregate, calls the existing runtime once per mission, and reports what happened. The runtime keeps
 * the authority boundaries intact — command submission stays in the command engine, status writes stay
 * behind the mission repository's version compare-and-swap.
 *
 * Mission-version conflicts are retried a bounded number of times. A retry is safe because `advance`
 * is idempotent: graph transitions are state compare-and-set and command-task identity is deterministic,
 * so a second pass adopts work instead of duplicating it. After the bound, the mission is reported with
 * `mission_conflict_exhausted` and the pass continues; no mission is retried forever.
 */
import { ACTIVE_MISSION_STATES } from "./ax-mission-transition-policy.mjs";

export const MISSION_PASS_DEFAULTS = Object.freeze({
  missionsPerTick: 2,
  conflictRetries: 2,
  statuses: ACTIVE_MISSION_STATES
});

export const MISSION_PASS_BOUNDS = Object.freeze({ min: 1, max: 10, maxRetries: 5 });
export const MISSION_CONFLICT_CODES = Object.freeze(["mission_conflict", "mission_version_conflict"]);

function clamp(value, fallback, bounds = MISSION_PASS_BOUNDS) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < bounds.min || number > bounds.max) return fallback;
  return number;
}

/**
 * @param {object} options
 * @param {object} options.runtime   createMissionGraphRuntime() result
 * @param {object} options.missions  mission aggregate repository (list/get/save)
 * @param {object} [options.graph]   graph repository, used only to skip missions without a graph
 */
export function createMissionAdvancer({
  runtime,
  missions,
  graph = null,
  limit = MISSION_PASS_DEFAULTS.missionsPerTick,
  retries = MISSION_PASS_DEFAULTS.conflictRetries,
  statuses = MISSION_PASS_DEFAULTS.statuses,
  log = console
} = {}) {
  if (!runtime || typeof runtime.advance !== "function") throw new Error("The mission advancer needs the graph runtime.");
  if (!missions || typeof missions.list !== "function") throw new Error("The mission advancer needs the mission repository.");
  const defaultLimit = clamp(limit, MISSION_PASS_DEFAULTS.missionsPerTick);
  const retryLimit = clamp(retries, MISSION_PASS_DEFAULTS.conflictRetries, { min: 0, max: MISSION_PASS_BOUNDS.maxRetries });

  async function candidates() {
    const seen = new Map();
    for (const status of statuses) {
      for (const record of await missions.list({ status, limit: 100 })) {
        if (!record?.id || seen.has(record.id)) continue;
        seen.set(record.id, record);
      }
    }
    const ordered = [...seen.values()].sort((left, right) => {
      const byCreated = String(left.createdAt || "").localeCompare(String(right.createdAt || ""));
      return byCreated !== 0 ? byCreated : String(left.id).localeCompare(String(right.id));
    });
    if (!graph || typeof graph.get !== "function") return ordered;
    const withGraph = [];
    for (const record of ordered) {
      if (await graph.get(record.id)) withGraph.push(record);
    }
    return withGraph;
  }

  async function advanceOne(missionId) {
    let attempt = 0;
    while (true) {
      let outcome;
      try {
        outcome = await runtime.advance(missionId);
      } catch (error) {
        // One broken mission must not stop the pass; the exception is reported, not swallowed.
        return { missionId, ok: false, code: "advance_threw", error: String(error?.message || error).slice(0, 200), attempts: attempt };
      }
      if (outcome?.ok !== false) {
        return {
          missionId,
          ok: true,
          code: null,
          status: outcome.status,
          submitted: Number(outcome.submitted || 0),
          verified: Number(outcome.verified || 0),
          skipped: outcome.skipped === true,
          attempts: attempt
        };
      }
      const conflict = MISSION_CONFLICT_CODES.includes(outcome.code);
      if (!conflict) {
        return { missionId, ok: false, code: outcome.code || "advance_refused", attempts: attempt };
      }
      if (attempt >= retryLimit) {
        return { missionId, ok: false, code: "mission_conflict_exhausted", conflict: true, attempts: attempt + 1 };
      }
      attempt += 1;
      log.warn?.("MISSION_ADVANCE_CONFLICT " + String(missionId).slice(0, 40) + " retry " + attempt + "/" + retryLimit);
    }
  }

  /**
   * One bounded pass. Called by the scheduler inside its tick, so it inherits the tick deadline, the
   * control-plane state and the overlap lock; it starts nothing on its own.
   */
  async function advance({ limit: perPass = null, signal = null, runId = null } = {}) {
    const cap = clamp(perPass, defaultLimit);
    let selected;
    try {
      selected = await candidates();
    } catch (error) {
      return { ok: false, code: "mission_queue_unavailable", error: String(error?.message || error).slice(0, 200), runId };
    }

    const batch = selected.slice(0, cap);
    const results = [];
    for (const record of batch) {
      if (signal?.aborted) {
        results.push({ missionId: record.id, ok: false, code: "aborted" });
        break;
      }
      results.push(await advanceOne(record.id));
    }
    const ok = results.filter(entry => entry.ok);
    return {
      ok: true,
      runId,
      considered: selected.length,
      advanced: results.length,
      submitted: ok.reduce((sum, entry) => sum + entry.submitted, 0),
      verified: ok.reduce((sum, entry) => sum + entry.verified, 0),
      completed: ok.filter(entry => entry.status === "completed").length,
      conflicts: ok.reduce((sum, entry) => sum + entry.attempts, 0),
      failed: results.filter(entry => !entry.ok).length,
      results
    };
  }

  return Object.freeze({
    advance,
    select: candidates,
    bounds: MISSION_PASS_BOUNDS,
    defaults: MISSION_PASS_DEFAULTS
  });
}
