#!/usr/bin/env node
/**
 * Gate 2R evidence collector.
 *
 * One read-only pass after a staging scheduler tick. It writes a durable bundle even when the tick
 * failed, the HTTP call timed out, or one of the reads failed, so a red workflow can never lose the
 * facts it was meant to record.
 *
 * What it reads (no writes, no ticks, no mission submission):
 *   - GET /system/status                      deployed commit, environment guard, required configuration
 *   - GET /ax/command/scheduler/status        limits, lock, last run, reaper window
 *   - GET /ax/missions/<id>                   durable mission state and its event stream
 *   - GET /ax/command/notifications?limit=20  inbox notifications (optional section)
 *   - SELECT against staging D1               tick ledger row, scheduler state, control plane, assignments
 *
 * It never contacts a production host and refuses a production database id. Every D1 statement is
 * checked to be a SELECT before it is sent.
 *
 * Exit codes: 0 accepted · 1 not accepted (bundle written) · 2 refused configuration · 3 refused target.
 *
 * Usage:
 *   node scripts/staging-tick-evidence.mjs --tick-response <file> --tick-http <file> \
 *     [--tick-error <file>] [--mission <id>] [--require-mission] \
 *     [--expected-commit <sha>] [--out .scratch/mission-072r/evidence]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  VERIFIED,
  classifyMission,
  resolveOrigin
} from "./staging-first-mission.mjs";

export const DEFAULT_EVIDENCE_DIR = ".scratch/mission-072r/evidence";

/** The staging database and the production database are not interchangeable. */
export const PRODUCTION_DATABASE_IDS = Object.freeze(["3a906029-bc64-4e2a-b648-163e34a2d502"]);

export const REQUIRED_SECTIONS = Object.freeze(["staging", "scheduler", "tick", "ledger", "schedulerState", "control"]);
export const OPTIONAL_SECTIONS = Object.freeze(["notifications"]);

const DEFAULT_TIMEOUT_MS = 60_000;

function clean(value, max = 240) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

/** Fail closed on anything that is not a read. The query is never trusted from the caller unchecked. */
export function assertSelect(sql) {
  const text = String(sql || "").trim();
  if (!/^select\b/i.test(text)) {
    const error = new Error("only SELECT statements are allowed against staging D1");
    error.code = "select_only";
    throw error;
  }
  return text;
}

export function stagingDatabaseRefusal(database) {
  const id = String(database || "").trim();
  if (!id) return "staging_database_required";
  if (PRODUCTION_DATABASE_IDS.includes(id)) return "refuses_production_database";
  return null;
}

async function defaultFetchJson(url, init = {}) {
  try {
    const response = await fetch(url, {
      ...init,
      signal: init.signal || AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.status >= 200 && response.status < 300, status: response.status, json, text: json ? null : clean(text, 400) };
  } catch (error) {
    return { ok: false, status: 0, json: null, error: clean(error?.message || error, 200) };
  }
}

export function createD1Client({ account, token, database, fetchJson = defaultFetchJson }) {
  const refusal = stagingDatabaseRefusal(database);
  if (refusal) {
    const error = new Error("staging D1 refused: " + refusal);
    error.code = refusal;
    throw error;
  }
  if (!account || !token) {
    const error = new Error("staging D1 needs an account id and an API token");
    error.code = "d1_credentials_missing";
    throw error;
  }
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) +
    "/d1/database/" + encodeURIComponent(database) + "/query";
  return {
    database,
    async query(sql) {
      const statement = assertSelect(sql);
      const response = await fetchJson(endpoint, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sql: statement })
      });
      if (!response.ok || response.json?.success !== true) {
        throw new Error("staging D1 query failed: " + (response.json?.errors?.[0]?.message || response.error || "http_" + response.status));
      }
      const rows = response.json.result?.[0]?.results;
      return Array.isArray(rows) ? rows : [];
    }
  };
}

function eventPayload(event) {
  if (event?.payload && typeof event.payload === "object") return event.payload;
  if (typeof event?.payload_json === "string") {
    try {
      return JSON.parse(event.payload_json);
    } catch {
      return {};
    }
  }
  return {};
}

function unique(list) {
  return [...new Set(list)];
}

