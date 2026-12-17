import os from "node:os";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createMissionRepository } from "./d1-mission-repository.mjs";
import { createMissionEngine } from "./ax-mission-engine.mjs";
import { createWorkerExecutors, EXECUTOR_ADAPTERS, WORKER_ADAPTER_KINDS, WORKER_SPECS } from "./worker-executors.mjs";
import { createMissionExecutors, createMissionPipeline } from "./mission-pipeline.mjs";
import { createWorkOrderStore, WORK_ORDER_MIGRATION } from "./ax-work-order.mjs";
import { createOperationsCoordinator, createWorkOrderSupervisor } from "./ax-operations.mjs";
import { createD1ArtifactBackend } from "./d1-artifact-store.mjs";
import { createArtifactStore } from "./ax-artifact-store.mjs";
import { createDurableArtifactVerifier } from "./ax-durable-artifact-verifier.mjs";
import { validateOwnerVerifier } from "./ax-owner-attestation.mjs";

/**
 * The mission service: the pipeline from `mission-pipeline.mjs` bound to the durable mission store and the
 * already-initialised durable workforce. It does not create a second workforce; the caller passes the one
 * it mounted, and this adds adapters and agents to it.
 *
 * Artifacts are written outside the checkout: a deployment's repository is read-only. The directory must be
 * on persistent storage for artifacts to survive a restart; that requirement is reported as a dependency
 * rather than assumed.
 */

export const MISSION_ENV = Object.freeze({
  artifacts: "HABITAT_MISSION_ARTIFACTS_DIR",
  root: "HABITAT_REPO_ROOT",
  flag: "HABITAT_WORKFORCE_ENABLED"
});

export const MISSION_LIMITS = Object.freeze({
  maxRepairs: 1,
  maxTaskAttempts: 1,
  maxTasksPerRun: 5
});

/** A filesystem probe is the only startup step that can wait without a D1 abort signal. */
export const ARTIFACT_PROBE_TIMEOUT_MS = 5_000;

function probeTimeout() {
  const error = new Error("artifacts_probe_timeout");
  error.code = "artifacts_probe_timeout";
  return error;
}

