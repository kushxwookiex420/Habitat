import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createD1CommandTaskRepository } from "./d1-command-task-repository.mjs";
import { createUniversalCommandEngine } from "./universal-command-engine.mjs";
import { createToolRegistry } from "./tool-registry.mjs";
import { createMissionRepository } from "./d1-mission-repository.mjs";
import { createWorkforceRepository } from "./d1-workforce-repository.mjs";
import { createDurableWorkforce } from "./ax-durable-workforce.mjs";
import { createMissionEngine } from "./ax-mission-engine.mjs";
import { createExecutionControls, defaultControlRow } from "./ax-execution-controls.mjs";
import { createMemoryControlRepository } from "./ax-control-repository.mjs";
import { createWorkerExecutors, EXECUTOR_ADAPTERS, WORKER_ADAPTER_KINDS, WORKER_SPECS } from "./worker-executors.mjs";
import { createMissionExecutors, createMissionPipeline, registerMissionWorkforce } from "./mission-pipeline.mjs";

/** One deterministic test device. A suite that proves refusal passes its own verifier or no proof. */
export const DEFAULT_OWNER_DEVICE = Object.freeze({ deviceId: "owner-1", token: "owner-device-token-for-tests" });
export const DEFAULT_OWNER_DEVICE_VERIFIER = async (deviceId, token) =>
  deviceId === DEFAULT_OWNER_DEVICE.deviceId && token === DEFAULT_OWNER_DEVICE.token;

/**
 * The whole mission stack in one place, wired the way a deployment wires it:
 *
 *   SQLite behind the same D1 HTTP shape  →  command task repository + mission store + workforce store
 *   real specialist adapters              →  durable workforce registry
 *   worker executors                      →  mission engine executors
 *   command engine → mission pipeline     →  objective in, verified mission out
 *
 * A deployment swaps the query function for the D1 HTTP client; nothing else changes. This harness is
 * used by the integration tests and by the end-to-end demonstration, so they exercise the same path.
 */
export async function buildMissionEnvironment({
  rootDir = process.cwd(),
  artifactsDir = ".scratch/mission-artifacts",
  health = async () => ({ status: "ready", checks: { storage: true } }),
  now = () => new Date().toISOString(),
  log = { log() {}, warn() {}, error() {} },
  maxTaskAttempts = 1,
  maxRepairs = 1,
  verifierOverride = null,
  executorOverrides = {},
  ownerVerifier = null,
  // Durable revocation proof. The harness accepts one deterministic test device so direct engine tests
  // can revoke; a suite that tests refusal overrides it or omits the proof.
  verifyOwnerDevice = DEFAULT_OWNER_DEVICE_VERIFIER,
  ownerDeviceIds = [DEFAULT_OWNER_DEVICE.deviceId],
  dbPath = ":memory:",
  leases = null,
  leaseTtlMs = null,
  leaseRenewIntervalMs = null,
  leaseScheduler = null,
  wrapWorkforce = null,
  env = {},
  // Mission 079: this harness is a simulation, not the production composition root. It states a running
  // control plane so lifecycle suites keep testing lifecycle; tests about the boundary pass a missing,
  // paused, stopped, malformed or unreadable plane in explicitly.
  controls = null
} = {}) {
  const executionControls = controls || createExecutionControls({
    repository: createMemoryControlRepository({ state: { ...defaultControlRow(now()), state: "running" } })
  });
  const db = new DatabaseSync(dbPath);
  // The command-task table is created by the service's migrations; this table matches the columns the
  // repository reads and writes, so the same repository code runs unchanged.
  db.exec("CREATE TABLE IF NOT EXISTS habitat_command_tasks (id TEXT PRIMARY KEY NOT NULL, record_json TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL)");
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return statement.all(...params);
    // `... RETURNING` statements both write and answer; `all()` reports the returned rows and performs the
    // write in one call, which is what the lease and nonce repositories rely on.
    if (/\breturning\b/i.test(sql)) return statement.all(...params);
    const info = statement.run(...params);
    return [{ changes: Number(info.changes || 0) }];
  };

  const missionStore = createMissionRepository({ query, now });
  await missionStore.initialize();
  // The real migration 0042 enforcement boundary, applied after the base mission/nonce tables.
  db.exec(readFileSync(new URL("./migrations/0042_ax_mission_transition_security.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./migrations/0043_ax_approval_lifecycle_integrity.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./migrations/0044_ax_approval_recovery_event_integrity.sql", import.meta.url), "utf8"));
  const workforceRepo = createWorkforceRepository({ query, now });
  await workforceRepo.initialize();

  const workforceBase = createDurableWorkforce({ repository: workforceRepo, adapters: EXECUTOR_ADAPTERS, now, log });
  const workforce = wrapWorkforce ? wrapWorkforce(workforceBase) : workforceBase;
  const registeredAdapters = [];
  for (const adapter of EXECUTOR_ADAPTERS) {
    const outcome = await workforce.registerAdapter({
      id: adapter.id,
      kind: WORKER_ADAPTER_KINDS[adapter.id],
      description: "in-process real executor",
      execute: async () => ({ ok: true }),
      health: async () => ({ status: "healthy" })
    });
    registeredAdapters.push({ id: adapter.id, ok: outcome.ok, code: outcome.code || null });
  }
  const registeredAgents = registerMissionWorkforce({ workforce, specs: WORKER_SPECS });

  const kit = createWorkerExecutors({ rootDir, artifactsDir, health, log, allowExternalArtifacts: true });
  const executors = {
    ...createMissionExecutors({ kit }),
    ...(verifierOverride ? { "verifier.recompute": verifierOverride } : {}),
    ...executorOverrides
  };

  // `leases` is either a ready lease layer or a factory given this database's query function, so a test can
  // build workforce v1 on exactly the store the mission engine uses.
  const leaseLayer = typeof leases === "function" ? await leases({ query, db, now }) : leases;

  const missions = createMissionEngine({
    store: missionStore,
    workforce,
    executors,
    maxAttempts: maxTaskAttempts,
    maxTasksPerRun: 5,
    ownerVerifier,
    verifyOwnerDevice,
    ownerDeviceIds,
    controls: executionControls,
    leases: leaseLayer,
    leaseTtlMs: leaseTtlMs ?? undefined,
    leaseRenewIntervalMs: leaseRenewIntervalMs ?? undefined,
    leaseScheduler: leaseScheduler ?? undefined,
    now,
    log
  });

  // The command repository speaks D1 over HTTP; this shim answers the same shape from SQLite.
  const fetchImpl = async (url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const statement = db.prepare(sql);
    const rows = /^\s*select/i.test(sql) ? statement.all(...params) : (statement.run(...params), []);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  const commandTasks = createD1CommandTaskRepository({
    accountId: "local-account",
    databaseId: "local-database",
    apiToken: "local-token",
    fetchImpl
  });
  const commandEngine = createUniversalCommandEngine({
    repository: commandTasks,
    registry: createToolRegistry({ env }),
    maxAttempts: 1,
    now
  });

  const escalations = [];
  const pipeline = createMissionPipeline({
    commandEngine,
    missions,
    store: missionStore,
    workforce,
    kit,
    maxRepairs,
    escalate: async (event) => { escalations.push({ ...event, at: now() }); },
    now,
    log
  });

  return {
    db, query, fetchImpl, close: () => db.close(),
    missionStore, workforceRepo, workforce, leases: leaseLayer,
    kit, executors, missions, commandTasks, commandEngine, pipeline,
    registeredAdapters, registeredAgents, escalations
  };
}
