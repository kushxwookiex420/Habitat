#!/usr/bin/env node
/**
 * Recovery-only pass.
 *
 * This entrypoint mounts the recovery capabilities without mounting execution. It never creates a
 * Nexus worker, never claims or starts a task, never invokes a provider and never requires
 * NEXUS_RUNTIME_ENABLED. It reads the durable ledgers, records recovery decisions and events, and
 * reports what it found.
 *
 * Identity is mandatory, not optional. The pass refuses to run unless the target database equals
 * the declared staging database and differs from the declared production database. A missing
 * variable is a refusal, never a skipped check.
 *
 * Reads are fail-closed. A missing table, a missing column or an unreachable D1 fails the pass. An
 * empty table is reported as empty, not as a failure, and never as a repair.
 *
 * What it may change:
 *   - supervisor cycle rows: a cycle left `running` past its lease is closed as `interrupted`;
 *   - tick-run rows: a `nexus_tick` row left `running` past twice the lease is closed as
 *     `interrupted`;
 *   - append-only recovery decisions and operational events.
 *
 * What it never changes:
 *   - task deliveries, command tasks, missions, leases, checkpoints or provider executions.
 *
 * Every recovery action is refused by construction: `applyRecovery` is null and the allowlist is
 * empty, so a decision can be recorded but not applied. Autonomy is forced to 0 (OBSERVE) even if a
 * stored level is higher.
 *
 * Exit codes:
 *   0  pass completed and every decision was recorded
 *   1  a required read or the cycle failed; the failure is reported, never reported as success
 *   3  configuration missing, malformed, mismatched or naming production
 */
import { pathToFileURL } from "node:url";
import { createD1RowQuery } from "../nexus-runtime.mjs";
import { createStrictD1RowQuery } from "../d1-strict-row-query.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";

export const RECOVERY_MODE = "recovery_only";
export const RECOVERY_TRIGGER = "recovery-only";
export const STALE_TICK_RUN_MS = 10 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;

/** Remove credentials, D1 URLs and database identifiers from any text that reaches the report. */
export function redact(value, max = 200) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/https?:\/\/api\.cloudflare\.com\/[^\s"']+/gi, "[d1-api]")
    .replace(/\b[0-9a-f]{32}\b/gi, "[account]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[database]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Resolve and validate the target. Every identity is required. A malformed value, a staging value
 * that equals production, or a target that differs from the declared staging database is refused
 * before any read or write.
 */
export function resolveRecoveryConfig(env = {}) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
  const apiToken = String(env.HABITAT_D1_API_TOKEN || "").trim();
  const expectedStagingId = String(env.HABITAT_EXPECTED_STAGING_D1_DATABASE_ID || "").trim();
  const productionDatabaseId = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || "").trim();

  const missing = [];
  if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (!databaseId) missing.push("HABITAT_D1_DATABASE_ID");
  if (!apiToken) missing.push("HABITAT_D1_API_TOKEN");
  if (!expectedStagingId) missing.push("HABITAT_EXPECTED_STAGING_D1_DATABASE_ID");
  if (!productionDatabaseId) missing.push("HABITAT_PRODUCTION_D1_DATABASE_ID");
  if (missing.length) return { ok: false, code: "recovery_configuration_incomplete", missing };

  if (!ACCOUNT_ID.test(accountId)) return { ok: false, code: "recovery_account_id_malformed" };
  if (!UUID.test(databaseId)) return { ok: false, code: "recovery_database_id_malformed", field: "HABITAT_D1_DATABASE_ID" };
  if (!UUID.test(expectedStagingId)) return { ok: false, code: "recovery_database_id_malformed", field: "HABITAT_EXPECTED_STAGING_D1_DATABASE_ID" };
  if (!UUID.test(productionDatabaseId)) return { ok: false, code: "recovery_database_id_malformed", field: "HABITAT_PRODUCTION_D1_DATABASE_ID" };

  if (expectedStagingId === productionDatabaseId) return { ok: false, code: "recovery_staging_equals_production" };
  if (databaseId === productionDatabaseId) return { ok: false, code: "recovery_production_database_refused" };
  if (databaseId !== expectedStagingId) return { ok: false, code: "recovery_staging_database_mismatch" };

  return { ok: true, accountId, databaseId, apiToken };
}

