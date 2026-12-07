#!/usr/bin/env node
/**
 * Durable mission evidence audit.
 *
 * Judges a mission only from what is stored: the mission record, its ordered event stream, and a fresh
 * recomputation by the real worker kit. It never trusts the record's own success claim, so a restart or
 * replay cannot turn altered, missing or reordered evidence back into a verified result.
 *
 * A completed mission is accepted only when every task completed, the implementer and verifier are
 * different recorded agents, both evidence sets are present, the verifier recorded its own
 * recomputation and an evidence match, no verification check failed, the worker's tree digest equals a
 * fresh recomputation, and the event stream contains the required anchors in order.
 *
 * Read-only. It performs no write, no network request and no schema change.
 *
 * CLI:
 *   node scripts/durable-mission-evidence.mjs --db <sqlite-path> --mission <id> [--root <repo>]
 */

import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createMissionRepository } from "../d1-mission-repository.mjs";
import { createWorkerExecutors } from "../worker-executors.mjs";

export const REQUIRED_EVENTS = Object.freeze(["mission.planned", "mission.run", "task.assigned", "task.verified", "mission.completed"]);

// Terminal evidence may be appended once. A repeated delivery of the same completion or verification
// means the clock, not the work, advanced; accepting it would let a duplicate or a replayed event
// stand in for a second independent verification.
export const UNIQUE_EVENTS = Object.freeze(["task.verified", "task.failed", "mission.completed"]);

const fail = (code, detail = null) => ({ ok: false, code, detail });

function evidenceLine(lines, prefix) {
  return (Array.isArray(lines) ? lines : []).map(String).find((line) => line.startsWith(prefix)) || null;
}

/**
 * @param {{mission: object, events: object[], recompute?: (task: object) => Promise<string[] | null>}} input
 */
