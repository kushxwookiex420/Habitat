#!/usr/bin/env node
/**
 * Recovery-only pass.
 *
 * This entrypoint mounts the recovery capabilities without mounting execution. It never creates a
 * Nexus worker, never claims or starts a task, never invokes a provider and never requires
 * NEXUS_RUNTIME_ENABLED. It reads the durable ledgers, records recovery decisions and events, and
 * reports what it found.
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
 *   1  pass failed; the failure is reported, never reported as success
 *   3  configuration missing or the production database was named
 */
import { pathToFileURL } from "node:url";
import { createD1RowQuery } from "../nexus-runtime.mjs";
import { createQuerySupervisorRepository } from "../ax-supervisor-repository.mjs";
import { createSupervisorService } from "../ax-supervisor-service.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";

export const RECOVERY_MODE = "recovery_only";
export const RECOVERY_TRIGGER = "recovery-only";
export const STALE_TICK_RUN_MS = 10 * 60 * 1000;

export function resolveRecoveryConfig(env = {}) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const databaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
  const apiToken = String(env.HABITAT_D1_API_TOKEN || "").trim();
  const productionDatabaseId = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || "").trim();
  const missing = [];
  if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (!databaseId) missing.push("HABITAT_D1_DATABASE_ID");
  if (!apiToken) missing.push("HABITAT_D1_API_TOKEN");
  if (missing.length) return { ok: false, code: "recovery_configuration_incomplete", missing };
  if (productionDatabaseId && databaseId === productionDatabaseId) {
    return { ok: false, code: "recovery_production_database_refused" };
  }
  return { ok: true, accountId, databaseId, apiToken };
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
    return (Array.isArray(rows) ? rows : []).map(row => ({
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
  } catch {
    return [];
  }
}

/** Missions that wait for the owner. They are reported, never advanced. */
export async function readApprovalRequiredMissions(query) {
  try {
    const rows = await query(
      "SELECT id, status, updated_at FROM habitat_ax_missions " +
      "WHERE status = 'approval_required' ORDER BY updated_at DESC LIMIT 50"
    );
    return (Array.isArray(rows) ? rows : []).map(row => ({
      id: row.id,
      status: row.status,
      updatedAt: row.updated_at || null
    }));
  } catch {
    return [];
  }
}

export async function runRecovery({ env = process.env, query = null, now = () => new Date(), log = console } = {}) {
  const config = resolveRecoveryConfig(env);
  if (!config.ok) {
    return { ok: false, code: config.code, missing: config.missing || [], mode: RECOVERY_MODE, exitCode: 3 };
  }
  const rowQuery = query || createD1RowQuery({
    accountId: config.accountId,
    databaseId: config.databaseId,
    apiToken: config.apiToken
  });
  const startedAt = now().toISOString();
  const iso = () => now().toISOString();

  const repository = createQuerySupervisorRepository({ query: rowQuery, now: iso });
  await repository.initialize();

  let tickRuns = { available: false, reaped: 0, code: null };
  try {
    const runs = createQueryTickRuns({ query: rowQuery, now: iso });
    await runs.verify();
    const reaped = await runs.reapStale({ lane: "nexus_tick", maxAgeMs: STALE_TICK_RUN_MS });
    tickRuns = { available: true, reaped: Number(reaped.reaped || 0), code: null };
  } catch (error) {
    tickRuns = {
      available: false,
      reaped: 0,
      code: /no such table/i.test(String(error?.message || error)) ? "tick_run_schema_missing" : "tick_run_store_unavailable"
    };
  }

  const tasks = await readRecoveryTasks(rowQuery);
  const missions = await readApprovalRequiredMissions(rowQuery);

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
    cycle = { ok: false, code: "recovery_cycle_failed", error: String(error?.message || error).slice(0, 200) };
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
    code: cycle.ok ? null : (cycle.code || "recovery_cycle_failed"),
    error: cycle.ok ? null : (cycle.error || null),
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
      process.stderr.write(JSON.stringify({ ok: false, mode: RECOVERY_MODE, code: "recovery_crashed", error: String(error?.message || error).slice(0, 200) }) + "\n");
      process.exitCode = 1;
    }
  );
}
