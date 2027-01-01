#!/usr/bin/env node
/**
 * Staging read-only audit (Mission 080-R1).
 *
 * Produces a sanitized safety report from the non-production D1 database. This module cannot write:
 * every statement is a repository-authored constant, every statement is checked by
 * `assertReadOnlySql()` immediately before it is sent, and the CLI accepts no SQL, no table name and
 * no database id from its arguments. The only inputs are the three environment values the workflow
 * already holds and the output file paths.
 *
 * Read-only is a property of the SQL, not of the HTTP method: the Cloudflare D1 API requires `POST`
 * even for a `SELECT`, so the guard is applied to the statement text, not to the verb.
 */

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  sanitizeFindingKind,
  sanitizeFindingSeverity,
  sanitizeFindingTimestamp,
  sanitizeFindingTitle,
  sanitizeSchedulerEvidenceStatus,
  sanitizeTickId
} from "../ax-scheduler-findings.mjs";
import {
  STAGING_CLOUDFLARE_ACCOUNT_ID,
  STAGING_D1_DATABASE_ID,
  PRODUCTION_D1_DATABASE_ID,
  isPinnedProductionDatabaseId,
  isPinnedStagingAccountId,
  isPinnedStagingDatabaseId
} from "../staging-identity.mjs";
import { AUDIT_CRITICAL_TABLES, AUDIT_OPTIONAL_TABLES } from "./schema-contract.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

/** Tables whose absence changes the safety verdict. Defined once in scripts/schema-contract.mjs. */
export const CRITICAL_TABLES = AUDIT_CRITICAL_TABLES;

/** Optional tables: absence is reported, but it is expected before their migration is applied. */
export const OPTIONAL_TABLES = AUDIT_OPTIONAL_TABLES;

const INSPECTED_TABLES = Object.freeze([...CRITICAL_TABLES, ...OPTIONAL_TABLES]);

/**
 * Every statement this audit may send. Frozen and repository-authored: there is no code path that
 * accepts SQL from an argument, a file, an environment variable or a workflow input.
 */
export const READ_ONLY_SQL = Object.freeze({
  schema: "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'index') AND name LIKE 'habitat%' ORDER BY type, name",
  control: "SELECT key, value_json, updated_at, updated_by FROM habitat_ax_control_flags ORDER BY key LIMIT 10",
  scheduler: "SELECT id, record_json, revision, lease_expires_at, updated_at FROM habitat_ax_scheduler WHERE id = 'primary' LIMIT 1",
  schedulerFindingsSummary: "SELECT severity, COUNT(*) AS n FROM habitat_ax_scheduler_findings GROUP BY severity ORDER BY severity",
  schedulerFindingsRecent: "SELECT tick_id, seq, kind, severity, title, recorded_at FROM habitat_ax_scheduler_findings ORDER BY recorded_at DESC, tick_id DESC, seq DESC LIMIT 50",
  schedulerEvidenceStatus: "SELECT state, code, tick_id, recorded_at, updated_at, consecutive_failures FROM habitat_ax_scheduler_evidence_status WHERE id = 'primary' LIMIT 1",
  tickRuns: "SELECT run_id, lane, started_at, finished_at, outcome, stage, code, tasks_claimed, tasks_completed, tasks_failed FROM habitat_ax_tick_runs ORDER BY started_at DESC LIMIT 10",
  tickAuthorization: "SELECT run_id, execution_class, trigger, started_at FROM habitat_ax_tick_run_authorization ORDER BY started_at DESC LIMIT 10",
  supervisorState: "SELECT id, autonomy_level, updated_at, updated_by FROM habitat_ax_supervisor_state ORDER BY id LIMIT 5",
  supervisorCycles: "SELECT cycle_id, trigger, autonomy_level, started_at, finished_at, outcome, tasks_scanned, tasks_recovered FROM habitat_ax_supervisor_cycles ORDER BY started_at DESC LIMIT 5",
  leaseCounts: "SELECT state, COUNT(*) AS n FROM habitat_ax_workforce_leases GROUP BY state ORDER BY state",
  leaseOpen: "SELECT lease_id, task_id, worker_id, state, attempt, acquired_at, expires_at, released_at FROM habitat_ax_workforce_leases WHERE state IN ('active', 'uncertain') ORDER BY expires_at LIMIT 25",
  executionCounts: "SELECT state, COUNT(*) AS n FROM habitat_ax_workforce_executions GROUP BY state ORDER BY state",
  executionUncertain: "SELECT idempotency_key, mission_id, task_id, worker_id, lease_id, attempt, state, started_at, updated_at FROM habitat_ax_workforce_executions WHERE state = 'uncertain' ORDER BY updated_at LIMIT 25",
  workers: "SELECT worker_id, state, accepting, heartbeat_at, registered_at FROM habitat_ax_workforce_workers ORDER BY heartbeat_at DESC LIMIT 10",
  deliveryCounts: "SELECT state, COUNT(*) AS n FROM habitat_ax_task_deliveries GROUP BY state ORDER BY state",
  deliveryOpen: "SELECT delivery_id, kind, state, attempts, lease_expires_at, mission_id, updated_at FROM habitat_ax_task_deliveries WHERE state NOT IN ('completed', 'failed', 'cancelled') ORDER BY updated_at LIMIT 25",
  assignmentCounts: "SELECT state, COUNT(*) AS n FROM habitat_ax_worker_assignments GROUP BY state ORDER BY state",
  missionCounts: "SELECT status, COUNT(*) AS n FROM habitat_ax_missions GROUP BY status ORDER BY status",
  missionNonterminal: "SELECT id, project, status, updated_at FROM habitat_ax_missions WHERE status NOT IN ('completed', 'failed', 'cancelled') ORDER BY updated_at DESC LIMIT 25",
  objectiveCounts: "SELECT status, COUNT(*) AS n FROM habitat_ax_objectives GROUP BY status ORDER BY status",
  objectiveNonterminal: "SELECT id, project, status, updated_at FROM habitat_ax_objectives WHERE status NOT IN ('completed', 'failed', 'cancelled') ORDER BY updated_at DESC LIMIT 25",
  artifactCounts: "SELECT 'objects' AS kind, COUNT(*) AS n FROM habitat_ax_artifact_objects UNION ALL SELECT 'manifests', COUNT(*) FROM habitat_ax_artifact_manifests UNION ALL SELECT 'verifications', COUNT(*) FROM habitat_ax_artifact_verifications",
  artifactPending: "SELECT state, COUNT(*) AS n FROM habitat_ax_artifact_verifications GROUP BY state ORDER BY state",
  providerCounts: "SELECT state, COUNT(*) AS n FROM habitat_ax_provider_executions GROUP BY state ORDER BY state",
  recoveryCounts: "SELECT decision, applied, COUNT(*) AS n FROM habitat_ax_recovery_decisions GROUP BY decision, applied ORDER BY decision",
  uncertainEvents: "SELECT COUNT(*) AS n FROM habitat_ax_operational_events WHERE reason LIKE '%uncertain%'"
});

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|replace|create|alter|drop|attach|detach|vacuum|reindex|analyze|begin|commit|rollback|savepoint|upsert|truncate|grant|revoke|load_extension|writable_schema)\b/i;