export async function auditDurableMission({ mission = null, events = [], recompute = null } = {}) {
  const record = mission?.record || mission;
  if (!record) return fail("mission_missing");

  // 1. The event stream itself must be an ordered, unique sequence before anything is compared to it.
  const seqs = (events || []).map((event) => Number(event?.seq));
  if (seqs.length === 0) return fail("events_missing");
  if (seqs.some((value) => !Number.isInteger(value) || value <= 0)) return fail("event_sequence_invalid");
  for (let index = 1; index < seqs.length; index += 1) {
    if (seqs[index] <= seqs[index - 1]) return fail("event_order_invalid", { at: seqs[index], previous: seqs[index - 1] });
  }
  const types = events.map((event) => String(event.type));
  for (const unique of UNIQUE_EVENTS) {
    const occurrences = events.filter((event) => String(event.type) === unique);
    if (occurrences.length > 1) {
      const payloads = occurrences.map((event) => JSON.stringify(event.payload ?? {}));
      if (new Set(payloads).size < payloads.length) {
        return fail("event_duplicate", { event: unique, count: occurrences.length });
      }
    }
  }
  if (types.includes("task.failed") && record.status === "completed") {
    return fail("event_state_conflict", { event: "task.failed" });
  }
  let cursor = 0;
  for (const anchor of REQUIRED_EVENTS) {
    const index = types.indexOf(anchor, cursor);
    if (index === -1) return fail("event_missing", { event: anchor });
    cursor = index + 1;
  }
  const verifiedEvents = types.filter((type) => type === "task.verified").length;

  // 2. Event identity. A mission-level count is not enough: every assignment and verification must
  // belong to the durable task it claims. `seq` is globally AUTOINCREMENT, so gaps between a
  // mission's events are legal; strict ascending order and uniqueness are what matter.
  const tasksForIdentity = Array.isArray(record.tasks) ? record.tasks : [];
  const taskIds = new Set(tasksForIdentity.map((task) => String(task?.id)));
  const completionIndex = types.indexOf("mission.completed");
  // Stored events are flattened by the repository ({seq, at, type, ...payload}); an in-memory or
  // explicit-payload event keeps its fields under `payload`. Both shapes are read identically.
  const payloadOf = (event) => (event && typeof event.payload === "object" && event.payload) || event || {};

  for (const event of events) {
    if (event.type !== "task.assigned" && event.type !== "task.verified") continue;
    const claimed = payloadOf(event).taskId;
    if (!claimed || !taskIds.has(String(claimed))) {
      return fail("event_unknown_task", { event: event.type, taskId: claimed ?? null, seq: Number(event.seq) });
    }
  }

  for (const task of tasksForIdentity) {
    const id = String(task?.id);
    const assigned = events.filter((event) => event.type === "task.assigned" && String(payloadOf(event).taskId) === id);
    const verified = events.filter((event) => event.type === "task.verified" && String(payloadOf(event).taskId) === id);

    if (assigned.length === 0) return fail("assignment_missing", { task: id });
    if (assigned.length > 1) return fail("assignment_duplicate", { task: id, count: assigned.length });
    if (verified.length === 0) return fail("verification_missing", { task: id });
    if (verified.length > 1) return fail("verification_duplicate", { task: id, count: verified.length });

    const assignment = payloadOf(assigned[0]);
    const verification = payloadOf(verified[0]);
    if (!task.assignmentId) return fail("assignment_identity_missing", { task: id });
    if (!assignment.assignmentId) return fail("assignment_identity_missing", { event: "task.assigned", task: id });
    if (String(assignment.assignmentId) !== String(task.assignmentId)) {
      return fail("assignment_id_mismatch", { task: id, record: task.assignmentId, event: assignment.assignmentId });
    }
    if (!assignment.agentId || String(assignment.agentId) !== String(task.agentId)) {
      return fail("implementer_identity_mismatch", { task: id, record: task.agentId ?? null, event: assignment.agentId ?? null });
    }
    if (task.verifierAgentId && task.agentId && String(task.verifierAgentId) === String(task.agentId)) {
      return fail("verifier_not_independent", { task: id, agentId: task.agentId });
    }
    if (!verification.verifier || String(verification.verifier) !== String(task.verifierAgentId)) {
      return fail("verifier_identity_mismatch", { task: id, record: task.verifierAgentId ?? null, event: verification.verifier ?? null });
    }

    const assignedSeq = Number(assigned[0].seq);
    const verifiedSeq = Number(verified[0].seq);
    if (!(assignedSeq < verifiedSeq)) {
      return fail("task_event_order_invalid", { task: id, assignment: assignedSeq, verification: verifiedSeq });
    }
    if (completionIndex !== -1 && !(verifiedSeq < Number(events[completionIndex].seq))) {
      return fail("task_event_order_invalid", { task: id, verification: verifiedSeq, completion: Number(events[completionIndex].seq) });
    }
    if (Number(verification.tests?.failed || 0) > 0) {
      return fail("verification_result_failed", { task: id, failed: Number(verification.tests.failed) });
    }
    const taskFailed = events.some((event) => event.type === "task.failed" && String(payloadOf(event).taskId) === id);
    if (taskFailed) return fail("event_state_conflict", { task: id, event: "task.failed" });
  }

  // 3. Terminal state and task consistency.
  if (record.status !== "completed") return fail("mission_not_terminal", { status: record.status });
  const tasks = Array.isArray(record.tasks) ? record.tasks : [];
  if (tasks.length === 0) return fail("task_missing");
  if (verifiedEvents < tasks.length) return fail("event_missing", { event: "task.verified", expected: tasks.length, found: verifiedEvents });

  for (const task of tasks) {
    const id = task?.id || "?";
    if (task.status !== "completed") return fail("task_not_completed", { task: id, status: task.status });
    if (task.error) return fail("task_error_recorded", { task: id, error: String(task.error) });

    // 3. Identity: two different recorded agents.
    if (!task.agentId) return fail("worker_identity_missing", { task: id });
    if (!task.verifierAgentId) return fail("verifier_identity_missing", { task: id });
    if (task.verifierAgentId === task.agentId) return fail("verifier_not_independent", { task: id, agentId: task.agentId });

    // 4. Evidence presence.
    if (!Array.isArray(task.evidence) || task.evidence.length === 0) return fail("worker_evidence_missing", { task: id });
    if (!Array.isArray(task.verificationEvidence) || task.verificationEvidence.length === 0) return fail("verifier_evidence_missing", { task: id });

    // 5. The verifier's own recomputation, and no failed check.
    const flags = task.verificationEvidence.map(String);
    if (!flags.includes("verifier:recomputed=true") || !flags.includes("verifier:evidence_match=true")) {
      return fail("verifier_did_not_recompute", { task: id });
    }
    if (flags.some((flag) => flag === "verifier:recomputed=false" || flag === "verifier:evidence_match=false")) {
      return fail("verifier_did_not_recompute", { task: id });
    }
    const failed = Number(task.tests?.failed || 0);
    if (Number.isNaN(failed) || failed > 0) return fail("verification_result_failed", { task: id, failed });
    if (flags.some((flag) => flag.startsWith("verifier:artifact_failures="))) return fail("verification_result_failed", { task: id });

    // 6. Digest: the worker's claim must equal a fresh recomputation from the same tree.
    if (typeof recompute === "function") {
      const claimed = evidenceLine(task.evidence, "eng.tree_sha256=");
      if (!claimed) return fail("worker_evidence_digest_missing", { task: id });
      let fresh = null;
      try {
        fresh = evidenceLine(await recompute(task), "eng.tree_sha256=");
      } catch (error) {
        return fail("recompute_failed", { task: id, error: String(error?.message || error).slice(0, 120) });
      }
      if (!fresh) return fail("recompute_failed", { task: id, error: "no digest produced" });
      if (claimed !== fresh) return fail("worker_evidence_digest_mismatch", { task: id, claimed, recomputed: fresh });
    }
  }

  return {
    ok: true,
    code: null,
    missionId: record.id,
    status: record.status,
    tasks: tasks.map((task) => ({
      id: task.id,
      agentId: task.agentId,
      verifierAgentId: task.verifierAgentId,
      workerEvidence: task.evidence.length,
      verifierEvidence: task.verificationEvidence.length,
      digest: evidenceLine(task.evidence, "eng.tree_sha256=")
    })),
    events: { count: events.length, last: types[types.length - 1], sequence: seqs }
  };
}