/**
 * Decide the trial from the durable facts only. A failed or unreadable tick never becomes a pass.
 */
export function evaluateEvidence(input = {}) {
  const reasons = [];
  const notes = [];
  const sections = input.sections && typeof input.sections === "object" ? input.sections : {};
  const tick = input.tick || {};
  const response = tick.response || null;
  const ledger = input.ledger || null;
  const mission = input.mission || null;
  const missionClass = input.missionClass || null;
  const events = Array.isArray(input.events) ? input.events : [];
  const assignments = Array.isArray(input.assignments) ? input.assignments : [];
  const schedulerStatus = input.schedulerStatus || null;
  const schedulerState = input.schedulerState || null;
  const control = input.control || null;
  const staging = input.staging || null;
  const requireMission = input.requireMission === true;
  const expectedCommit = clean(input.expectedCommit, 64);

  const httpError = clean(tick.error, 200);
  const httpStatus = Number.isFinite(Number(tick.httpStatus)) ? Number(tick.httpStatus) : null;
  const tickVerdict = {
    httpStatus,
    httpError,
    ok: response?.ok === true,
    ran: response?.ran === true,
    outcome: clean(response?.bounded?.outcome || response?.outcome || ledger?.outcome, 40),
    code: clean(response?.code || response?.bounded?.code || ledger?.code, 60),
    tickId: clean(response?.tickId || response?.runId || response?.bounded?.runId, 120)
  };

  if (httpError) reasons.push("tick_request_failed");
  else if (httpStatus !== null && httpStatus !== 200) reasons.push("tick_http_" + httpStatus);
  if (!response) {
    if (!httpError && httpStatus === null) reasons.push("tick_response_missing");
  } else if (tickVerdict.ok !== true) {
    reasons.push("tick_" + (tickVerdict.code || "not_ok"));
  }
  if (tickVerdict.outcome && tickVerdict.outcome !== "ok") reasons.push("tick_outcome_" + tickVerdict.outcome);

  let ledgerMatches = null;
  if (!ledger) {
    reasons.push("ledger_missing");
  } else {
    ledgerMatches = tickVerdict.tickId ? ledger.run_id === tickVerdict.tickId : null;
    if (ledgerMatches === false) reasons.push("ledger_run_mismatch");
    if (ledger.outcome !== "ok") reasons.push("ledger_" + (clean(ledger.outcome, 30) || "unknown"));
    if (ledger.outcome === "running") reasons.push("ledger_not_closed");
    if (/unsettled/.test(String(ledger.detail || ""))) reasons.push("unsettled_work");
    if (/settled_after_deadline/.test(String(ledger.detail || ""))) notes.push("ledger recorded settled_after_deadline");
    if (/duration_exceeded/.test(String(ledger.code || ""))) reasons.push("ledger_duration_exceeded");
  }

  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const byType = new Map();
  for (const event of events) {
    const type = clean(event?.type, 60);
    if (type) byType.set(type, (byType.get(type) || 0) + 1);
  }
  const completedEvent = events.find((event) => event?.type === "mission.completed") || null;
  const completionAt = Date.parse(completedEvent?.at || mission?.updatedAt || "");
  const closedAt = Date.parse(ledger?.finished_at || "");
  let ledgerClosedAfterCompletion = null;
  if (Number.isFinite(completionAt) && Number.isFinite(closedAt)) {
    ledgerClosedAfterCompletion = closedAt >= completionAt;
    if (!ledgerClosedAfterCompletion) reasons.push("ledger_closed_before_mission_completed");
  }

  if (!mission) {
    if (requireMission) reasons.push("mission_missing");
    else notes.push("no mission was requested for this tick");
  } else {
    if (mission.status !== "completed") reasons.push("mission_" + (clean(mission.status, 40) || "unknown"));
    if (missionClass?.state !== VERIFIED) reasons.push("mission_not_verified");
    if ((byType.get("mission.completed") || 0) !== 1) reasons.push("completion_event_count:" + (byType.get("mission.completed") || 0));
    for (const task of tasks) {
      const taskId = clean(task?.id, 80);
      const assigned = events.filter((event) => event?.type === "task.assigned" && clean(eventPayload(event).taskId, 80) === taskId);
      const verified = events.filter((event) => event?.type === "task.verified" && clean(eventPayload(event).taskId, 80) === taskId);
      if (assigned.length !== 1) reasons.push("assignment_event_count:" + taskId + ":" + assigned.length);
      if (verified.length !== 1) reasons.push("verification_event_count:" + taskId + ":" + verified.length);
      const assignmentId = clean(task?.assignmentId, 80);
      if (!assignmentId) reasons.push("assignment_id_missing:" + taskId);
      const rows = assignmentId
        ? assignments.filter((row) => clean(row?.id, 80) === assignmentId)
        : [];
      if (rows.length !== 1) reasons.push("assignment_rows:" + taskId + ":" + rows.length);
      if (rows.some((row) => Number(row?.attempts) > 1)) reasons.push("assignment_attempts:" + taskId);
    }
    if (events.length >= 50) notes.push("the mission read returns at most 50 events; older duplicate checks are not visible");
  }

  const lockHolder = clean(schedulerStatus?.lock, 120);
  const stateLock = clean(schedulerState?.lock_owner, 120);
  if (lockHolder) reasons.push("scheduler_lock_held");
  if (stateLock) reasons.push("scheduler_state_lock_held");

  if (!control) reasons.push("control_plane_unreadable");
  else if (control.state !== "running") reasons.push("control_" + (clean(control.state, 30) || "unknown"));

  if (!staging) {
    reasons.push("staging_status_unreadable");
  } else {
    const environment = staging.components?.environment || null;
    if (environment?.name !== "staging" || environment?.marked !== true || environment?.databaseGuardActive !== true || environment?.productionDatabaseRefused !== false) {
      reasons.push("staging_identity_not_confirmed");
    }
    if (expectedCommit && staging.commit !== expectedCommit) reasons.push("deployed_commit_mismatch");
  }

  for (const name of REQUIRED_SECTIONS) {
    if (sections[name]?.ok !== true) reasons.push("evidence_incomplete:" + name);
  }
  if (requireMission) {
    for (const name of ["mission", "assignments"]) {
      if (sections[name]?.ok !== true) reasons.push("evidence_incomplete:" + name);
    }
  }

  const finalReasons = unique(reasons);
  const evidenceComplete = REQUIRED_SECTIONS.every((name) => sections[name]?.ok === true) &&
    (!requireMission || (sections.mission?.ok === true && sections.assignments?.ok === true));
  const accepted = finalReasons.length === 0 && evidenceComplete;
  const state = accepted ? "ACCEPTED" : (httpError || !response ? "INCONCLUSIVE" : "FAILED");

  return {
    state,
    accepted,
    evidenceComplete,
    tick: tickVerdict,
    ledgerMatches,
    ledgerClosedAfterCompletion,
    unsettled: /unsettled/.test(String(ledger?.detail || "")),
    duplicateExecution: finalReasons.some((reason) => /^(assignment_event_count|verification_event_count|assignment_rows|assignment_attempts|completion_event_count)/.test(reason)),
    reasons: finalReasons,
    notes
  };
}