/**
 * The runtime guard. It is applied to every statement, including the constants above, so a future
 * edit that introduces a write fails loudly instead of reaching the database.
 */
export function assertReadOnlySql(sql) {
  if (typeof sql !== "string") return { ok: false, code: "sql_not_a_string" };
  const text = sql.trim();
  if (!text) return { ok: false, code: "sql_empty" };
  if (text.length > 4000) return { ok: false, code: "sql_too_long" };
  if (text.includes(";")) return { ok: false, code: "multiple_statements" };
  if (text.includes("--") || text.includes("/*") || text.includes("*/")) return { ok: false, code: "sql_comment" };
  if (/^PRAGMA\s+table_info\s*\(\s*'[a-z0-9_]+'\s*\)$/i.test(text)) return { ok: true, kind: "pragma" };
  if (!/^SELECT\s/i.test(text)) return { ok: false, code: "statement_not_read_only" };
  if (FORBIDDEN_KEYWORDS.test(text)) return { ok: false, code: "forbidden_keyword" };
  return { ok: true, kind: "select" };
}

export function columnSql(table) {
  if (!/^[a-z0-9_]+$/.test(String(table))) throw new Error("invalid table name");
  // A SELECT over the table-valued pragma, rather than a bare PRAGMA: D1 accepts this form and the
  // statement is unambiguously a read.
  return "SELECT name, type FROM pragma_table_info('" + table + "')";
}