/** Read a mission and its ordered events through a brand-new connection, then audit them. */
export async function auditFromDatabase({ dbPath, missionId, rootDir = process.cwd(), now = () => new Date().toISOString(), recompute = null } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const query = async (sql, params = []) => {
      const statement = db.prepare(sql);
      return /^\s*select/i.test(sql) ? statement.all(...params) : (statement.run(...params), [{ changes: 0 }]);
    };
    const store = createMissionRepository({ query, now });
    const mission = await store.get(missionId);
    if (!mission) return fail("mission_missing");
    const events = await store.events(missionId);
    const kit = typeof recompute === "function"
      ? null
      : createWorkerExecutors({ rootDir, artifactsDir: path.join(rootDir, ".scratch", "audit-artifacts") });
    const recomputeEvidence = recompute || (async (task) => {
      const outcome = await kit.compute({ kind: "repo-analysis", dirs: ["tests"], taskId: task.id });
      return outcome?.evidence || null;
    });
    return await auditDurableMission({ mission, events, recompute: recomputeEvidence });
  } finally {
    db.close();
  }
}

function parseArgs(argv) {
  const args = { db: null, mission: null, root: process.cwd() };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--db") args.db = argv[++index] || null;
    else if (argv[index] === "--mission") args.mission = argv[++index] || null;
    else if (argv[index] === "--root") args.root = argv[++index] || args.root;
  }
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.db || !args.mission) {
    console.error("usage: node scripts/durable-mission-evidence.mjs --db <sqlite-path> --mission <id> [--root <repo>]");
    process.exitCode = 2;
  } else {
    const result = await auditFromDatabase({ dbPath: args.db, missionId: args.mission, rootDir: args.root });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }
}
