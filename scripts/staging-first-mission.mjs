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
export const IDEMPOTENCY_KEY = "staging-first-mission-v1";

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
  if (!mission) {
    return { state: BLOCKED, code: "mission_not_returned", detail: "The service did not return a mission.", tasks: [], events: [] };
  }
  const tasks = (mission.tasks || []).map((task) => ({
    id: task.id,
    status: task.status,
    agentId: task.agentId || null,
    verifierAgentId: task.verifierAgentId || null,
    evidenceCount: Array.isArray(task.evidence) ? task.evidence.length : 0,
    verificationEvidenceCount: Array.isArray(task.verificationEvidence) ? task.verificationEvidence.length : 0,
    recomputed: independentlyRecomputed(task.verificationEvidence),
    tests: task.tests || null,
    error: task.error || null
  }));
  const verified = tasks.filter((task) =>
    task.status === "completed" &&
    task.verifierAgentId &&
    task.agentId &&
    task.verifierAgentId !== task.agentId &&
    task.evidenceCount > 0 &&
    task.recomputed === true &&
    Number(task.tests?.failed || 0) === 0
  );
  const verificationEvents = (events || []).filter((event) => event?.type === "task.verified");
  const base = { tasks, verifiedTaskIds: verified.map((task) => task.id), eventCount: (events || []).length, verificationEvents: verificationEvents.length };

  if (mission.status === "completed") {
    if (tasks.length > 0 && verified.length === tasks.length) {
      return { ...base, state: VERIFIED, code: null,       detail: "Every task completed and was verified by a different agent that re-derived the evidence." };
    }
    return {
      ...base,
      state: DEGRADED,
      code: "completed_without_independent_verification",
      detail: "The mission reported completed, but not every task carries an independent verifier that recomputed the evidence."
    };
  }
  if (TERMINAL.has(mission.status)) {
    return {
      ...base,
      state: BLOCKED,
      code: "mission_" + mission.status,
      detail: "The mission reached " + mission.status + ": " + (tasks.filter((task) => task.error).map((task) => task.id + "=" + task.error).join(", ") || "no task error recorded")
    };
  }
  return {
    ...base,
    state: BLOCKED,
    code: "mission_not_terminal",
    detail: "The mission is still " + String(mission.status || "unknown") + " and no scheduler tick advanced it within the window."
  };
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
  const args = { phase: "all", mission: null, out: REPORT_PATH, timeoutMs: 240_000, pollMs: 5_000, base: process.env.STAGING_BASE_URL || DEFAULT_BASE };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (["--check", "--submit", "--poll", "--evidence", "--all"].includes(item)) args.phase = item.slice(2);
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

  const status = await call(target.origin, "/system/status", { timeoutMs: 120_000 });
  report.staging = status.ok
    ? { reachable: true, commit: status.json?.commit || null, environment: status.json?.components?.environment || null }
    : { reachable: false, code: status.error || "http_" + status.status };

  if (args.phase === "check") {
    await write(report, args.out);
    console.log("staging: " + target.origin + " · commit " + (report.staging.commit || "unknown"));
    console.log("credential: present · no mission submitted (--check)");
    return report.staging.reachable ? 0 : 2;
  }

  if (args.phase === "all" || args.phase === "submit") {
    const submitted = await call(target.origin, "/ax/missions", { method: "POST", token, body: missionPayload(), timeoutMs: 120_000 });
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
      ? {
          matched: reread.json.mission.status === report.mission?.status &&
            JSON.stringify((reread.json.mission.tasks || []).map((task) => [task.id, task.status, task.verifierAgentId])) ===
            JSON.stringify((report.mission?.tasks || []).map((task) => [task.id, task.status, task.verifierAgentId])),
          status: reread.json.mission.status
        }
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