async function readText(file) {
  if (!file) return null;
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

function summarize(bundle) {
  const verdict = bundle.verdict;
  const tick = bundle.tick;
  const ledger = bundle.ledger;
  const lines = [
    "# Gate 2R evidence",
    "",
    "Verdict: **" + verdict.state + "**",
    "",
    "| Fact | Value |",
    "| --- | --- |",
    "| Deployed commit | `" + (bundle.staging?.commit || "unreadable") + "` |",
    "| Tick id | `" + (tick.tickId || "unknown") + "` |",
    "| Tick response | `ok=" + String(tick.ok) + "` outcome `" + (tick.outcome || "-") + "` code `" + (tick.code || "-") + "` |",
    "| Tick request | HTTP " + String(tick.httpStatus ?? "-") + (tick.httpError ? " (" + tick.httpError + ")" : "") + " |",
    "| Ledger row | `" + (ledger?.outcome || "missing") + "` " + (ledger?.code || "") + " closed " + (ledger?.finished_at || "-") + " |",
    "| Mission | `" + (bundle.mission?.id || "none") + "` status `" + (bundle.mission?.status || "-") + "` |",
    "| Independent verification | `" + (bundle.verification?.state || "-") + "` |",
    "| Ledger closed at or after completion | " + String(bundle.reconciliation.ledgerClosedAfterCompletion) + " |",
    "| Tick bound at capture | `" + (bundle.scheduler?.limits?.maxTickDurationMs ?? "-") + "` ms |",
    "| Lock at capture | `" + (bundle.scheduler?.status?.lock || bundle.scheduler?.state?.lock_owner || "clear") + "` |",
    ""
  ];
  if (verdict.reasons.length) {
    lines.push("Reasons:", "");
    for (const reason of verdict.reasons) lines.push("- `" + reason + "`");
    lines.push("");
  }
  if (verdict.notes.length) {
    lines.push("Notes:", "");
    for (const note of verdict.notes) lines.push("- " + note);
    lines.push("");
  }
  const unavailable = Object.entries(bundle.sections || {})
    .filter(([, value]) => value.ok !== true)
    .map(([name, value]) => name + " (" + (value.code || "unavailable") + ")");
  if (unavailable.length) lines.push("Unavailable sections: " + unavailable.join(", "), "");
  return lines.join("\n");
}

/**
 * Collect the bundle. Each section is attempted independently; a failure is recorded, never thrown,
 * so the bundle is always written.
 */
export async function collectEvidence(options = {}) {
  const {
    base,
    token,
    schedulerToken = "",
    missionId = null,
    requireMission = false,
    expectedCommit = "",
    tickResponseFile = null,
    tickHttpFile = null,
    tickErrorFile = null,
    outDir = DEFAULT_EVIDENCE_DIR,
    d1 = null,
    fetchJson = defaultFetchJson,
    now = () => new Date().toISOString(),
    write = true
  } = options;
  const sections = {};
  const at = now();

  async function attempt(name, fn, { optional = false } = {}) {
    try {
      const value = await fn();
      sections[name] = { ok: true, optional };
      return value;
    } catch (error) {
      sections[name] = { ok: false, optional, code: clean(error?.code, 60) || "unavailable", error: clean(error?.message, 240) };
      return null;
    }
  }

  async function getJson(pathname, headers = {}) {
    const response = await fetchJson(base + pathname, { headers: { accept: "application/json", "cache-control": "no-store", ...headers } });
    if (!response.ok) {
      const error = new Error("GET " + pathname + " failed: " + (response.json?.code || response.error || "http_" + response.status));
      error.code = clean(response.json?.code, 60) || "http_" + response.status;
      throw error;
    }
    return response.json;
  }

  const auth = token ? { authorization: "Bearer " + token } : {};
  const schedulerAuth = schedulerToken ? { "x-scheduler-token": schedulerToken } : auth;

  const staging = await attempt("staging", () => getJson("/system/status", auth));
  const schedulerStatus = await attempt("scheduler", () => getJson("/ax/command/scheduler/status", schedulerAuth));
  const notifications = await attempt("notifications", () => getJson("/ax/command/notifications?limit=20", auth), { optional: true });

  const rawTick = await readText(tickResponseFile);
  let response = null;
  let parseError = null;
  if (rawTick) {
    try {
      response = JSON.parse(rawTick);
    } catch (error) {
      parseError = clean(error?.message, 120);
    }
  }
  const httpText = (await readText(tickHttpFile) || "").trim();
  const httpParsed = Number.parseInt(httpText, 10);
  const tick = {
    httpStatus: Number.isFinite(httpParsed) ? httpParsed : null,
    error: clean(await readText(tickErrorFile), 200) || (parseError ? "unparseable_tick_response: " + parseError : null),
    response,
    file: tickResponseFile || null
  };
  sections.tick = {
    ok: Boolean(response) && tick.error === null,
    optional: false,
    code: response ? (tick.error ? "tick_error_recorded" : null) : "tick_response_missing"
  };

  let ledger = null;
  let ledgerRows = [];
  let schedulerState = null;
  let control = null;
  let assignmentRows = [];
  let missionRows = [];

  if (d1) {
    ledgerRows = await attempt("ledger", () => d1.query(
      "SELECT run_id, lane, owner, started_at, finished_at, outcome, stage, code, detail, " +
      "tasks_claimed, tasks_completed, tasks_failed FROM habitat_ax_tick_runs " +
      "ORDER BY started_at DESC, rowid DESC LIMIT 5"
    )) || [];
    const wanted = clean(response?.tickId || response?.runId || response?.bounded?.runId, 120);
    ledger = (wanted && ledgerRows.find((row) => row.run_id === wanted)) || ledgerRows[0] || null;
    schedulerState = await attempt("schedulerState", async () => {
      const rows = await d1.query("SELECT id, enabled, interval_ms, consecutive_failures, lock_owner, lock_expires_at, updated_at FROM habitat_ax_scheduler_state WHERE id = 'global' LIMIT 1");
      if (!rows.length) throw new Error("the staging scheduler state row is missing");
      return rows[0];
    });
    control = await attempt("control", async () => {
      const rows = await d1.query("SELECT id, state, limits_json, version, updated_at FROM habitat_ax_execution_control WHERE id = 'global' LIMIT 1");
      if (!rows.length) throw new Error("the staging control plane row is missing");
      const row = rows[0];
      let limits = null;
      try { limits = JSON.parse(row.limits_json); } catch { limits = null; }
      return { state: row.state, version: row.version, updated_at: row.updated_at, limits };
    });
    missionRows = await attempt("missions", () => d1.query(
      "SELECT id, project, status, created_at, updated_at FROM habitat_ax_missions ORDER BY created_at DESC LIMIT 5"
    )) || [];
  } else {
    sections.ledger = { ok: false, optional: false, code: "d1_unavailable" };
    sections.schedulerState = { ok: false, optional: false, code: "d1_unavailable" };
    sections.control = { ok: false, optional: false, code: "d1_unavailable" };
    sections.missions = { ok: false, optional: false, code: "d1_unavailable" };
  }

  // Resolve the mission: the explicit id wins; otherwise the newest mission that the tick could have
  // advanced. The resolved id is recorded so a lost submit step never hides the mission.
  let resolvedMissionId = clean(missionId, 120);
  let missionSource = resolvedMissionId ? "argument" : null;
  if (!resolvedMissionId && missionRows.length) {
    const tickStart = Date.parse(ledger?.started_at || "");
    const candidate = missionRows.find((row) => !Number.isFinite(tickStart) || Date.parse(row.created_at || "") >= tickStart - 300_000);
    if (candidate) {
      resolvedMissionId = candidate.id;
      missionSource = "d1_latest_after_tick";
    }
  }

  let missionRead = null;
  let missionClass = null;
  if (resolvedMissionId) {
    missionRead = await attempt("mission", () => getJson("/ax/missions/" + encodeURIComponent(resolvedMissionId), auth));
    if (missionRead?.mission) {
      missionClass = classifyMission({ mission: missionRead.mission, events: Array.isArray(missionRead.events) ? missionRead.events : [] });
    } else {
      sections.mission = { ok: false, optional: !requireMission, code: "mission_missing" };
    }
    if (d1) {
      assignmentRows = await attempt("assignments", async () => {
        const rows = await d1.query("SELECT id, task_id, agent_id, state, attempts, assigned_at, updated_at FROM habitat_ax_worker_assignments ORDER BY assigned_at DESC LIMIT 50");
        // The mission id lives in the durable record; only the identifying fields are kept and no
        // raw record is written to the bundle.
        return rows.map((row) => ({
          id: row.id,
          task_id: row.task_id,
          agent_id: row.agent_id,
          state: row.state,
          attempts: row.attempts,
          assigned_at: row.assigned_at,
          updated_at: row.updated_at
        }));
      }) || [];
    } else {
      sections.assignments = { ok: false, optional: false, code: "d1_unavailable" };
    }
  } else {
    sections.mission = { ok: false, optional: !requireMission, code: requireMission ? "mission_not_found" : "mission_not_requested" };
    sections.assignments = { ok: false, optional: !requireMission, code: "mission_not_requested" };
  }

  const mission = missionRead?.mission || null;
  const events = Array.isArray(missionRead?.events) ? missionRead.events : [];
  const verdict = evaluateEvidence({
    sections,
    tick,
    ledger,
    mission,
    missionClass,
    events,
    assignments: assignmentRows,
    schedulerStatus,
    schedulerState,
    control,
    staging,
    requireMission,
    expectedCommit
  });

  const notificationsList = Array.isArray(notifications?.notifications) ? notifications.notifications : [];
  const openRuns = ledgerRows.filter((row) => row.outcome === "running");
  const limits = control?.limits || (schedulerStatus?.limits && typeof schedulerStatus.limits === "object" ? schedulerStatus.limits : null);
  const bound = Number(limits?.maxTickDurationMs || schedulerStatus?.maxTickDurationMs || 0) || null;

  const bundle = {
    schemaVersion: 1,
    at,
    base,
    production: { touched: false, requestsToProductionHosts: 0 },
    staging: staging ? {
      commit: staging.commit || null,
      version: staging.version || null,
      generatedAt: staging.generatedAt || null,
      environment: staging.components?.environment || null,
      scheduler: staging.components?.scheduler || null,
      storage: staging.components?.storage || null,
      requiredConfigurationMissing: staging.requiredConfiguration?.missing || null
    } : null,
    tick,
    ledger,
    scheduler: {
      status: schedulerStatus ? {
        ok: schedulerStatus.ok ?? null,
        state: schedulerStatus.state ?? null,
        controlState: schedulerStatus.controlState ?? null,
        enabled: schedulerStatus.enabled ?? null,
        lock: schedulerStatus.lock ?? null,
        lastRun: schedulerStatus.lastRun ?? null,
        lastRunDurationMs: schedulerStatus.lastRunDurationMs ?? null,
        limits: schedulerStatus.limits || null
      } : null,
      state: schedulerState,
      openRuns,
      tickRunRows: ledgerRows,
      reaperWindowMs: bound === null ? null : bound + 10_000,
      limits
    },
    mission: {
      id: resolvedMissionId,
      source: missionSource,
      status: mission?.status || null,
      createdAt: mission?.createdAt || null,
      updatedAt: mission?.updatedAt || null,
      taskIds: (mission?.tasks || []).map((task) => task.id)
    },
    tasks: (mission?.tasks || []).map((task) => ({
      id: task.id,
      status: task.status,
      agentId: task.agentId || null,
      assignmentId: task.assignmentId || null,
      verifierAgentId: task.verifierAgentId || null,
      attempts: task.attempts ?? null,
      leaseId: task.leaseId || null,
      evidenceCount: Array.isArray(task.evidence) ? task.evidence.length : 0,
      verificationEvidence: Array.isArray(task.verificationEvidence) ? task.verificationEvidence : [],
      tests: task.tests || null,
      error: task.error || null
    })),
    events: events.map((event) => ({ seq: event.seq, at: event.at, type: event.type, payload: eventPayload(event) })),
    assignments: {
      rows: assignmentRows,
      missionRows
    },
    verification: {
      state: missionClass?.state || null,
      code: missionClass?.code || null,
      detail: missionClass?.detail || null,
      independentlyRecomputed: (mission?.tasks || []).every((task) =>
        Array.isArray(task.verificationEvidence) &&
        task.verificationEvidence.includes("verifier:recomputed=true") &&
        task.verificationEvidence.includes("verifier:evidence_match=true")
      )
    },
    notifications: {
      count: notificationsList.length,
      pending: notificationsList.filter((note) => note.status === "pending").length,
      recent: notificationsList.slice(0, 20).map((note) => ({
        id: note.id,
        type: note.type,
        severity: note.severity || null,
        status: note.status,
        createdAt: note.createdAt || note.created_at || null
      })),
      externalTransport: notifications?.externalTransport ?? null
    },
    workforce: {
      findings: Array.isArray(response?.result?.findings) ? response.result.findings.slice(0, 20) : [],
      workforce: response?.result?.workforce || null,
      improvement: response?.result?.improvement || null
    },
    reconciliation: {
      ledgerClosedAfterCompletion: verdict.ledgerClosedAfterCompletion,
      unsettled: verdict.unsettled,
      deadlineExceeded: /duration_exceeded/.test(String(ledger?.code || "")) || /duration_exceeded/.test(String(response?.code || "")),
      duplicateExecution: verdict.duplicateExecution,
      openRuns: openRuns.map((row) => row.run_id),
      lock: schedulerState?.lock_owner || schedulerStatus?.lock || null
    },
    sections,
    verdict
  };

  if (write) {
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "evidence.json"), JSON.stringify(bundle, null, 2) + "\n", "utf8");
    await writeFile(path.join(outDir, "verdict.json"), JSON.stringify({ at, ...verdict }, null, 2) + "\n", "utf8");
    await writeFile(path.join(outDir, "summary.md"), summarize(bundle) + "\n", "utf8");
  }
  return bundle;
}