async function boundedProbe(operation, timeoutMs) {
  const work = Promise.resolve().then(operation);
  work.catch(() => {});
  let timer = null;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(probeTimeout()), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveArtifactsDir(env) {
  const configured = String(env[MISSION_ENV.artifacts] || "").trim();
  const dir = configured || path.join(os.tmpdir(), "habitat-mission-artifacts");
  return path.resolve(dir);
}

export async function createMissionService({
  workforce,
  query,
  env = process.env,
  rootDir = String(env[MISSION_ENV.root] || "").trim() || process.cwd(),
  now = () => new Date().toISOString(),
  log = console,
  health = null,
  artifactsDir = null,
  // Bounded so a stalled mount cannot hold the whole workforce startup open. The probe is optional:
  // on timeout artifacts are reported unavailable and the mission service still starts.
  artifactProbeTimeoutMs = ARTIFACT_PROBE_TIMEOUT_MS,
  probeArtifacts = null,
  // Optional durable lease layer (workforce v1). The mission engine refuses to execute without it when it
  // is attached, and behaves as before when it is not.
  leases = null,
  // Mission 079: the same authoritative control plane the server composed. Forwarded, never replaced.
  controls = null,
  // Durable revocation proof. Forwarded to the engine so a grant can only be withdrawn by a verified
  // owner device, whichever caller reaches the service object.
  verifyOwnerDevice = null,
  ownerDeviceIds = null,
  // Cryptographic owner-approval verifier. Required for owner approvals; missing keeps execution
  // gates closed, malformed values are rejected before startup completes.
  ownerVerifier = null
} = {}) {
  if (!workforce || typeof workforce.assign !== "function") throw new Error("createMissionService needs the durable workforce.");
  if (typeof query !== "function") throw new Error("createMissionService needs the D1 query function.");
  const ownerVerifierCheck = validateOwnerVerifier(ownerVerifier);
  if (!ownerVerifierCheck.ok && ownerVerifierCheck.code === "owner_verifier_invalid") {
    throw new Error("createMissionService ownerVerifier must expose verify().");
  }
  const ownerVerifierConfigured = ownerVerifierCheck.ok === true;

  /** Run independent registrations with a bounded fan-out. */
  async function eachLimited(items, limit, operation) {
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        await operation(item);
      }
    });
    await Promise.all(runners);
  }

  /**
   * Time each awaited mission-startup group. A timeout in the outer stage then names the last group
   * that started. Details are counts and classifications only: never SQL, credentials or payloads.
   */
  async function runMissionStage(stage, operation, details = {}) {
    const startedAt = Date.now();
    log.log?.("MISSION_SERVICE_STAGE", JSON.stringify({ stage, status: "started", ...details }));
    try {
      const value = await operation();
      log.log?.("MISSION_SERVICE_STAGE", JSON.stringify({ stage, status: "ok", elapsedMs: Date.now() - startedAt, ...details }));
      return value;
    } catch (error) {
      log.warn?.("MISSION_SERVICE_STAGE", JSON.stringify({
        stage,
        status: error?.code === "artifacts_probe_timeout" ? "unavailable" : "failed",
        elapsedMs: Date.now() - startedAt,
        classification: error?.code === "artifacts_probe_timeout" ? error.code : "mission_stage_error",
        ...details
      }));
      throw error;
    }
  }

  const store = createMissionRepository({ query, now });
  // Runtime startup is verification-only. Migration 0011 is applied by the guarded operator workflow;
  // never create mission tables as a side effect of enabling the workforce.
  const schema = await runMissionStage("mission_schema_inspection", () => store.verifySchema());
  if (!schema.ok || !schema.transitionReady || !schema.transitionTriggersReady) {
    const incomplete = [...(schema.missing || []), ...(schema.transitionMissing || [])];
    throw new Error("The mission store schema is incomplete: " + (incomplete.join(", ") || "transition enforcement unavailable"));
  }

  const directory = artifactsDir || resolveArtifactsDir(env);
  const probeTimeoutMs = Math.max(1, Math.min(60_000, Number(artifactProbeTimeoutMs) || ARTIFACT_PROBE_TIMEOUT_MS));
  // A directory existing is not persistence. Probe it: configured by the operator, and actually writable now.
  const artifactsConfigured = Boolean(String(env[MISSION_ENV.artifacts] || "").trim());
  let artifactsWritable = false;
  let artifactsError = null;
  const defaultProbe = async (target) => {
    await mkdir(target, { recursive: true });
    const probe = path.join(target, ".habitat-write-probe");
    await writeFile(probe, "ok", "utf8");
    await rm(probe, { force: true });
  };
  try {
    await runMissionStage("artifact_probe", () => boundedProbe(() => (probeArtifacts || defaultProbe)(directory), probeTimeoutMs));
    artifactsWritable = true;
  } catch (error) {
    if (error?.code === "artifacts_probe_timeout") {
      artifactsError = error.code;
      log.warn?.("MISSION_ARTIFACTS_UNAVAILABLE", JSON.stringify({ classification: error.code, timeoutMs: probeTimeoutMs }));
    } else {
      artifactsError = String(error?.message || error).slice(0, 160);
    }
  }
  // Durable mission artifacts are optional until migration 0032 is explicitly applied.
  // Startup only inspects the schema; it never runs DDL. If unavailable, the worker remains
  // on the existing local artifact path and status reports that it is not D1-durable.
  let artifactBackend = null;
  let artifactStore = null;
  let artifactVerifier = null;
  let artifactSchema = { ok: false, migration: "0032_ax_artifacts", missing: ["schema_not_checked"] };
  try {
    const activeDatabaseId = String(env.HABITAT_D1_DATABASE_ID || "").trim();
    const productionDatabaseId = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || env.HABITAT_D1_PRODUCTION_DATABASE_ID || "").trim();
    if (activeDatabaseId && productionDatabaseId && activeDatabaseId.toLowerCase() === productionDatabaseId.toLowerCase()) {
      throw new Error("production_database_target_refused");
    }
    artifactBackend = createD1ArtifactBackend({ query, now });
    artifactSchema = await runMissionStage("artifact_schema_inspection", () => artifactBackend.verifySchema());
    if (artifactSchema.ok) {
      artifactStore = createArtifactStore({ backend: artifactBackend });
      artifactVerifier = createDurableArtifactVerifier({ store: artifactStore, backend: artifactBackend, now });
    }
  } catch (error) {
    artifactSchema = {
      ok: false,
      migration: "0032_ax_artifacts",
      missing: [...(artifactSchema.missing || [])],
      error: String(error?.message || error).replace(/\s+/g, " ").slice(0, 160)
    };
  }

  const kit = createWorkerExecutors({
    rootDir,
    artifactsDir: directory,
    allowExternalArtifacts: true,
    artifactStore,
    artifactVerifier,
    health: health || (async () => ({ status: "ready", checks: { storage: true } })),
    log
  });

  const registered = { adapters: [], agents: [] };
  await runMissionStage("adapter_registration", async () => {
    for (const adapter of EXECUTOR_ADAPTERS) {
      const outcome = await workforce.registerAdapter({
        id: adapter.id,
        kind: WORKER_ADAPTER_KINDS[adapter.id],
        description: "in-process real executor",
        execute: async () => ({ ok: true }),
        health: async () => ({ status: "healthy" })
      });
      registered.adapters.push({ id: adapter.id, ok: outcome.ok, code: outcome.code || null });
    }
  }, { count: EXECUTOR_ADAPTERS.length });
  await runMissionStage("agent_registration", async () => {
    // Each specialist owns a different row. Four at a time keeps the D1 writes independent and
    // cuts the serial chain that pushed this stage past the remaining startup budget.
    await eachLimited(WORKER_SPECS, 4, async (spec) => {
      const outcome = await workforce.registerAgent({
        id: spec.agentId,
        name: spec.specialty,
        specialty: spec.specialty,
        adapterId: spec.adapterId,
        capabilities: spec.capabilities,
        permissions: { allowed: spec.capabilities, denied: ["deploy", "purchase", "publish", "credential"] },
        availability: { maxConcurrent: 2 },
        // This loop runs on every boot. It must not turn a deliberately unavailable or non-accepting
        // existing agent back into a ready one; explicit readiness remains a separate transition.
        preserveExistingState: true
      });
      registered.agents.push({ id: spec.agentId, ok: outcome.ok, code: outcome.code || null });
    });
  }, { count: WORKER_SPECS.length });

  const missions = createMissionEngine({
    store,
    workforce,
    executors: createMissionExecutors({ kit }),
    maxAttempts: MISSION_LIMITS.maxTaskAttempts,
    maxTasksPerRun: MISSION_LIMITS.maxTasksPerRun,
    leases,
    controls,
    ownerVerifier: ownerVerifierConfigured ? ownerVerifier : null,
    verifyOwnerDevice,
    ownerDeviceIds: ownerDeviceIds ?? [env.HABITAT_OWNER_DEVICE_ID, env.HABITAT_OWNER_DEVICE_IDS],
    now,
    log
  });

  // Work orders are an optional, separately-migrated external execution lane. The mission
  // service must remain available when 0023 is absent, but it must report the blocker honestly.
  // Startup only inspects the schema; migrations are always an operator action.
  const orders = createWorkOrderStore({ query, now, log });
  let workOrderSchema = { ok: false, missing: [], migration: WORK_ORDER_MIGRATION };
  let operations = null;
  let workOrderSupervisor = null;
  try {
    workOrderSchema = await runMissionStage("work_order_schema_inspection", () => orders.verifySchema());
    if (workOrderSchema.ok) {
      operations = createOperationsCoordinator({ missions, orders, now });
      workOrderSupervisor = createWorkOrderSupervisor({ orders, now });
    }
  } catch (error) {
    workOrderSchema = {
      ok: false,
      missing: ["schema_inspection_failed"],
      migration: WORK_ORDER_MIGRATION,
      error: String(error?.message || error).replace(/\\s+/g, " ").slice(0, 160)
    };
  }

  const escalations = [];
  const pipeline = createMissionPipeline({
    missions,
    store,
    workforce,
    kit,
    maxRepairs: MISSION_LIMITS.maxRepairs,
    escalate: async (event) => {
      escalations.push({ ...event, at: now() });
      log.warn?.("MISSION_ESCALATED", JSON.stringify(event));
    },
    now,
    log
  });

  const thisWorkOrderReadiness = () => ({
    ready: Boolean(operations && workOrderSupervisor),
    queryBacked: true,
      durability: "depends_on_query_backend",
    migration: workOrderSchema.migration,
    missing: [...(workOrderSchema.missing || [])],
    error: workOrderSchema.error || null,
    appliedByRuntime: false
  });

  return Object.freeze({
    // Expose the exact durable engine/store used by this service so the legacy HTTP mission surface
    // can project the same runtime instead of constructing a second, unconfigured engine.
    engine: missions,
    // Stop every in-flight lease renewal timer without releasing a lease whose executor may still be
    // running. Process shutdown must not turn live work into a duplicate by freeing ownership.
    shutdown: () => missions.shutdown(),
    store,
    artifactStore,
    artifactVerifier,
    artifactStorage: () => ({
      ready: Boolean(artifactStore && artifactVerifier),
      backend: artifactStore?.backend?.name || "local-filesystem-fallback",
      durable: artifactStore?.backend?.durable === true,
      migration: artifactSchema.migration || "0032_ax_artifacts",
      schema: { ok: artifactSchema.ok === true, missing: [...(artifactSchema.missing || [])], error: artifactSchema.error || null },
      appliedByRuntime: false
    }),
    workforce,
    leases,
    // One coordinator over this exact mission engine and D1-backed work-order store.
    operations,
    workOrderReadiness: () => ({
      ready: Boolean(operations && workOrderSupervisor),
      queryBacked: true,
      durability: "depends_on_query_backend",
      migration: workOrderSchema.migration,
      missing: [...(workOrderSchema.missing || [])],
      error: workOrderSchema.error || null,
      appliedByRuntime: false
    }),
    operationsStatus: async () => operations
      ? { ok: true, ...(await operations.status()), storage: { adapter: "query", queryBacked: true, durability: "depends_on_query_backend" } }
      : { ok: false, code: "work_order_schema_unavailable", ...thisWorkOrderReadiness() },
    intakeOperations: (spec, options) => operations
      ? operations.intake(spec, options)
      : Promise.resolve({ ok: false, code: "work_order_schema_unavailable", migration: workOrderSchema.migration, missing: workOrderSchema.missing || [] }),
    applyWorkOrderVerification: (input) => operations
      ? operations.applyVerification(input)
      : Promise.resolve({ ok: false, code: "work_order_schema_unavailable", migration: workOrderSchema.migration, missing: workOrderSchema.missing || [] }),
    scanWorkOrders: () => workOrderSupervisor
      ? workOrderSupervisor.scan()
      : Promise.resolve({ ok: false, code: "work_order_schema_unavailable", migration: workOrderSchema.migration, missing: workOrderSchema.missing || [] }),
    recoverWorkOrder: (input) => workOrderSupervisor
      ? workOrderSupervisor.recover(input)
      : Promise.resolve({ ok: false, code: "work_order_schema_unavailable", migration: workOrderSchema.migration, missing: workOrderSchema.missing || [] }),
    submit: (spec) => pipeline.submit(spec),
    run: (missionId, options) => pipeline.run(missionId, options),
    approve: (spec) => missions.approve(spec),
    revoke: (spec) => missions.revoke(spec),
    authorizations: (spec) => missions.authorizations(spec),
    get: async (missionId) => {
      const loaded = await store.get(missionId);
      if (!loaded) return null;
      return loaded.record || loaded;
    },
    list: (options) => store.list(options),
    events: (missionId) => store.events(missionId),
    escalations: () => escalations.slice(),
    status: () => ({
      agents: registered.agents.filter((entry) => entry.ok).length,
      adapters: registered.adapters.filter((entry) => entry.ok).length,
      ownerVerifierConfigured,
      leases: Boolean(leases),
      artifactsDir: directory,
      artifactsConfigured,
      artifactsWritable,
      artifactsError,
      artifactsProbeTimeoutMs: probeTimeoutMs,
      // Persistent means: the operator named a durable location AND it is writable now. A temporary
      // directory is reported as not persistent, because on Render it is lost on every deploy.
      artifactsPersistent: artifactStore?.backend?.durable === true || (artifactsConfigured && artifactsWritable),
      artifactStorage: {
        ready: Boolean(artifactStore && artifactVerifier),
        backend: artifactStore?.backend?.name || "local-filesystem-fallback",
        durable: artifactStore?.backend?.durable === true,
        migration: artifactSchema.migration || "0032_ax_artifacts",
        schemaReady: artifactSchema.ok === true,
        missing: [...(artifactSchema.missing || [])],
        error: artifactSchema.error || null,
        appliedByRuntime: false
      },
      artifactsNote: artifactStore?.backend?.durable === true
        ? "Mission content artifacts use the D1 content-addressed store and are independently verified from backend reads."
        : artifactsConfigured && artifactsWritable
          ? "Artifacts use the configured directory; durability depends on that path being a mounted disk or shared volume."
          : "Artifacts are NOT durable: set HABITAT_MISSION_ARTIFACTS_DIR to a mounted persistent disk or apply migration 0032 for D1-backed content artifacts.",
      rootDir
    })
  });
}