function text(value, max = 60) {
  const clean = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function iso(value) {
  return sanitizeFindingTimestamp(value);
}

function integer(value) {
  const number = Number(value);
  return Number.isFinite(number) && Number.isInteger(number) ? number : null;
}

function booleanOrNull(value) {
  if (value === true || value === 1 || value === "1") return true;
  if (value === false || value === 0 || value === "0") return false;
  return null;
}

function parseJson(value) {
  try {
    const parsed = JSON.parse(String(value ?? ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function counts(rows, key = "state") {
  return (rows || [])
    .map(row => ({ state: text(row?.[key], 40), n: integer(row?.n) ?? 0 }))
    .filter(row => row.state !== null);
}

/**
 * Cloudflare D1 HTTP reader. The token never leaves this closure: it is not returned, not logged and
 * not included in an error message.
 */
export function createD1Query({ accountId, databaseId, token, fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  if (!ACCOUNT_ID.test(String(accountId || ""))) throw new Error("invalid_account_id");
  if (!UUID.test(String(databaseId || ""))) throw new Error("invalid_database_id");
  if (!String(token || "").trim()) throw new Error("missing_token");
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/d1/database/" + databaseId + "/query";
  return async function query(sql) {
    const guard = assertReadOnlySql(sql);
    if (!guard.ok) throw new Error("read_only_guard_refused:" + guard.code);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ sql }),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      // A transport error can quote the request URL, which contains the account and database ids.
      // Only a bounded code reaches the caller, so nothing from the request can reach an artefact.
      throw new Error("d1_unreachable");
    }
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || body?.success === false) {
      // Cloudflare's message can echo fragments of the statement; report a bounded code only.
      throw new Error("d1_query_failed:http_" + response.status);
    }
    return Array.isArray(body?.result) ? body.result.flatMap(item => item?.results || []) : [];
  };
}

/** Collect the sanitized report. `query` is injected so tests never touch a network or a database. */
export async function collectAudit({ query, identity = {}, now = () => new Date().toISOString() } = {}) {
  if (typeof query !== "function") throw new TypeError("collectAudit needs a query function");
  const findings = [];
  const unreadable = [];

  const run = async (name, sql = READ_ONLY_SQL[name]) => {
    try {
      const rows = await query(sql);
      return { ok: true, rows: Array.isArray(rows) ? rows : [] };
    } catch (error) {
      const code = text(String(error?.message || error).replace(/^read_only_guard_refused:/, "guard_"), 80) || "query_failed";
      unreadable.push({ query: name, code });
      return { ok: false, rows: [], code };
    }
  };

  const schema = await run("schema");
  const tables = schema.ok
    ? [...new Set(schema.rows.filter(row => String(row.type) === "table").map(row => String(row.name)))]
    : [];
  const indexes = schema.ok
    ? schema.rows.filter(row => String(row.type) === "index").map(row => String(row.name))
    : [];
  if (!schema.ok) findings.push({ code: "schema_unreadable", severity: "critical", blocking: true });

  const criticalMissing = CRITICAL_TABLES.filter(name => !tables.includes(name));
  const optionalMissing = OPTIONAL_TABLES.filter(name => !tables.includes(name));
  for (const name of criticalMissing) {
    findings.push({ code: "critical_table_missing", severity: "critical", blocking: true, detail: name });
  }
  for (const name of optionalMissing) {
    findings.push({ code: "optional_table_missing", severity: "warning", blocking: false, detail: name });
  }

  const columns = {};
  for (const name of INSPECTED_TABLES) {
    if (!tables.includes(name)) { columns[name] = null; continue; }
    const result = await run("columns:" + name, columnSql(name));
    columns[name] = result.ok ? result.rows.map(row => ({ name: text(row.name, 64), type: text(row.type, 24) })) : null;
  }

  const present = name => tables.includes(name);

  // ---------------------------------------------------------------- control plane
  let control = { available: false, rows: [], state: null };
  if (present("habitat_ax_control_flags")) {
    const result = await run("control");
    const rows = result.rows.map(row => {
      const value = parseJson(row.value_json) || {};
      return {
        key: text(row.key, 40),
        state: ["running", "paused", "stopped"].includes(String(value.state)) ? String(value.state) : null,
        pausedAt: iso(value.pausedAt),
        stoppedAt: iso(value.stoppedAt),
        schedulerEnabled: booleanOrNull(value?.scheduler?.enabled),
        intervalMs: integer(value?.scheduler?.intervalMs),
        maxConcurrentTasks: integer(value?.limits?.maxConcurrentTasks),
        maxTaskDurationMs: integer(value?.limits?.maxTaskDurationMs),
        maxAttempts: integer(value?.limits?.maxAttempts),
        updatedAt: iso(row.updated_at)
      };
    });
    const primary = rows.find(row => row.state !== null) || rows[0] || null;
    control = { available: result.ok, rows, state: primary?.state || null };
    if (!result.ok) findings.push({ code: "control_unreadable", severity: "critical", blocking: true });
    else if (!primary || primary.state === null) findings.push({ code: "control_state_absent", severity: "critical", blocking: true });
  }

  // ---------------------------------------------------------------- scheduler
  let scheduler = { available: false };
  if (present("habitat_ax_scheduler")) {
    const result = await run("scheduler");
    const row = result.rows[0] || null;
    const record = row ? parseJson(row.record_json) : null;
    scheduler = {
      available: result.ok,
      present: row !== null,
      enabled: booleanOrNull(record?.enabled),
      intervalMs: integer(record?.intervalMs),
      consecutiveFailures: integer(record?.consecutiveFailures),
      lastRunAt: iso(record?.lastRunAt),
      lastOutcome: text(record?.lastOutcome, 40),
      revision: integer(row?.revision),
      leaseExpiresAt: iso(row?.lease_expires_at),
      updatedAt: iso(row?.updated_at)
    };
    if (!result.ok) findings.push({ code: "scheduler_unreadable", severity: "critical", blocking: true });
    else if (scheduler.enabled === true) findings.push({ code: "recurrence_enabled", severity: "critical", blocking: true });
  }

  // ---------------------------------------------------------------- scheduler finding evidence
  // Individual findings were not stored before migration 0039; the scheduler record keeps only a
  // summary. A missing table therefore means UNKNOWN, not zero, and history cannot be reconstructed.
  let schedulerEvidenceStatus = {
    available: false,
    state: "unknown",
    present: null,
    code: null,
    tickId: null,
    recordedAt: null,
    updatedAt: null,
    consecutiveFailures: null,
    detail: "The evidence-persistence status table is absent or unreadable; state is UNKNOWN."
  };
  if (present("habitat_ax_scheduler_evidence_status")) {
    const statusResult = await run("schedulerEvidenceStatus");
    if (statusResult.ok) {
      const row = statusResult.rows[0] || null;
      const sanitized = row ? sanitizeSchedulerEvidenceStatus(row) : null;
      schedulerEvidenceStatus = {
        available: true,
        state: sanitized ? sanitized.state : "none",
        present: Boolean(sanitized),
        code: sanitized?.code ?? null,
        tickId: sanitized?.tickId ?? null,
        recordedAt: sanitized?.recordedAt ?? null,
        updatedAt: sanitized?.updatedAt ?? null,
        consecutiveFailures: sanitized?.consecutiveFailures ?? null,
        detail: sanitized
          ? "Latest scheduler evidence persistence status (sanitized; durable after migration 0039)."
          : "No evidence persistence attempt has been recorded yet."
      };
    } else {
      schedulerEvidenceStatus.detail = "The evidence persistence status table could not be read; state is UNKNOWN.";
    }
  }
  let schedulerFindings = {
    available: false,
    state: "unknown",
    tablePresent: present("habitat_ax_scheduler_findings"),
    counts: [],
    total: null,
    recent: [],
    status: schedulerEvidenceStatus,
    historyComplete: false,
    historicalReconstruction: "not_possible",
    detail: "The finding-evidence table is absent or unreadable; scheduler finding history is UNKNOWN. Findings from ticks before migration 0039 were never stored individually and cannot be reconstructed."
  };
  if (present("habitat_ax_scheduler_findings")) {
    const summary = await run("schedulerFindingsSummary");
    const recent = await run("schedulerFindingsRecent");
    if (summary.ok && recent.ok) {
      const severityCounts = summary.rows.map(row => ({
        severity: sanitizeFindingSeverity(row.severity),
        n: integer(row.n) ?? 0
      }));
      const recentRows = recent.rows.slice(0, 50).map(row => ({
        tickId: sanitizeTickId(row.tick_id) || "invalid_tick",
        seq: integer(row.seq),
        kind: sanitizeFindingKind(row.kind),
        severity: sanitizeFindingSeverity(row.severity),
        title: sanitizeFindingTitle(row.title),
        recordedAt: iso(row.recorded_at)
      }));
      schedulerFindings = {
        available: true,
        state: "available",
        tablePresent: true,
        counts: severityCounts,
        total: severityCounts.reduce((sum, item) => sum + item.n, 0),
        recent: recentRows,
        status: schedulerEvidenceStatus,
        historyComplete: false,
        historicalReconstruction: "not_possible",
        detail: "Rows shown are only the durable findings recorded after migration 0039. Earlier ticks left only a summary in the scheduler record and cannot be reconstructed."
      };
    } else {
      schedulerFindings.detail = "The finding-evidence table could not be read; scheduler finding history is UNKNOWN.";
      schedulerFindings.status = schedulerEvidenceStatus;
    }
  }

  const tickRuns = present("habitat_ax_tick_runs") ? await run("tickRuns") : { ok: false, rows: [] };
  const tickAuthorization = present("habitat_ax_tick_run_authorization") ? await run("tickAuthorization") : { ok: false, rows: [] };

  // ---------------------------------------------------------------- supervisor
  let supervisor = { available: false };
  if (present("habitat_ax_supervisor_state")) {
    const result = await run("supervisorState");
    const row = result.rows[0] || null;
    const level = integer(row?.autonomy_level);
    supervisor = {
      available: result.ok,
      level,
      name: level === 0 ? "OBSERVE" : level === null ? null : "LEVEL_" + level,
      updatedAt: iso(row?.updated_at),
      updatedBy: text(row?.updated_by, 40),
      canMutateLeases: level !== null && level >= 1
    };
    if (!result.ok) findings.push({ code: "supervisor_unreadable", severity: "critical", blocking: true });
    if (level !== null && level > 0) findings.push({ code: "autonomy_above_observe", severity: "critical", blocking: true, detail: "level " + level });
  }
  const supervisorCycles = present("habitat_ax_supervisor_cycles") ? await run("supervisorCycles") : { ok: false, rows: [] };

  // ---------------------------------------------------------------- leases
  const leaseCounts = present("habitat_ax_workforce_leases") ? await run("leaseCounts") : { ok: false, rows: [] };
  const leaseOpen = present("habitat_ax_workforce_leases") ? await run("leaseOpen") : { ok: false, rows: [] };
  const activeLeases = leaseOpen.rows.filter(row => String(row.state) === "active").map(row => ({
    leaseId: text(row.lease_id, 48), taskId: text(row.task_id, 48), workerId: text(row.worker_id, 48),
    attempt: integer(row.attempt), acquiredAt: iso(row.acquired_at), expiresAt: iso(row.expires_at)
  }));

  // ---------------------------------------------------------------- executions
  const executionCounts = present("habitat_ax_workforce_executions") ? await run("executionCounts") : { ok: false, rows: [] };
  const executionUncertain = present("habitat_ax_workforce_executions") ? await run("executionUncertain") : { ok: false, rows: [] };
  const uncertainExecutions = executionUncertain.rows.map(row => ({
    key: text(row.idempotency_key, 64), missionId: text(row.mission_id, 48), taskId: text(row.task_id, 48),
    workerId: text(row.worker_id, 48), leaseId: text(row.lease_id, 48), attempt: integer(row.attempt),
    startedAt: iso(row.started_at), updatedAt: iso(row.updated_at)
  }));
  if (uncertainExecutions.length) {
    findings.push({ code: "uncertain_execution_present", severity: "critical", blocking: true, detail: String(uncertainExecutions.length) + " row(s)" });
  }

  // ---------------------------------------------------------------- workforce and queue
  const workers = present("habitat_ax_workforce_workers") ? await run("workers") : { ok: false, rows: [] };
  const workerRows = workers.rows.map(row => ({
    workerId: text(row.worker_id, 48), state: text(row.state, 24), accepting: booleanOrNull(row.accepting),
    heartbeatAt: iso(row.heartbeat_at), registeredAt: iso(row.registered_at)
  }));

  const deliveryCounts = present("habitat_ax_task_deliveries") ? await run("deliveryCounts") : { ok: false, rows: [] };
  const deliveryOpen = present("habitat_ax_task_deliveries") ? await run("deliveryOpen") : { ok: false, rows: [] };
  const assignmentCounts = present("habitat_ax_worker_assignments") ? await run("assignmentCounts") : { ok: false, rows: [] };

  // ---------------------------------------------------------------- missions, objectives, artifacts
  const missionCounts = present("habitat_ax_missions") ? await run("missionCounts") : { ok: false, rows: [] };
  const missionNonterminal = present("habitat_ax_missions") ? await run("missionNonterminal") : { ok: false, rows: [] };
  const objectiveCounts = present("habitat_ax_objectives") ? await run("objectiveCounts") : { ok: false, rows: [] };
  const objectiveNonterminal = present("habitat_ax_objectives") ? await run("objectiveNonterminal") : { ok: false, rows: [] };
  const artifactsPresent = present("habitat_ax_artifact_objects") && present("habitat_ax_artifact_manifests") && present("habitat_ax_artifact_verifications");
  const artifactCounts = artifactsPresent ? await run("artifactCounts") : { ok: false, rows: [] };
  const artifactPending = artifactsPresent ? await run("artifactPending") : { ok: false, rows: [] };
  if (!artifactsPresent) findings.push({ code: "artifact_schema_missing", severity: "critical", blocking: true });
  const providerCounts = present("habitat_ax_provider_executions") ? await run("providerCounts") : { ok: false, rows: [] };
  const recoveryCounts = present("habitat_ax_recovery_decisions") ? await run("recoveryCounts") : { ok: false, rows: [] };
  const uncertainEvents = present("habitat_ax_operational_events") ? await run("uncertainEvents") : { ok: false, rows: [] };

  if (unreadable.length) findings.push({ code: "queries_unreadable", severity: "warning", blocking: false, detail: unreadable.map(item => item.query).join(",") });

  const blocking = findings.filter(item => item.blocking);
  const report = {
    ok: blocking.length === 0,
    generatedAt: now(),
    identity: {
      accountSuffix: text(identity.accountSuffix, 8),
      databaseSuffix: text(identity.databaseSuffix, 8),
      stagingDiffersFromProduction: identity.stagingDiffersFromProduction === true,
      databaseIdMatchesPinnedStaging: identity.databaseIdMatchesPinnedStaging === true,
      accountIdMatchesPinnedStaging: identity.accountIdMatchesPinnedStaging === true,
      stagingIdentityPinned: identity.stagingIdentityPinned === true
    },
    schema: {
      tableCount: tables.length,
      indexCount: indexes.length,
      criticalTables: Object.fromEntries(CRITICAL_TABLES.map(name => [name, present(name)])),
      optionalTables: Object.fromEntries(OPTIONAL_TABLES.map(name => [name, present(name)])),
      columns
    },
    control,
    scheduler,
    schedulerFindings,
    tickRuns: { available: tickRuns.ok, runs: tickRuns.rows.map(row => ({
      runId: text(row.run_id, 48), lane: text(row.lane, 24), startedAt: iso(row.started_at), finishedAt: iso(row.finished_at),
      outcome: text(row.outcome, 24), stage: text(row.stage, 24), code: text(row.code, 40),
      claimed: integer(row.tasks_claimed), completed: integer(row.tasks_completed), failed: integer(row.tasks_failed)
    })) },
    tickAuthorization: {
      available: tickAuthorization.ok,
      tablePresent: present("habitat_ax_tick_run_authorization"),
      runs: tickAuthorization.rows.map(row => ({
        runId: text(row.run_id, 48), executionClass: text(row.execution_class, 16),
        trigger: text(row.trigger, 40), startedAt: iso(row.started_at)
      }))
    },
    supervisor: {
      ...supervisor,
      cycles: supervisorCycles.rows.map(row => ({
        cycleId: text(row.cycle_id, 48), trigger: text(row.trigger, 40), autonomyLevel: integer(row.autonomy_level),
        startedAt: iso(row.started_at), finishedAt: iso(row.finished_at), outcome: text(row.outcome, 40),
        tasksScanned: integer(row.tasks_scanned), tasksRecovered: integer(row.tasks_recovered)
      }))
    },
    leases: {
      available: leaseCounts.ok && leaseOpen.ok,
      counts: counts(leaseCounts.rows),
      open: leaseOpen.rows.map(row => ({
        leaseId: text(row.lease_id, 48), taskId: text(row.task_id, 48), workerId: text(row.worker_id, 48),
        state: text(row.state, 16), attempt: integer(row.attempt), expiresAt: iso(row.expires_at), releasedAt: iso(row.released_at)
      })),
      activeCount: activeLeases.length
    },
    executions: {
      available: executionCounts.ok && executionUncertain.ok,
      counts: counts(executionCounts.rows),
      uncertain: uncertainExecutions
    },
    workers: { available: workers.ok, rows: workerRows },
    deliveries: {
      available: deliveryCounts.ok && deliveryOpen.ok,
      counts: counts(deliveryCounts.rows),
      open: deliveryOpen.rows.map(row => ({
        deliveryId: text(row.delivery_id, 48), kind: text(row.kind, 24), state: text(row.state, 24),
        attempts: integer(row.attempts), missionId: text(row.mission_id, 48), updatedAt: iso(row.updated_at)
      }))
    },
    assignments: { available: assignmentCounts.ok, counts: counts(assignmentCounts.rows) },
    missions: {
      available: missionCounts.ok && missionNonterminal.ok,
      counts: counts(missionCounts.rows, "status"),
      nonterminal: missionNonterminal.rows.map(row => ({
        id: text(row.id, 48), project: text(row.project, 40), status: text(row.status, 24), updatedAt: iso(row.updated_at)
      }))
    },
    objectives: {
      available: objectiveCounts.ok && objectiveNonterminal.ok,
      counts: counts(objectiveCounts.rows, "status"),
      nonterminal: objectiveNonterminal.rows.map(row => ({
        id: text(row.id, 48), project: text(row.project, 40), status: text(row.status, 24), updatedAt: iso(row.updated_at)
      }))
    },
    artifacts: {
      available: artifactsPresent && artifactCounts.ok,
      counts: artifactCounts.rows.map(row => ({ kind: text(row.kind, 24), n: integer(row.n) ?? 0 })),
      verificationStates: counts(artifactPending.rows)
    },
    providerExecutions: { available: providerCounts.ok, counts: counts(providerCounts.rows) },
    recovery: {
      available: recoveryCounts.ok,
      decisions: recoveryCounts.rows.map(row => ({ decision: text(row.decision, 32), applied: booleanOrNull(row.applied), n: integer(row.n) ?? 0 }))
    },
    uncertainEventCount: uncertainEvents.ok ? integer(uncertainEvents.rows[0]?.n) ?? 0 : null,
    findings,
    unreadable
  };
  return report;
}

/** Markdown summary: counts and states only. No row text, no message content, no credentials. */
export function renderMarkdown(report) {
  const line = (label, value) => "- **" + label + ":** " + (value === null || value === undefined ? "unknown" : String(value));
  const stateCounts = rows => (rows || []).map(row => row.state + "=" + row.n).join(", ") || "none";
  const out = [];
  out.push("# Staging read-only audit");
  out.push("");
  out.push("Generated: " + report.generatedAt);
  out.push("Verdict: **" + (report.ok ? "NO BLOCKING FINDINGS" : "BLOCKING FINDINGS PRESENT") + "**");
  out.push("");
  out.push("## Identity");
  out.push(line("Account suffix", report.identity.accountSuffix));
  out.push(line("Database suffix", report.identity.databaseSuffix));
  out.push(line("Staging differs from production", report.identity.stagingDiffersFromProduction));
  out.push(line("Staging database matches pinned identity", report.identity.databaseIdMatchesPinnedStaging));
  out.push(line("Staging account matches pinned identity", report.identity.accountIdMatchesPinnedStaging));
  out.push("");
  out.push("## Control plane");
  out.push(line("State", report.control.state || "unreadable"));
  out.push(line("Scheduler recurrence enabled", report.scheduler.enabled));
  out.push(line("Scheduler interval (ms)", report.scheduler.intervalMs));
  out.push(line("Scheduler revision", report.scheduler.revision));
  out.push(line("Supervisor autonomy level", report.supervisor.level));
  out.push(line("Supervisor can mutate leases", report.supervisor.canMutateLeases));
  out.push("");
  out.push("## Scheduler finding evidence");
  out.push(line("Finding evidence state", report.schedulerFindings?.state || "unknown"));
  out.push(line("Stored findings total", report.schedulerFindings?.available ? report.schedulerFindings.total : "unknown"));
  out.push(line("Findings by severity", (report.schedulerFindings?.counts || []).map(item => item.severity + "=" + item.n).join(", ") || "unknown"));
  out.push(line("Historical reconstruction", "not possible for ticks before evidence storage"));
  out.push(line("Last evidence persistence state", report.schedulerFindings?.status?.state || "unknown"));
  out.push(line("Last evidence persistence code", report.schedulerFindings?.status?.code));
  out.push(line("Last evidence persistence tick", report.schedulerFindings?.status?.tickId));
  out.push(line("Consecutive evidence failures", report.schedulerFindings?.status?.consecutiveFailures));
  for (const finding of (report.schedulerFindings?.recent || [])) {
    out.push("- " + (finding.recordedAt || "unknown time") + " " + (finding.tickId || "unknown tick") + " " + (finding.kind || "unknown") + " (" + (finding.severity || "warning") + "): " + (finding.title || ""));
  }
  out.push("");
  out.push("## Execution");
  out.push(line("Lease states", stateCounts(report.leases.counts)));
  out.push(line("Active leases", report.leases.activeCount));
  out.push(line("Execution states", stateCounts(report.executions.counts)));
  out.push(line("Uncertain executions", report.executions.uncertain.length));
  out.push(line("Open deliveries", report.deliveries.open.length));
  out.push(line("Nonterminal missions", report.missions.nonterminal.length));
  out.push(line("Nonterminal objectives", report.objectives.nonterminal.length));
  out.push(line("Worker rows", report.workers.rows.length));
  out.push("");
  out.push("## Artifacts");
  out.push(line("Artifact counts", (report.artifacts.counts || []).map(item => item.kind + "=" + item.n).join(", ") || "schema missing"));
  out.push(line("Verification states", stateCounts(report.artifacts.verificationStates)));
  out.push("");
  out.push("## Findings");
  if (!report.findings.length) out.push("None.");
  for (const finding of report.findings) {
    out.push("- **" + finding.code + "** (" + finding.severity + (finding.blocking ? ", blocking" : "") + ")" + (finding.detail ? ": " + finding.detail : ""));
  }
  out.push("");
  out.push("_Read-only audit. Contains no message bodies, credentials or arbitrary rows._");
  out.push("");
  return out.join("\n");
}

/**
 * The dispatch gate, as one testable function. The workflow's bash mirrors these checks so a refusal
 * happens before any network client exists; the tests exercise this function directly.
 */
export function validateAuditGate({ confirm, actor, ref, stagingId, productionId, accountId, token } = {}) {
  if (String(confirm ?? "") !== "read-only-staging-audit") return { ok: false, code: "confirmation_required" };
  if (String(actor ?? "") !== "kushxwookiex420") return { ok: false, code: "actor_not_owner" };
  if (String(ref ?? "") !== "refs/heads/staging/integration") return { ok: false, code: "ref_not_staging" };
  const staging = String(stagingId ?? "").trim();
  const production = String(productionId ?? "").trim();
  if (!staging) return { ok: false, code: "staging_id_missing" };
  if (!UUID.test(staging)) return { ok: false, code: "staging_id_malformed" };
  if (!production) return { ok: false, code: "production_id_missing" };
  if (!UUID.test(production)) return { ok: false, code: "production_id_malformed" };
  if (staging.toLowerCase() === production.toLowerCase()) return { ok: false, code: "staging_equals_production" };
  if (!isPinnedProductionDatabaseId(production)) return { ok: false, code: "production_id_not_pinned" };
  if (!isPinnedStagingDatabaseId(staging)) return { ok: false, code: "staging_id_not_pinned" };
  const account = String(accountId ?? "").trim();
  if (!account) return { ok: false, code: "account_id_missing" };
  if (!ACCOUNT_ID.test(account)) return { ok: false, code: "account_id_malformed" };
  if (!isPinnedStagingAccountId(account)) return { ok: false, code: "account_id_not_pinned" };
  if (!String(token ?? "").trim()) return { ok: false, code: "token_missing" };
  return { ok: true };
}

/** Identity gate shared by the CLI and the tests. Values are compared, never printed. */
/** Sanitized identity evidence computed against the independently pinned staging identity. */
export function auditIdentityEvidence({ accountId, stagingId, productionId } = {}) {
  const account = String(accountId ?? "").trim();
  const staging = String(stagingId ?? "").trim();
  const production = String(productionId ?? "").trim();
  const stagingPinned = isPinnedStagingDatabaseId(staging);
  const accountPinned = isPinnedStagingAccountId(account);
  const productionPinned = isPinnedProductionDatabaseId(production);
  return {
    accountSuffix: account.slice(-6),
    databaseSuffix: staging.slice(-6),
    stagingDiffersFromProduction: Boolean(staging && production) && staging.toLowerCase() !== production.toLowerCase(),
    // Compared with the independently pinned identity, never with another env variable.
    databaseIdMatchesPinnedStaging: stagingPinned,
    accountIdMatchesPinnedStaging: accountPinned,
    productionGuardMatchesPinned: productionPinned,
    stagingIdentityPinned: stagingPinned && accountPinned && productionPinned && staging.toLowerCase() !== production.toLowerCase()
  };
}

export function validateIdentity({ accountId, stagingId, productionId, token } = {}) {
  if (!accountId) return { ok: false, code: "account_id_missing" };
  if (!ACCOUNT_ID.test(String(accountId))) return { ok: false, code: "account_id_malformed" };
  if (!stagingId) return { ok: false, code: "staging_id_missing" };
  if (!UUID.test(String(stagingId))) return { ok: false, code: "staging_id_malformed" };
  if (!productionId) return { ok: false, code: "production_id_missing" };
  if (!UUID.test(String(productionId))) return { ok: false, code: "production_id_malformed" };
  if (String(stagingId).toLowerCase() === String(productionId).toLowerCase()) return { ok: false, code: "staging_equals_production" };
  // Independent pin: configured values must match the established staging identity, never just each other.
  if (!isPinnedProductionDatabaseId(productionId)) return { ok: false, code: "production_id_not_pinned" };
  if (!isPinnedStagingDatabaseId(stagingId)) return { ok: false, code: "staging_id_not_pinned" };
  if (!isPinnedStagingAccountId(accountId)) return { ok: false, code: "account_id_not_pinned" };
  if (!token) return { ok: false, code: "token_missing" };
  return { ok: true };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const arg = name => {
    const index = process.argv.indexOf(name);
    return index > -1 ? process.argv[index + 1] : null;
  };
  const jsonPath = arg("--json") || "staging-readonly-audit.json";
  const markdownPath = arg("--markdown") || "staging-readonly-audit.md";
  const env = process.env;
  const identity = validateIdentity({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    stagingId: env.STAGING_D1_DATABASE_ID || env.HABITAT_STAGING_D1_DATABASE_ID,
    productionId: env.PRODUCTION_D1_DATABASE_ID || env.HABITAT_D1_DATABASE_ID,
    token: env.HABITAT_D1_API_TOKEN
  });
  if (!identity.ok) {
    console.error("staging_readonly_audit_refused:" + identity.code);
    process.exit(2);
  }
  const stagingId = String(env.STAGING_D1_DATABASE_ID || env.HABITAT_STAGING_D1_DATABASE_ID).trim();
  const query = createD1Query({
    accountId: String(env.CLOUDFLARE_ACCOUNT_ID).trim(),
    databaseId: stagingId,
    token: String(env.HABITAT_D1_API_TOKEN).trim()
  });
  try {
    const productionId = String(env.PRODUCTION_D1_DATABASE_ID || env.HABITAT_D1_DATABASE_ID).trim();
    const accountId = String(env.CLOUDFLARE_ACCOUNT_ID).trim();
    const report = await collectAudit({
      query,
      identity: auditIdentityEvidence({ accountId, stagingId, productionId })
    });
    await writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    await writeFile(markdownPath, renderMarkdown(report), "utf8");
    console.log("staging_readonly_audit:" + (report.ok ? "ok" : "blocking_findings") + ":" + report.findings.length);
  } catch (error) {
    console.error("staging_readonly_audit_failed:" + String(error?.message || "unknown").slice(0, 120));
    process.exit(1);
  }
}
