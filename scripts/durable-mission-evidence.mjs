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
export const UNIQUE_EVENTS = Object.freeze(["task.failed", "mission.completed"]);

const fail = (code, detail = null) => ({ ok: false, code, detail });

function evidenceLine(lines, prefix) {
  return (Array.isArray(lines) ? lines : []).map(String).find((line) => line.startsWith(prefix)) || null;
}

function eventPayload(event) {
  // Repository.events() flattens payload_json onto the event; accept nested payloads too for direct callers.
  return event?.payload && typeof event.payload === "object" ? event.payload : (event || {});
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
  for (const unique of ["task.failed", "mission.completed"]) {
    const occurrences = events.filter((event) => String(event.type) === unique);
    if (occurrences.length > 1) return fail("event_duplicate", { event: unique, count: occurrences.length });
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

  // 2. Terminal state and task consistency.
  if (record.status !== "completed") return fail("mission_not_terminal", { status: record.status });
  const tasks = Array.isArray(record.tasks) ? record.tasks : [];
  if (tasks.length === 0) return fail("task_missing");
  const taskIds = new Set(tasks.map((task) => String(task?.id || "")));
  if (taskIds.size !== tasks.length || taskIds.has("")) return fail("task_identity_invalid");
  for (const event of events.filter((item) => ["task.assigned", "task.verified"].includes(String(item.type)))) {
    const taskId = String(eventPayload(event).taskId || "");
    if (!taskIds.has(taskId)) return fail("event_task_unknown", { event: event.type, taskId: taskId || null });
  }
  const verificationEvents = events.filter((event) => String(event.type) === "task.verified");
  const verifiedTaskIds = new Set();
  for (const event of verificationEvents) {
    const taskId = String(eventPayload(event).taskId || "");
    if (verifiedTaskIds.has(taskId)) return fail("event_duplicate", { event: "task.verified", taskId });
    verifiedTaskIds.add(taskId);
  }
  if (verificationEvents.length !== tasks.length) {
    return fail("event_verification_count_invalid", { expected: tasks.length, found: verificationEvents.length });
  }
  if (typeof recompute !== "function") return fail("recompute_missing");

  // Completion is a single, durable fact. Every task's verification must be sealed by it: a
  // verification appended after completion is not evidence the mission was completed on, even when
  // the event stream is otherwise ordered and unique.
  const completions = events.filter((event) => String(event.type) === "mission.completed");
  if (completions.length === 0) return fail("event_missing", { event: "mission.completed" });
  if (completions.length > 1) return fail("event_duplicate", { event: "mission.completed", count: completions.length });
  const completionSeq = Number(completions[0].seq);

  for (const task of tasks) {
    const id = task?.id || "?";
    if (task.status !== "completed") return fail("task_not_completed", { task: id, status: task.status });
    if (task.error) return fail("task_error_recorded", { task: id, error: String(task.error) });

    // 3. Bind durable task identity to its final assignment and independent verification events.
    if (!task.agentId) return fail("worker_identity_missing", { task: id });
    if (!task.assignmentId) return fail("assignment_identity_missing", { task: id });
    if (!task.verifierAgentId) return fail("verifier_identity_missing", { task: id });
    if (task.verifierAgentId === task.agentId) return fail("verifier_not_independent", { task: id, agentId: task.agentId });
    const assignments = events.filter((event) => String(event.type) === "task.assigned" &&
      String(eventPayload(event).taskId || "") === String(id));
    const finalAssignments = assignments.filter((event) =>
      String(eventPayload(event).assignmentId || "") === String(task.assignmentId) &&
      String(eventPayload(event).agentId || "") === String(task.agentId));
    if (finalAssignments.length !== 1) {
      return fail("assignment_event_identity_invalid", { task: id, matching: finalAssignments.length });
    }
    const verifications = events.filter((event) => String(event.type) === "task.verified" &&
      String(eventPayload(event).taskId || "") === String(id));
    if (verifications.length !== 1) return fail("verification_event_count_invalid", { task: id, count: verifications.length });
    const verification = verifications[0];
    const verificationPayload = eventPayload(verification);
    if (String(verificationPayload.agentId || "") !== String(task.agentId) ||
        String(verificationPayload.assignmentId || "") !== String(task.assignmentId) ||
        String(verificationPayload.verifier || "") !== String(task.verifierAgentId)) {
      return fail("verification_event_identity_invalid", { task: id });
    }
    if (Number(verification.seq) <= Number(finalAssignments[0].seq)) {
      return fail("event_order_invalid", { task: id, event: "task.verified" });
    }
    if (!(Number(verification.seq) < completionSeq)) {
      return fail("event_order_invalid", { task: id, event: "mission.completed", verification: Number(verification.seq), completion: completionSeq });
    }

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
    const ran = task.tests?.ran;
    const passed = task.tests?.passed;
    const failed = task.tests?.failed;
    if (![ran, passed, failed].every((value) => Number.isInteger(value) && Number.isFinite(value) && value >= 0) ||
        passed + failed > ran) {
      return fail("verification_test_evidence_invalid", { task: id });
    }
    if (failed > 0) return fail("verification_result_failed", { task: id, failed });
    const eventTests = verificationPayload.tests;
    if (!eventTests || eventTests.ran !== ran || eventTests.passed !== passed || eventTests.failed !== failed) {
      return fail("verification_event_test_evidence_mismatch", { task: id });
    }
    if (flags.some((flag) => flag.startsWith("verifier:artifact_failures="))) return fail("verification_result_failed", { task: id });

    // 6. Digest: the worker's claim must equal a fresh recomputation from the same tree.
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