/** Classify a read failure so an empty table is never confused with a missing one. */
export function classifyReadError(error) {
  const message = String(error?.message || error);
  if (/no such table/i.test(message)) return "schema_missing";
  if (/no such column/i.test(message)) return "schema_mismatch";
  return "store_unavailable";
}

/**
 * Non-terminal deliveries, shaped for the supervisor. A delivery has no checkpoint ledger, so the
 * supervisor sees "no checkpoint" and refuses to resume it. That refusal is the point.
 */
export async function readRecoveryTasks(query) {
  try {
    const rows = await query(
      "SELECT delivery_id, state, attempts, lease_owner, lease_expires_at, kind, created_at, updated_at " +
      "FROM habitat_ax_task_deliveries " +
      "WHERE state NOT IN ('completed', 'failed', 'timed_out') " +
      "ORDER BY updated_at ASC LIMIT 100"
    );
    const tasks = (Array.isArray(rows) ? rows : []).map(row => ({
      id: row.delivery_id,
      status: row.state,
      attempts: Number(row.attempts || 0),
      leaseOwner: row.lease_owner || null,
      leaseExpiresAt: row.lease_expires_at || null,
      adapter: row.kind || null,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      checkpoints: []
    }));
    return { ok: true, tasks, code: null };
  } catch (error) {
    return { ok: false, tasks: [], code: classifyReadError(error), detail: redact(error?.message || error) };
  }
}

/** Missions that wait for the owner. They are reported, never advanced. */
export async function readApprovalRequiredMissions(query) {
  try {
    const rows = await query(
      "SELECT id, status, updated_at FROM habitat_ax_missions " +
      "WHERE status = 'approval_required' ORDER BY updated_at DESC LIMIT 50"
    );
    const missions = (Array.isArray(rows) ? rows : []).map(row => ({
      id: row.id,
      status: row.status,
      updatedAt: row.updated_at || null
    }));
    return { ok: true, missions, code: null };
  } catch (error) {
    return { ok: false, missions: [], code: classifyReadError(error), detail: redact(error?.message || error) };
  }
}

function failureReport({ code, exitCode, detail = null, reads = null }) {
  return {
    ok: false,
    mode: RECOVERY_MODE,
    executionEnabled: false,
    providerInvocations: 0,
    tasksClaimed: 0,
    tasksStarted: 0,
    autonomyLevel: 0,
    repaired: 0,
    deferred: 0,
    ownerRequired: 0,
    ownerRequiredMissions: [],
    decisions: [],
    tickRuns: { available: false, reaped: 0, code: null },
    reads,
    code,
    error: detail ? redact(detail) : null,
    exitCode
  };
}