function parseArgs(argv) {
  const args = {
    base: process.env.STAGING_BASE_URL || process.env.HABITAT_BASE_URL || "",
    mission: "",
    requireMission: false,
    expectedCommit: process.env.HABITAT_EXPECTED_STAGING_COMMIT || "",
    tickResponseFile: "",
    tickHttpFile: "",
    tickErrorFile: "",
    out: DEFAULT_EVIDENCE_DIR
  };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--require-mission") args.requireMission = true;
    else if (item === "--base") args.base = argv[++index] || args.base;
    else if (item === "--mission") args.mission = argv[++index] || "";
    else if (item === "--expected-commit") args.expectedCommit = argv[++index] || "";
    else if (item === "--tick-response") args.tickResponseFile = argv[++index] || "";
    else if (item === "--tick-http") args.tickHttpFile = argv[++index] || "";
    else if (item === "--tick-error") args.tickErrorFile = argv[++index] || "";
    else if (item === "--out") args.out = argv[++index] || args.out;
    else if (item === "--help" || item === "-h") args.help = true;
  }
  return args;
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("node scripts/staging-tick-evidence.mjs --tick-response <file> --tick-http <file> [--mission <id>] [--require-mission] [--expected-commit <sha>] [--out <dir>]");
    return 0;
  }
  const target = resolveOrigin(args.base);
  if (!target.ok) {
    console.error("refused: " + target.code + "; no evidence request was sent");
    return 3;
  }
  const token = String(env.HABITAT_AX_COMMAND_TOKEN || "").trim();
  if (!token) {
    console.error("refused: HABITAT_AX_COMMAND_TOKEN is required for authenticated evidence reads");
    return 2;
  }
  const database = String(env.HABITAT_STAGING_D1_DATABASE_ID || env.STAGING_DB || "").trim();
  const account = String(env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT || "").trim();
  const d1Token = String(env.HABITAT_D1_API_TOKEN || "").trim();
  const d1Refusal = stagingDatabaseRefusal(database);
  if (d1Refusal) {
    console.error("refused: " + d1Refusal + "; no evidence request was sent");
    return 2;
  }
  const d1 = deps.d1 || (account && d1Token
    ? createD1Client({ account, token: d1Token, database, fetchJson: deps.fetchJson || defaultFetchJson })
    : null);

  const bundle = await collectEvidence({
    base: target.origin,
    token,
    schedulerToken: String(env.AX_SCHEDULER_TOKEN || "").trim(),
    missionId: args.mission || null,
    requireMission: args.requireMission,
    expectedCommit: args.expectedCommit,
    tickResponseFile: args.tickResponseFile || null,
    tickHttpFile: args.tickHttpFile || null,
    tickErrorFile: args.tickErrorFile || null,
    outDir: args.out,
    d1,
    fetchJson: deps.fetchJson || defaultFetchJson,
    now: deps.now
  });

  const verdict = bundle.verdict;
  console.log("gate 2r evidence: " + verdict.state + " · evidenceComplete=" + verdict.evidenceComplete);
  console.log("tick: ok=" + verdict.tick.ok + " outcome=" + (verdict.tick.outcome || "-") + " code=" + (verdict.tick.code || "-") + " http=" + (verdict.tick.httpStatus ?? "-"));
  console.log("mission: " + (bundle.mission?.id || "none") + " · " + (bundle.mission?.status || "-") + " · " + (bundle.verification.state || "-"));
  for (const reason of verdict.reasons) console.log("  reason: " + reason);
  for (const note of verdict.notes) console.log("  note: " + note);
  console.log("bundle: " + path.join(args.out, "evidence.json"));
  return verdict.accepted ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = await main();
}
