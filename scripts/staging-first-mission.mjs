#!/usr/bin/env node
/**
 * The first verified staging mission.
 *
 * Submits ONE bounded, read-only mission to the deployed staging service, follows it to a terminal
 * state, and reports whether it completed with independent verification. It cannot deploy, migrate,
 * tick the scheduler, enable recurring execution, activate a provider, notify anyone, publish, or
 * spend money. Every request is authenticated with a credential read from the environment only.
 *
 * What the mission asks for: analyse the repository tests tree with the in-process read-only worker
 * (`worker-engineering` → `eng.repo`), and let the separate recompute verifier (`worker-verifier` →
 * `verifier.recompute`) independently re-run the same deterministic analysis. Both read a fixed set
 * of files inside the checkout. No network, no shell, no write, no external action.
 *
 * A mission that is blocked, fails, or completes without a different agent's verification is
 * reported as such. It is never promoted to verified.
 *
 * Usage:
 *   node scripts/staging-first-mission.mjs --check
 *   HABITAT_AX_COMMAND_TOKEN=... node scripts/staging-first-mission.mjs --all
 *   HABITAT_AX_COMMAND_TOKEN=... node scripts/staging-first-mission.mjs --evidence --mission <id>
 *
 * Exit codes: 0 verified · 1 not verified (report written) · 2 unreachable · 3 refused · 4 credential missing.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
export const PRODUCTION_HOSTS = ["habitat-1-szzd.onrender.com", "habitat-1.onrender.com"];
export const DEFAULT_BASE = "https://" + STAGING_HOST;
export const REPORT_PATH = ".scratch/mission-056/first-mission.json";
export const IDEMPOTENCY_KEY = String(process.env.HABITAT_MISSION_IDEMPOTENCY_KEY || "").trim() || "staging-first-mission-v1";

export const VERIFIED = "VERIFIED_INDEPENDENT_RESULT";
export const BLOCKED = "BLOCKED";
export const DEGRADED = "DEGRADED";

const TERMINAL = new Set(["completed", "failed", "blocked", "cancelled"]);

export function resolveOrigin(raw) {
  let url;
  try {
    url = new URL(String(raw || DEFAULT_BASE).trim());
  } catch {
    return { ok: false, code: "invalid_base_url" };
  }
  if (url.protocol !== "https:") return { ok: false, code: "https_required" };
  if (PRODUCTION_HOSTS.includes(url.hostname)) return { ok: false, code: "refuses_production" };
  if (url.hostname !== STAGING_HOST) return { ok: false, code: "not_the_staging_host" };
  return { ok: true, origin: url.origin };
}

/**
 * The mission body. `requires` names a capability the mission executor map actually mounts; an
 * unexecutable capability would only produce executor_unavailable later.
 */