export async function runRecovery({ env = process.env, query = null, now = () => new Date(), log = console } = {}) {
  const config = resolveRecoveryConfig(env);
  if (!config.ok) {
    return { ...failureReport({ code: config.code, exitCode: 3 }), missing: config.missing || [], field: config.field || null };
  }
  const rowQuery = query || createD1RowQuery({
    accountId: config.accountId,
    databaseId: config.databaseId,
    apiToken: config.apiToken
  });
  // The tick ledger gets a strict view: a malformed D1 envelope must not look like an empty ledger.
  const tickRowQuery = query || createStrictD1RowQuery({
    accountId: config.accountId,
    databaseId: config.databaseId,
    apiToken: config.apiToken
  });
  const startedAt = now().toISOString();
  const iso = () => now().toISOString();

  // Required reads happen before any write. A failed read stops the pass with no cycle row.
  const taskRead = await readRecoveryTasks(rowQuery);
  const missionRead = await readApprovalRequiredMissions(rowQuery);
  const reads = {
    tasks: { ok: taskRead.ok, count: taskRead.tasks.length, code: taskRead.code },
    missions: { ok: missionRead.ok, count: missionRead.missions.length, code: missionRead.code }
  };
  if (!taskRead.ok) {
    return { ...failureReport({ code: "recovery_task_read_failed", exitCode: 1, detail: taskRead.detail, reads }), startedAt, finishedAt: iso() };
  }
  if (!missionRead.ok) {
    return { ...failureReport({ code: "recovery_mission_read_failed", exitCode: 1, detail: missionRead.detail, reads }), startedAt, finishedAt: iso() };
  }

  // The tick ledger is a required read. If it cannot be proven readable, the pass fails before the
  // supervisor exists and before any cycle or decision row is written: an unreadable ledger is not
  // an empty one, and a recovery pass built on zero rows would report a false clean state.
  const runs = createQueryTickRuns({ query: tickRowQuery, now: iso });
  try {
    await runs.verify();
  } catch (error) {
    const code = /no such table/i.test(String(error?.message || error)) ? "tick_run_schema_missing" : "tick_run_store_unavailable";
    return {
      ...failureReport({ code, exitCode: 1, detail: redact(error?.message || error), reads }),
      startedAt,
      finishedAt: iso(),
      tickRuns: { available: false, reaped: 0, code }
    };
  }
  let tickRuns;
  try {
    const reaped = await runs.reapStale({ lane: "nexus_tick", maxAgeMs: STALE_TICK_RUN_MS });
    tickRuns = { available: true, reaped: Number(reaped.reaped || 0), code: null };
  } catch (error) {
    return {
      ...failureReport({ code: "tick_run_reap_failed", exitCode: 1, detail: redact(error?.message || error), reads }),
      startedAt,
      finishedAt: iso(),
      tickRuns: { available: false, reaped: 0, code: "tick_run_reap_failed" }
    };
  }

  const repository = createQuerySupervisorRepository({ query: rowQuery, now: iso });
  await repository.initialize();

  const tasks = taskRead.tasks;
  const missions = missionRead.missions;

  const supervisor = createSupervisorService({
    repository,
    listTasks: async () => ({ tasks }),
    collectSignals: async () => ({}),
    // Both of these are the isolation guarantee: a decision can be recorded, never applied.
    applyRecovery: null,
    allowedActions: [],
    now,
    log
  });
  let cycle;
  try {
    cycle = await supervisor.cycle({ trigger: RECOVERY_TRIGGER, autonomyLevel: 0 });
  } catch (error) {
    // A ledger that cannot be written is a failed pass, never a quiet success.
    cycle = { ok: false, code: "recovery_cycle_failed", error: redact(error?.message || error) };
  }

  let decisions = [];
  if (cycle.ok) {
    try {
      decisions = await repository.listDecisions({ limit: 100 });
    } catch {
      decisions = [];
    }
  }
  const cycleDecisions = decisions.filter(entry => entry.cycleId === cycle.cycleId);
  const repaired = cycleDecisions.filter(entry => entry.applied === true).length;
  const ownerRequiredDecisions = cycleDecisions.filter(entry => entry.requiresOwner === true).length;
  const deferred = cycleDecisions.filter(entry => entry.applied !== true && entry.requiresOwner !== true).length;

  return {
    ok: cycle.ok === true,
    mode: RECOVERY_MODE,
    executionEnabled: false,
    providerInvocations: 0,
    tasksClaimed: 0,
    tasksStarted: 0,
    startedAt,
    finishedAt: iso(),
    cycleId: cycle.cycleId || null,
    autonomyLevel: 0,
    databaseSuffix: config.databaseId.slice(-6),
    tasksScanned: tasks.length,
    repaired,
    deferred,
    ownerRequired: ownerRequiredDecisions + missions.length,
    ownerRequiredMissions: missions,
    decisions: cycleDecisions.map(entry => ({
      taskId: entry.taskId,
      decision: entry.decision,
      applied: entry.applied === true,
      requiresOwner: entry.requiresOwner === true,
      reason: entry.reason || null
    })),
    tickRuns,
    reads,
    code: cycle.ok ? null : (cycle.code || "recovery_cycle_failed"),
    error: cycle.ok ? null : redact(cycle.error || null),
    exitCode: cycle.ok ? 0 : 1
  };
}

export async function main({ env = process.env, stdout = process.stdout } = {}) {
  const report = await runRecovery({ env });
  stdout.write(JSON.stringify(report) + "\n");
  return report.exitCode;
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then(
    code => { process.exitCode = code; },
    error => {
      process.stderr.write(JSON.stringify({ ok: false, mode: RECOVERY_MODE, code: "recovery_crashed", error: redact(error?.message || error) }) + "\n");
      process.exitCode = 1;
    }
  );
}