/** Validate the live process identity before any mission submission or scheduler-related action. */
export function validateStagingIdentity(status, expectedCommit = null, { requireExpectedCommit = false } = {}) {
  const env = status?.components?.environment || null;
  if (!status || typeof status !== "object") return { ok: false, code: "system_status_unavailable" };
  if (env?.name !== "staging" || env?.marked !== true || env?.databaseGuardActive !== true || env?.productionDatabaseRefused !== false) {
    return { ok: false, code: "staging_identity_not_confirmed", evidence: { name: env?.name ?? null, marked: env?.marked ?? null, databaseGuardActive: env?.databaseGuardActive ?? null, productionDatabaseRefused: env?.productionDatabaseRefused ?? null } };
  }
  const commit = typeof status.commit === "string" ? status.commit.trim() : "";
  if (!commit) return { ok: false, code: "deployed_commit_missing" };
  if (requireExpectedCommit && !String(expectedCommit || "").trim()) return { ok: false, code: "expected_staging_commit_required", evidence: { commit } };
  if (expectedCommit && commit !== String(expectedCommit).trim()) {
    return { ok: false, code: "deployed_commit_mismatch", evidence: { commit, expectedCommit: String(expectedCommit).trim() } };
  }
  return { ok: true, commit, environment: { name: env.name, marked: env.marked, databaseGuardActive: env.databaseGuardActive } };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

export function sameMissionReadback(first, second) {
  if (!first?.mission || !second?.mission) return false;
  return JSON.stringify(stable({ mission: first.mission, events: first.events || [] })) ===
    JSON.stringify(stable({ mission: second.mission, events: second.events || [] }));
}

export function missionPayload() {
  return {
    objective: "Analyse the repository tests tree and report deterministic evidence for the first staging mission",
    acceptanceCriteria: ["The repository tests tree is analysed and its evidence is independently recomputed"],
    tasks: [
      {
        id: "t1",
        title: "Analyse the repository tests tree",
        requires: ["engineering"],
        dependsOn: [],
        criteria: [0]
      }
    ],
    constraints: ["read-only", "no external action", "no deploy", "no spend"],
    project: "staging-acceptance",
    idempotencyKey: IDEMPOTENCY_KEY
  };
}

/**
 * The recovery-proof mission. It is deliberately THREE chained tasks of the same read-only work, one more
 * than a single tick runs (the engine's maxTasksPerRun). One tick therefore ends with a durable,
 * incomplete mission and real work still queued; only a later tick may recover and finish the rest.
 * Nothing here writes, deploys, spends or reaches the network beyond the staging service itself.
 */
export function recoveryPayload() {
  return {
    objective: "Analyse the repository tests tree in two ordered tasks to prove staging interruption recovery",
    acceptanceCriteria: [
      "The repository tests tree is analysed and its evidence is independently recomputed",
      "The second task runs only after the first task is completed and verified",
      "The third task runs only after the second task is completed and verified"
    ],
    tasks: [
      {
        id: "t1",
        title: "Analyse the repository tests tree (checkpoint task)",
        requires: ["engineering"],
        dependsOn: [],
        criteria: [0]
      },
      {
        id: "t2",
        title: "Analyse the same repository tests tree after the checkpoint",
        requires: ["engineering"],
        dependsOn: ["t1"],
        criteria: [1]
      },
      {
        id: "t3",
        title: "Analyse the same repository tests tree after the bounded stop",
        requires: ["engineering"],
        dependsOn: ["t2"],
        criteria: [2]
      }
    ],
    constraints: ["read-only", "no external action", "no deploy", "no spend"],
    project: "staging-recovery",
    idempotencyKey: IDEMPOTENCY_KEY
  };
}

/**
 * The verifier's own recomputation, not a suite count: a read-only analysis task runs no test suite
 * (`tests.ran` is 0 by design), so the durable proof is that the verifier re-derived the evidence
 * itself and it matched.
 */
export function independentlyRecomputed(verificationEvidence) {
  const flags = (Array.isArray(verificationEvidence) ? verificationEvidence : []).map(String);
  return flags.includes("verifier:recomputed=true") &&
    flags.includes("verifier:evidence_match=true") &&
    !flags.some((flag) => flag === "verifier:recomputed=false" || flag === "verifier:evidence_match=false");
}

/**
 * Decide the outcome from what the service returned, never from what the submitter intended.
 * A completed task counts only when a different agent verified it with its own recomputed evidence
 * and no check failed.
 */
export function classifyMission({ mission = null, events = [] } = {}) {
  const degraded = (code, detail, tasks = []) => ({ state: DEGRADED, code, detail, tasks, verifiedTaskIds: [] });
  if (!mission) return { state: BLOCKED, code: "mission_not_returned", detail: "The service did not return a mission.", tasks: [], events: [] };
  const sourceTasks = Array.isArray(mission.tasks) ? mission.tasks : [];
  const tasks = sourceTasks.map((task) => ({
    id: task.id,
    status: task.status,
    agentId: task.agentId || null,
    assignmentId: task.assignmentId || null,
    verifierAgentId: task.verifierAgentId || null,
    evidenceCount: Array.isArray(task.evidence) ? task.evidence.length : 0,
    verificationEvidenceCount: Array.isArray(task.verificationEvidence) ? task.verificationEvidence.length : 0,
    recomputed: independentlyRecomputed(task.verificationEvidence),
    tests: task.tests || null,
    error: task.error || null
  }));
  const base = { tasks, verifiedTaskIds: [], eventCount: Array.isArray(events) ? events.length : 0 };
  if (mission.status !== "completed") {
    if (TERMINAL.has(mission.status)) return { ...base, state: BLOCKED, code: "mission_" + mission.status, detail: "The mission reached " + mission.status + ": " + (tasks.filter((task) => task.error).map((task) => task.id + "=" + task.error).join(", ") || "no task error recorded") };
    return { ...base, state: BLOCKED, code: "mission_not_terminal", detail: "The mission is still " + String(mission.status || "unknown") + "." };
  }
  if (!sourceTasks.length) return degraded("task_missing", "A completed mission contains no tasks.", tasks);
  const ids = sourceTasks.map((task) => String(task?.id || ""));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) return degraded("task_identity_invalid", "Task identities are missing or duplicated.", tasks);
  if (!Array.isArray(events) || !events.length) return degraded("events_missing", "The mission event stream is missing.", tasks);
  const seqs = events.map((event) => Number(event?.seq));
  if (seqs.some((seq) => !Number.isInteger(seq) || seq <= 0) || seqs.some((seq, i) => i > 0 && seq <= seqs[i - 1])) {
    return degraded("event_order_invalid", "The event sequence is invalid or not strictly increasing.", tasks);
  }
  const payload = (event) => event?.payload && typeof event.payload === "object" ? event.payload : event;
  const types = events.map((event) => String(event?.type || ""));
  let anchorCursor = 0;
  for (const anchor of ["mission.planned", "mission.run", "task.assigned", "task.verified", "mission.completed"]) {
    const found = types.indexOf(anchor, anchorCursor);
    if (found < 0) return degraded("event_anchor_missing", "The ordered event stream is missing " + anchor + ".", tasks);
    anchorCursor = found + 1;
  }
  const completed = events.filter((event) => event?.type === "mission.completed");
  if (completed.length !== 1) return degraded("completion_event_invalid", "Exactly one mission.completed event is required.", tasks);
  if (events.some((event) => event?.type === "task.failed")) return degraded("task_failure_event", "A task.failed event conflicts with mission completion.", tasks);
  const completionSeq = Number(completed[0].seq);
  const verifiedTaskIds = [];
  for (const task of sourceTasks) {
    const id = String(task.id);
    if (task.status !== "completed" || task.error) return degraded("task_not_completed", "Task " + id + " is not cleanly completed.", tasks);
    if (!task.agentId || !task.assignmentId || !task.verifierAgentId || task.agentId === task.verifierAgentId) {
      return degraded("task_identity_invalid", "Task " + id + " lacks distinct worker, assignment and verifier identities.", tasks);
    }
    if (!Array.isArray(task.evidence) || task.evidence.length === 0 || !Array.isArray(task.verificationEvidence) || task.verificationEvidence.length === 0) {
      return degraded("task_evidence_missing", "Task " + id + " lacks worker or verifier evidence.", tasks);
    }
    if (!independentlyRecomputed(task.verificationEvidence)) return degraded("verification_not_independent", "Task " + id + " lacks successful independent recomputation.", tasks);
    const testCounts = task.tests;
    if (!testCounts || !["ran", "passed", "failed"].every((key) => Number.isInteger(testCounts[key]) && Number.isFinite(testCounts[key]) && testCounts[key] >= 0) ||
        testCounts.passed + testCounts.failed > testCounts.ran || testCounts.failed !== 0) {
      return degraded("verification_test_evidence_invalid", "Task " + id + " must carry explicit, consistent ran/passed/failed counters with zero failures.", tasks);
    }
    const assignments = events.filter((event) => event?.type === "task.assigned" && String(payload(event).taskId || "") === id);
    const matchingAssignments = assignments.filter((event) =>
      String(payload(event).agentId || "") === String(task.agentId) &&
      String(payload(event).assignmentId || "") === String(task.assignmentId));
    if (matchingAssignments.length !== 1 || assignments[assignments.length - 1] !== matchingAssignments[0]) {
      return degraded("assignment_event_identity_invalid", "The final assignment event for task " + id + " must match its durable worker and assignment identity.", tasks);
    }
    const verifications = events.filter((event) => event?.type === "task.verified" && String(payload(event).taskId || "") === id);
    if (verifications.length !== 1) return degraded("verification_event_count_invalid", "Task " + id + " must have exactly one verification event.", tasks);
    const verification = payload(verifications[0]);
    if (String(verification.agentId || "") !== String(task.agentId) ||
        String(verification.assignmentId || "") !== String(task.assignmentId) ||
        String(verification.verifier || "") !== String(task.verifierAgentId)) {
      return degraded("verification_event_identity_invalid", "Task " + id + " verification event does not match its worker, assignment and verifier.", tasks);
    }
    if (Number(matchingAssignments[0].seq) >= Number(verifications[0].seq) || Number(verifications[0].seq) >= completionSeq) {
      return degraded("event_order_invalid", "Task " + id + " must be assigned before verification and verified before mission completion.", tasks);
    }
    const eventTests = verification.tests || {};
    if (eventTests.ran !== testCounts.ran || eventTests.passed !== testCounts.passed || eventTests.failed !== testCounts.failed) {
      return degraded("verification_event_test_evidence_mismatch", "Task " + id + " verification event counters do not match the task record.", tasks);
    }
    verifiedTaskIds.push(id);
  }
  const unknownTaskEvents = events.filter((event) => ["task.assigned", "task.verified"].includes(event?.type) && !ids.includes(String(payload(event).taskId || "")));
  if (unknownTaskEvents.length) return degraded("event_task_unknown", "The event stream contains an assignment or verification for an unknown task.", tasks);
  return { ...base, verifiedTaskIds, state: VERIFIED, code: null, detail: "Every task has matching durable assignment and verification events before mission completion, explicit passing counters, and independent recomputation." };
}

async function call(origin, pathname, { method = "GET", token = null, body = null, timeoutMs = 60_000 } = {}) {
  const headers = { accept: "application/json", "cache-control": "no-store" };
  if (token) headers.authorization = "Bearer " + token;
  if (body !== null) headers["content-type"] = "application/json";
  try {
    const response = await fetch(origin + pathname, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: response.status >= 200 && response.status < 300, status: response.status, json };
  } catch (error) {
    return { ok: false, status: 0, json: null, error: String(error?.message || error).slice(0, 160) };
  }
}

function parseArgs(argv) {
  const args = { phase: "all", mission: null, out: REPORT_PATH, timeoutMs: 240_000, pollMs: 5_000, recovery: false, base: process.env.STAGING_BASE_URL || DEFAULT_BASE };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (["--check", "--submit", "--poll", "--evidence", "--all", "--snapshot"].includes(item)) args.phase = item.slice(2);
    else if (item === "--recovery") args.recovery = true;
    else if (item === "--mission") args.mission = argv[++index] || null;
    else if (item === "--out") args.out = argv[++index] || REPORT_PATH;
    else if (item === "--timeout") args.timeoutMs = Math.max(10_000, Number(argv[++index]) || 240_000);
    else if (item === "--base") args.base = argv[++index] || args.base;
    else if (item === "--help" || item === "-h") args.help = true;
  }
  return args;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("node scripts/staging-first-mission.mjs [--all|--check|--submit|--poll|--evidence] [--mission id] [--timeout ms]");
    return 0;
  }
  const target = resolveOrigin(args.base);
  if (!target.ok) {
    console.error("refused: " + target.code);
    return 3;
  }
  const token = String(env.HABITAT_AX_COMMAND_TOKEN || "").trim();
  if (!token) {
    console.error("refused: HABITAT_AX_COMMAND_TOKEN is required; no unauthenticated mission is attempted");
    return 4;
  }

  const report = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    command: "node scripts/staging-first-mission.mjs",
    origin: target.origin,
    phase: args.phase,
    production: { touched: false, requestsToProductionHosts: 0 },
    tokenUsed: true,
    missionId: args.mission,
    submit: null,
    polls: [],
    mission: null,
    events: [],
    outcome: null
  };

  const status = await call(target.origin, "/system/status", { token, timeoutMs: 120_000 });
  const identity = status.ok ? validateStagingIdentity(status.json, env.HABITAT_EXPECTED_STAGING_COMMIT || null, {
    requireExpectedCommit: args.phase === "all" || args.phase === "submit"
  }) : { ok: false, code: status.error || "http_" + status.status };
  report.staging = status.ok
    ? { reachable: true, commit: status.json?.commit || null, environment: status.json?.components?.environment || null, identity }
    : { reachable: false, code: identity.code };
  if (!identity.ok) {
    report.outcome = { state: BLOCKED, code: identity.code, detail: "Live staging identity preflight failed; no mission request was sent." };
    await write(report, args.out);
    console.error("refused before mission request: " + identity.code);
    return 3;
  }

  if (args.phase === "check") {
    await write(report, args.out);
    console.log("staging: " + target.origin + " · commit " + (report.staging.commit || "unknown"));
    console.log("credential: present · no mission submitted (--check)");
    return report.staging.reachable ? 0 : 2;
  }

  // One read of an existing mission, with no follow and no judgement. This is what a checkpoint looks
  // like: the durable state is recorded as it is, even when the mission is still running.
  if (args.phase === "snapshot") {
    if (!args.mission) {
      console.error("refused: --snapshot requires --mission <id>");
      return 3;
    }
    report.missionId = args.mission;
    const read = await call(target.origin, "/ax/missions/" + encodeURIComponent(args.mission), { token, timeoutMs: 60_000 });
    if (!read.ok || !read.json?.mission) {
      report.outcome = { state: BLOCKED, code: read.json?.code || read.error || "http_" + read.status, detail: "The mission could not be read." };
      await write(report, args.out);
      console.error("mission read failed: " + report.outcome.code);
      return 1;
    }
    report.mission = read.json.mission;
    report.events = Array.isArray(read.json.events) ? read.json.events : [];
    report.outcome = {
      state: "SNAPSHOT",
      code: null,
      detail: "One read of the durable mission state; nothing was submitted, ticked or changed.",
      tasks: (report.mission.tasks || []).map((task) => ({
        id: task.id,
        status: task.status,
        agentId: task.agentId || null,
        assignmentId: task.assignmentId || null,
        verifierAgentId: task.verifierAgentId || null,
        evidenceCount: Array.isArray(task.evidence) ? task.evidence.length : 0,
        error: task.error || null
      }))
    };
    await write(report, args.out);
    console.log("staging: " + target.origin + " @ " + (report.staging.commit || "unknown"));
    console.log("mission: " + args.mission + " · status " + (report.mission.status || "unknown") + " · events " + report.events.length);
    for (const task of report.outcome.tasks) {
      console.log("  task " + task.id + " " + task.status + " agent=" + (task.agentId || "-") + " assignment=" + (task.assignmentId || "-") + " evidence=" + task.evidenceCount);
    }
    return 0;
  }

  if (args.phase === "all" || args.phase === "submit") {
    const payload = args.recovery ? recoveryPayload() : missionPayload();
    const submitted = await call(target.origin, "/ax/missions", { method: "POST", token, body: payload, timeoutMs: 120_000 });
    report.submit = { status: submitted.status, ok: submitted.ok, code: submitted.json?.code || null, replay: submitted.json?.replay === true, commandTaskId: submitted.json?.commandTaskId || null };
    if (!submitted.ok || !submitted.json?.mission?.missionId) {
      report.outcome = { state: BLOCKED, code: submitted.json?.code || submitted.error || "mission_submit_failed", detail: submitted.json?.error || null };
      await write(report, args.out);
      console.error("submit failed: " + report.outcome.code);
      return 1;
    }
    report.missionId = submitted.json.mission.missionId;
    report.mission = submitted.json.mission;
    if (args.phase === "submit") {
      // Queueing is the whole job here. Execution needs the owner's separate scheduler tick, so the
      // submit phase succeeds as soon as one mission is durably queued and identifiable.
      report.outcome = { state: "SUBMITTED", code: null, detail: "Mission queued; a scheduler tick is required before it can run.", tasks: [] };
      await write(report, args.out);
      console.log("mission: " + report.missionId + " submitted (status " + report.mission?.status + ") · report: " + args.out);
      return 0;
    }
  }

  if (args.phase === "all" || args.phase === "poll") {
    if (!report.missionId) {
      report.outcome = { state: BLOCKED, code: "mission_id_required", detail: "Pass --mission <id> to poll an existing mission.", tasks: [] };
      await write(report, args.out);
      return 1;
    }
    const deadline = Date.now() + args.timeoutMs;
    while (Date.now() < deadline) {
      const read = await call(target.origin, "/ax/missions/" + encodeURIComponent(report.missionId), { token, timeoutMs: 60_000 });
      if (read.ok && read.json?.mission) {
        report.mission = read.json.mission;
        report.events = Array.isArray(read.json.events) ? read.json.events : [];
        report.polls.push({ at: new Date().toISOString(), status: read.json.mission.status, taskStatuses: (read.json.mission.tasks || []).map((task) => task.id + ":" + task.status) });
        if (TERMINAL.has(read.json.mission.status)) break;
      } else {
        report.polls.push({ at: new Date().toISOString(), error: read.json?.code || read.error || "http_" + read.status });
      }
      await new Promise((resolve) => setTimeout(resolve, args.pollMs));
    }
  }

  report.outcome = classifyMission({ mission: report.mission, events: report.events });
  // Independent readback: a second GET must return the same terminal state and evidence.
  if (report.missionId) {
    const reread = await call(target.origin, "/ax/missions/" + encodeURIComponent(report.missionId), { token, timeoutMs: 60_000 });
    report.readback = reread.ok && reread.json?.mission
      ? { matched: sameMissionReadback({ mission: report.mission, events: report.events }, { mission: reread.json.mission, events: reread.json.events || [] }), status: reread.json.mission.status }
      : { matched: false, code: reread.json?.code || reread.error || "http_" + reread.status };
    if (report.readback.matched === false && report.outcome.state === VERIFIED) {
      report.outcome = { ...report.outcome, state: DEGRADED, code: "readback_mismatch", detail: "A second independent read did not return the same mission state." };
    }
  }

  // Durable artifact/evidence readback. This is read-only and never rewrites a mission: a failed
  // mission keeps the evidence it produced. A digest missing from an otherwise completed task is
  // reported, not repaired.
  const tasks = Array.isArray(report.mission?.tasks) ? report.mission.tasks : [];
  report.artifacts = {
    source: "mission.task.evidence (fresh GET, same terminal state)",
    tasks: tasks.map((task) => {
      const evidence = Array.isArray(task.evidence) ? task.evidence.map(String) : [];
      const verification = Array.isArray(task.verificationEvidence) ? task.verificationEvidence.map(String) : [];
      return {
        id: task.id,
        status: task.status,
        digest: evidence.find((line) => line.startsWith("eng.tree_sha256=")) || null,
        evidenceCount: evidence.length,
        verificationEvidenceCount: verification.length,
        recomputed: verification.includes("verifier:recomputed=true") && verification.includes("verifier:evidence_match=true")
      };
    })
  };
  const completedWithoutDigest = report.artifacts.tasks.filter((task) => task.status === "completed" && !task.digest);
  if (completedWithoutDigest.length > 0) {
    report.artifacts.warning = "completed task without a persisted evidence digest: " + completedWithoutDigest.map((task) => task.id).join(", ");
  }

  await write(report, args.out);
  console.log("staging: " + target.origin + (report.staging.commit ? " @ " + report.staging.commit : ""));
  console.log("mission: " + (report.missionId || "none") + " · status " + (report.mission?.status || "unknown") + " · " + report.outcome.state + (report.outcome.code ? " — " + report.outcome.code : ""));
  for (const task of report.outcome.tasks || []) {
    console.log("  task " + task.id + " " + task.status + " agent=" + (task.agentId || "-") + " verifier=" + (task.verifierAgentId || "-") + " evidence=" + task.evidenceCount + " recomputed=" + task.recomputed + " tests=" + JSON.stringify(task.tests) + (task.error ? " error=" + task.error : ""));
  }
  console.log("report: " + args.out);
  return report.outcome.state === VERIFIED ? 0 : 1;
}

async function write(report, out) {
  const file = path.join(process.cwd(), out);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(report, null, 2) + "\n", "utf8");
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = await main();
}
