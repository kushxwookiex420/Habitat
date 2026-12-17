import { createMissionEngine, missionIdForSpec, MISSION_FLAG, MISSION_MIGRATION } from "./ax-mission-engine.mjs";
import { deliveryFailure } from "./ax-task-deliveries.mjs";
import { createMissionRepository, createD1MissionRepository, MISSION_TABLE_NAMES } from "./d1-mission-repository.mjs";
import { createD1RowQuery } from "./nexus-runtime.mjs";
import { createAdvanceLoop, ADVANCE_STATUS } from "./ax-advance-loop.mjs";
import { ACTIVE_MISSION_STATES, activeMissionStatusSqlList } from "./ax-mission-transition-policy.mjs";
import { validateOwnerVerifier } from "./ax-owner-attestation.mjs";

/**
 * Mission runtime attachment, disabled by default.
 *
 * The flag is independent of the workforce and NEXUS flags. With it off, no mission store is built and
 * no schema is read. With it on, startup refuses rather than half-running when the binding is
 * incomplete, migration 0011 is absent, or there is no workforce to delegate to — a mission engine
 * without workers would only produce plans that look like progress.
 *
 * The runtime never applies DDL: migration 0011 is an operator action.
 */

function flagOn(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

const CI_STATUS_DIRECTIVE = /ci\.status\s+([0-9a-f]{40})/i;

/** The commit a `ci.status` delivery names, so a stored proof must prove that exact commit. */
function ciCommitFromDirective(directive) {
  const match = CI_STATUS_DIRECTIVE.exec(String(directive || ""));
  return match ? match[1].toLowerCase() : null;
}

export function missionConfiguration({ env = process.env } = {}) {
  const enabled = flagOn(env?.[MISSION_FLAG]);
  const configured = Boolean(String(env?.CLOUDFLARE_ACCOUNT_ID || "").trim() && String(env?.HABITAT_D1_DATABASE_ID || "").trim() && String(env?.HABITAT_D1_API_TOKEN || "").trim());
  return {
    flag: MISSION_FLAG,
    enabled,
    configured,
    workforceEnabled: flagOn(env?.HABITAT_WORKFORCE_ENABLED),
    nexusRuntimeEnabled: flagOn(env?.NEXUS_RUNTIME_ENABLED),
    detail: enabled
      ? configured
        ? "Missions are enabled; schema and workforce are checked at startup."
        : "Missions are enabled but the D1 binding is incomplete; the runtime will refuse to start."
      : "Missions are disabled (HABITAT_MISSIONS_ENABLED is not \"true\"); no mission store is created."
  };
}

export function validateMissionOwnerVerifierConfiguration({ env = process.env, ownerVerifier = null } = {}) {
  const missionsEnabled = flagOn(env?.[MISSION_FLAG]);
  const workforceEnabled = flagOn(env?.HABITAT_WORKFORCE_ENABLED);
  const required = missionsEnabled || workforceEnabled;
  const checked = validateOwnerVerifier(ownerVerifier);
  if (!checked.ok && checked.code === "owner_verifier_invalid") {
    return { ok: false, required, configured: false, code: checked.code };
  }
  if (!required) {
    return { ok: true, required: false, configured: checked.ok, code: checked.ok ? null : "owner_verifier_not_required" };
  }
  if (!checked.ok) {
    return { ok: false, required: true, configured: false, code: checked.code };
  }
  return { ok: true, required: true, configured: true, code: null };
}

export function createMissionRuntime({
  env = process.env,
  repository = null,
  // Prefer the already-initialised workforce mission service so this HTTP surface shares its
  // durable engine, adapters, workforce and leases rather than constructing a second engine.
  service = null,
  workforce = null,
  executors = null,
  verifierAgentId = null,
  ownerVerifier = null,
  // Owner-device verifier for engine-level revocation. The fallback engine below refuses a revocation
  // without it; the shared mission service is already built with it by its runtime.
  verifyOwnerDevice = null,
  // Durable leases (workforce v1), attached by the workforce runtime. Null keeps the previous behaviour.
  leases = null,
  // Mission 079: the one execution-control plane from the server root. It reaches every engine this
  // runtime builds, including the fallback path below.
  controls = null,
  query = null,
  now = () => new Date().toISOString(),
  log = console,
  maxTasksPerRun = 2,
  // Optional mission-graph adapter. The graph and the mission engine are mutually exclusive owners
  // of one mission (`mission_owned_by_engine`), so the contract advances whichever lane owns the
  // mission without ever creating a second mission engine.
  graphAdvancer = null
} = {}) {
  const configuration = missionConfiguration({ env });
  const ownerVerifierCheck = validateOwnerVerifier(ownerVerifier);
  const runtimeOwnerVerifierConfigured = ownerVerifierCheck.ok === true;
  const state = {
    status: configuration.enabled ? (configuration.configured ? "configured" : "unconfigured") : "disabled",
    initialized: false, schemaReady: null, running: false, lastError: null, steps: 0,
    ownerVerifierConfigured: runtimeOwnerVerifierConfigured,
    ownerVerifierError: ownerVerifierCheck.code === "owner_verifier_invalid" ? ownerVerifierCheck.code : null
  };
  let engine = null;
  let sharedService = null;
  let initializing = null;

  function resolveQuery() {
    if (typeof query === "function") return query;
    return createD1RowQuery({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      databaseId: env.HABITAT_D1_DATABASE_ID,
      apiToken: env.HABITAT_D1_API_TOKEN
    });
  }

  function buildStore() {
    if (repository) return repository;
    if (typeof query === "function") return createMissionRepository({ query, now });
    return createD1MissionRepository({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      databaseId: env.HABITAT_D1_DATABASE_ID,
      apiToken: env.HABITAT_D1_API_TOKEN
    });
  }

  async function initialize() {
    if (!configuration.enabled || !configuration.configured || state.initialized) return status();
    if (initializing) { await initializing; return status(); }
    initializing = (async () => {
      try {
        if (ownerVerifierCheck.code === "owner_verifier_invalid") {
          throw new Error("mission_owner_verifier_invalid");
        }
        const attached = typeof service === "function" ? service() : service;
        if (attached?.engine && attached?.store && attached?.workforce &&
            typeof attached.engine.intake === "function" && typeof attached.engine.recover === "function") {
          // Verify the shared service's actual store schema, including every 0042 enforcement
          // capability. A pre-0042 or partial schema must fail closed even if the service object
          // was built manually.
          if (typeof attached.store.verifySchema !== "function") {
            state.schemaReady = false;
            state.status = "schema_incomplete";
            state.lastError = "transition_schema_verification_unavailable";
            log.warn?.("MISSION_SCHEMA_INCOMPLETE", JSON.stringify({ migration: MISSION_MIGRATION, missing: [state.lastError] }));
            return;
          }
          const schema = await attached.store.verifySchema();
          if (!schema.ok || !schema.transitionReady || !schema.transitionTriggersReady) {
            state.schemaReady = false;
            state.status = (schema.missing && schema.missing.length) ? "schema_missing" : "schema_incomplete";
            state.lastError = (schema.missing && schema.missing.length)
              ? "missing:" + schema.missing.join(",")
              : "transition_missing:" + ((schema.transitionMissing || []).join(",") || "unknown");
            log.warn?.("MISSION_SCHEMA_INCOMPLETE", JSON.stringify({ migration: MISSION_MIGRATION, missing: schema.missing || [], transitionMissing: schema.transitionMissing || [] }));
            return;
          }
          const serviceStatus = typeof attached.status === "function" ? attached.status() : null;
          const attachedOwnerConfigured = serviceStatus && typeof serviceStatus.ownerVerifierConfigured === "boolean"
            ? serviceStatus.ownerVerifierConfigured
            : null;
          if (runtimeOwnerVerifierConfigured && attachedOwnerConfigured === false) {
            state.ownerVerifierConfigured = false;
            state.status = "owner_verifier_not_wired";
            state.lastError = "owner_verifier_not_wired";
            log.warn?.("MISSION_OWNER_VERIFIER_NOT_WIRED", JSON.stringify({ flag: MISSION_FLAG, attached: true }));
            return;
          }
          state.ownerVerifierConfigured = attachedOwnerConfigured === true || runtimeOwnerVerifierConfigured;
          if (!state.ownerVerifierConfigured) {
            log.warn?.("MISSION_OWNER_VERIFIER_NOT_CONFIGURED", JSON.stringify({ flag: MISSION_FLAG, approvalRoutesFailClosed: true }));
          }
          sharedService = attached;
          engine = attached.engine;
          state.schemaReady = true;
          state.initialized = true;
          state.status = "initialized";
          state.lastError = null;
          log.log?.("MISSIONS_INITIALIZED", JSON.stringify({
            migration: MISSION_MIGRATION,
            sharedWorkforceService: true,
            ownerVerifierConfigured: state.ownerVerifierConfigured,
            counts: await engine.status()
          }));
          return;
        }

        const store = buildStore();
        if (typeof store.verifySchema !== "function") {
          // A custom repository without capability inspection can still prove base-table absence
          // when a query function is available; otherwise it fails closed as incomplete.
          let baseMissing = null;
          if (typeof resolveQuery() === "function") {
            try {
              const rows = await resolveQuery()(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (" + MISSION_TABLE_NAMES.map(() => "?").join(", ") + ")",
                MISSION_TABLE_NAMES
              );
              const present = new Set((rows || []).map(row => row.name));
              baseMissing = MISSION_TABLE_NAMES.filter(name => !present.has(name));
            } catch { baseMissing = null; }
          }
          state.schemaReady = false;
          if (baseMissing && baseMissing.length) {
            state.status = "schema_missing";
            state.lastError = "missing:" + baseMissing.join(",");
            log.warn?.("MISSION_SCHEMA_MISSING", JSON.stringify({ migration: MISSION_MIGRATION, missing: baseMissing }));
            return;
          }
          state.status = "schema_incomplete";
          state.lastError = "transition_schema_verification_unavailable";
          log.warn?.("MISSION_SCHEMA_INCOMPLETE", JSON.stringify({ migration: MISSION_MIGRATION, missing: [state.lastError] }));
          return;
        }
        const schema = await store.verifySchema();
        if (schema.missing && schema.missing.length) {
          state.schemaReady = false;
          state.status = "schema_missing";
          state.lastError = "missing:" + schema.missing.join(",");
          log.warn?.("MISSION_SCHEMA_MISSING", JSON.stringify({ migration: MISSION_MIGRATION, missing: schema.missing }));
          return;
        }
        if (!schema.ok || !schema.transitionReady || !schema.transitionTriggersReady) {
          state.schemaReady = false;
          state.status = "schema_incomplete";
          state.lastError = "transition_missing:" + ((schema.transitionMissing || []).join(",") || "unknown");
          log.warn?.("MISSION_SCHEMA_INCOMPLETE", JSON.stringify({ migration: MISSION_MIGRATION, transitionMissing: schema.transitionMissing || [] }));
          return;
        }
        state.schemaReady = true;
        if (!workforce) {
          state.status = "worker_unavailable";
          state.lastError = "no workforce attached";
          return;
        }
        state.ownerVerifierConfigured = runtimeOwnerVerifierConfigured;
        if (!state.ownerVerifierConfigured) {
          log.warn?.("MISSION_OWNER_VERIFIER_NOT_CONFIGURED", JSON.stringify({ flag: MISSION_FLAG, approvalRoutesFailClosed: true }));
        }
        engine = createMissionEngine({
          store, workforce, executors: executors || undefined, verifierAgentId,
          ownerVerifier: runtimeOwnerVerifierConfigured ? ownerVerifier : null,
          leases, controls,
          verifyOwnerDevice,
          ownerDeviceIds: [env.HABITAT_OWNER_DEVICE_ID, env.HABITAT_OWNER_DEVICE_IDS],
          now, log, maxTasksPerRun
        });
        state.initialized = true;
        state.status = "initialized";
        log.log?.("MISSIONS_INITIALIZED", JSON.stringify({ migration: MISSION_MIGRATION, ownerVerifierConfigured: state.ownerVerifierConfigured, counts: await engine.status() }));
      } catch (error) {
        state.status = "initialization_failed";
        state.lastError = String(error?.message || error).slice(0, 180);
        log.error?.("MISSIONS_INITIALIZATION_FAILED", state.lastError);
      }
    })();
    try { await initializing; } finally { initializing = null; }
    return status();
  }

  function guard() {
    if (!configuration.enabled) return { ok: false, code: "missions_disabled" };
    if (!configuration.configured) return { ok: false, code: "missions_unconfigured" };
    if (!state.initialized) return { ok: false, code: state.status === "schema_missing" ? "missions_schema_missing" : state.status === "schema_incomplete" ? "missions_schema_incomplete" : state.status === "worker_unavailable" ? "missions_worker_unavailable" : "missions_not_initialized" };
    return { ok: true };
  }

  function predictedMissionId(spec, idempotencyKey) {
    return missionIdForSpec(spec, idempotencyKey);
  }

  /**
   * Apply a verified external delivery outcome to its parent mission through the one canonical engine.
   * The caller supplies the durable delivery id and the evidence the independent verifier produced;
   * this only maps them to the mission's external task. Failed, unverified or ambiguous deliveries
   * never reach here, and the engine owns the legal transition and its persisted event.
   */
  // The durable delivery row names exactly one mission. Prove that link before any outcome is applied,
  // so a caller that supplies another mission id cannot close a mission with work it does not own.
  async function deliveryLink(missionId, deliveryId) {
    if (!missionId) return { ok: false, code: "mission_id_required" };
    if (!deliveryId) return { ok: false, code: "delivery_id_required" };
    let linked = null;
    try {
      const rows = await resolveQuery()(
        "SELECT mission_id FROM habitat_ax_task_deliveries WHERE delivery_id = ? LIMIT 1",
        [String(deliveryId)]
      );
      linked = rows?.[0]?.mission_id ? String(rows[0].mission_id) : null;
    } catch {
      return { ok: false, code: "delivery_read_failed" };
    }
    if (!linked) return { ok: false, code: "delivery_not_linked" };
    if (linked !== String(missionId)) return { ok: false, code: "delivery_mission_mismatch" };
    return { ok: true, missionId: linked };
  }

  async function recordDeliveryOutcome({ missionId, taskId = "delivery", deliveryId, evidence = [], tests = null, by = "delivery" } = {}) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    if (typeof engine.attachExternalOutcome !== "function") return { ok: false, code: "mission_lifecycle_unavailable" };
    const linked = await deliveryLink(missionId, deliveryId);
    if (!linked.ok) return linked;
    return engine.attachExternalOutcome({
      missionId,
      taskId,
      status: "completed",
      evidence,
      verifierEvidence: evidence,
      // The independent verifier's CI proof is not a test run. Leave the plan's test counters alone
      // unless the caller supplies a real measurement; acceptance still requires failed === 0.
      tests,
      by: (String(by || "delivery")).slice(0, 60) + ":" + String(deliveryId)
    });
  }

  /**
   * A delivery that ended in a failed state is permanent for its mission. The engine records the
   * failure on the external task, derives the mission's existing `failed` state, and refuses any later
   * completed outcome for that task, so recovery can never turn a failure into a success.
   */
  async function recordDeliveryFailure({ missionId, taskId = "delivery", deliveryId, evidence = [], code = "delivery_failed", by = "delivery" } = {}) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    if (typeof engine.attachExternalOutcome !== "function") return { ok: false, code: "mission_lifecycle_unavailable" };
    const linked = await deliveryLink(missionId, deliveryId);
    if (!linked.ok) return linked;
    return engine.attachExternalOutcome({
      missionId,
      taskId,
      status: "failed",
      evidence,
      verifierEvidence: evidence,
      code,
      by: (String(by || "delivery")).slice(0, 60) + ":" + String(deliveryId)
    });
  }

  /**
   * Bounded reconciliation of the two crash windows the completion route cannot close by itself: a
   * durable completed delivery whose mission is not advanced, and a durable permanent failure whose
   * mission failure was not recorded. It runs inside `advance`, so the owner's scheduler or the
   * `/ax/v1/recover` control drives it; there is no timer and no unbounded loop.
   *
   * A completed delivery advances only when its stored proof is a successful CI verification of its own
   * commit. A failed delivery is recorded with the existing `failed` mission status only when its stored
   * reason is permanent; a retryable GitHub failure is counted as deferred and can never become a
   * terminal mission failure. Only a mission that still owns the external delivery task is touched, and
   * joining the mission table keeps every terminal mission out of the scan. A version conflict is
   * settled by re-reading the mission, so two concurrent sweeps apply one outcome between them.
   */
  async function reconcileDeliveryOutcomes({ limit = 20 } = {}) {
    const empty = { scanned: 0, completed: 0, failed: 0, advanced: 0, failedMissions: 0, deferred: 0, stranded: 0, findings: [] };
    const allowed = guard();
    if (!allowed.ok) return { ok: false, skipped: allowed.code === "missions_disabled", code: allowed.code, state: "unavailable", ...empty };
    const bounded = Math.max(1, Math.min(50, Number(limit) || 20));
    let rows = [];
    try {
      rows = await resolveQuery()(
        "SELECT d.delivery_id, d.mission_id, d.directive, d.state, d.last_error " +
        "FROM habitat_ax_task_deliveries d JOIN habitat_ax_missions m ON m.id = d.mission_id " +
        "WHERE d.state IN ('completed', 'failed') AND d.mission_id IS NOT NULL AND m.status IN (" + activeMissionStatusSqlList() + ") " +
        // A completed proof is work waiting to be applied; a deferred failure is deliberately parked.
        // Serving completions first means a durable success can never be starved by retryable failures.
        "ORDER BY CASE d.state WHEN 'completed' THEN 0 ELSE 1 END, d.updated_at ASC LIMIT ?",
        [bounded]
      );
    } catch {
      return { ok: false, code: "delivery_recovery_unavailable", state: "unavailable", ...empty, failed: 1, findings: [{ code: "delivery_recovery_unavailable" }] };
    }
    let advanced = 0;
    let failedMissions = 0;
    let deferred = 0;
    let failed = 0;
    let completed = 0;
    const findings = [];
    // A conflict means another sweep wrote first. If the mission already reached the target status the
    // outcome is applied, not lost; if it did not, the failure is real and stays visible.
    const settled = async (outcome, missionId, target) => {
      if (outcome?.ok) return { ok: true, status: outcome.missionStatus };
      const persistence = String(outcome?.persistenceCode || "");
      const conflict = (outcome?.code === "mission_state_persist_failed" &&
        ["mission_conflict", "mission_version_conflict", "mission_transition_conflict", "mission_status_conflict"].includes(persistence)) ||
        outcome?.code === "mission_not_active";
      if (conflict) {
        const reread = await engine.get(String(missionId));
        const status = reread?.record?.status;
        if (target.includes(status)) return { ok: true, status, converged: true };
        // Another sweep may have moved the mission to an active state and not yet applied this
        // outcome. Re-read and retry a bounded number of times instead of reporting it stranded.
        if (ACTIVE_MISSION_STATES.includes(status)) return { ok: false, code: outcome?.code || "mission_advance_failed", retryable: true };
      }
      return { ok: false, code: outcome?.code || "mission_advance_failed" };
    };
    const applySettled = async (invoke, missionId, target) => {
      let result = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const outcome = await invoke();
        result = await settled(outcome, missionId, target);
        if (result.ok || !result.retryable) return result;
        await new Promise(resolve => setImmediate(resolve));
      }
      return { ok: false, code: result?.code || "mission_advance_failed" };
    };
    for (const row of rows || []) {
      const missionId = String(row.mission_id);
      const deliveryId = String(row.delivery_id);
      const found = await engine.get(missionId);
      const tasks = found?.record?.tasks || [];
      if (!tasks.some((task) => task.id === "delivery" && task.external === true)) continue;

      if (row.state === "failed") {
        const reason = row.last_error ? String(row.last_error) : "";
        // The gateway stores the class it decided from the full reason, so a bounded diagnostic keeps
        // its meaning across a crash. A legacy plain-text row is classified from its own text.
        const failure = deliveryFailure(reason);
        if (failure.class === "retryable") {
          // Transient: the delivery is durable, the mission stays nonterminal, and a later sweep says
          // the same thing. This path never writes the mission. The row is parked behind the rest of
          // its lane, so a backlog of deferred rows cannot hide a permanent failure forever.
          deferred += 1;
          try {
            await resolveQuery()(
              "UPDATE habitat_ax_task_deliveries SET updated_at = ? WHERE delivery_id = ? AND state = 'failed'",
              [now(), deliveryId]
            );
          } catch { /* ordering only; the row is unchanged and the next sweep retries it */ }
          continue;
        }
        const result = await applySettled(() => engine.attachExternalOutcome({
          missionId,
          taskId: "delivery",
          status: "failed",
          evidence: reason ? [reason] : [],
          verifierEvidence: [],
          code: failure.code,
          by: "recovery:delivery:" + deliveryId
        }), missionId, ["failed", "verification_failed"]);
        if (!result.ok) {
          failed += 1;
          findings.push({ deliveryId, missionId, code: result.code });
          continue;
        }
        if (!["failed", "verification_failed"].includes(result.status)) {
          failed += 1;
          findings.push({ deliveryId, missionId, code: "mission_failure_not_recorded" });
          continue;
        }
        failedMissions += 1;
        continue;
      }

      completed += 1;
      const commit = ciCommitFromDirective(row.directive);
      let proof = null;
      try {
        proof = row.last_error ? JSON.parse(String(row.last_error)) : null;
      } catch {
        proof = null;
      }
      if (!commit || !proof || proof.conclusion !== "success" || String(proof.commitSha || "").toLowerCase() !== commit) {
        findings.push({ deliveryId, missionId, code: "delivery_proof_unverified" });
        continue;
      }
      const result = await applySettled(() => engine.attachExternalOutcome({
        missionId,
        taskId: "delivery",
        status: "completed",
        evidence: [JSON.stringify(proof)],
        verifierEvidence: [JSON.stringify(proof)],
        by: "recovery:delivery:" + deliveryId
      }), missionId, ["completed"]);
      if (!result.ok) {
        failed += 1;
        findings.push({ deliveryId, missionId, code: result.code });
        continue;
      }
      if (result.status !== "completed") {
        failed += 1;
        findings.push({ deliveryId, missionId, code: "mission_not_completed" });
        continue;
      }
      advanced += 1;
    }
    // Every finding is a durable delivery that could not be applied, so it is stranded even when no
    // write errored. An unverified proof is exactly that: work is durable, the mission is not moved.
    const state = failed > 0 || findings.length > 0 ? "stranded" : (advanced > 0 || failedMissions > 0) ? "recovered" : deferred > 0 ? "deferred" : "clear";
    return { ok: failed === 0 && findings.length === 0, state, scanned: (rows || []).length, completed, advanced, failedMissions, deferred, failed, stranded: findings.length, findings };
  }

  async function intake(spec, options = {}) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    state.steps += 1;
    const result = await engine.intake(spec, options);
    if (result.ok) state.status = "running";
    return result;
  }

  /**
   * The one bounded advancement contract used by the bounded scheduler, `/ax/recover`, and any
   * embedder. Disabled is a deliberate skip; missing schema, workers or bindings are BLOCKED. The
   * scheduler must not report a healthy tick when a required dependency is absent.
   */
  async function advance({ limit = maxTasksPerRun, signal = null, deadlineMs = null, runId = null } = {}) {
    const allowed = guard();
    if (!allowed.ok) {
      const skipped = allowed.code === "missions_disabled";
      return {
        skipped,
        status: skipped ? ADVANCE_STATUS.SKIPPED : ADVANCE_STATUS.BLOCKED,
        ...allowed,
        // `allowed` carries ok:false for every unguarded state. A deliberate skip is not a fault, so it
        // is restored after the spread; otherwise every scheduler tick would fail while missions are
        // intentionally disabled and the bounded scheduler would report a mission-pass failure.
        ok: skipped === true,
        limit: Math.max(1, Math.min(5, Number(limit) || Number(maxTasksPerRun) || 2)),
        runId: runId ? String(runId).slice(0, 80) : null,
        missions: null,
        workOrders: { ready: false, code: allowed.code },
        graph: graphAdvancer ? { ready: true, skipped: true, code: allowed.code } : { ready: false, code: "mission_graph_not_attached" },
        escalations: [],
        findings: [],
        degraded: skipped ? [] : [allowed.code],
        blocked: skipped ? [] : [allowed.code],
        durationMs: 0
      };
    }
    state.steps += 1;
    state.running = true;
    state.status = "running";
    try {
      const workOrders = typeof sharedService?.scanWorkOrders === "function" &&
        typeof sharedService?.recoverWorkOrder === "function"
        ? {
            scan: () => sharedService.scanWorkOrders(),
            recover: ({ workOrderId }) => sharedService.recoverWorkOrder({ workOrderId })
          }
        : null;
      const loop = createAdvanceLoop({
        missions: engine,
        workOrders,
        graph: graphAdvancer,
        now,
        log
      });
      const report = await loop.advance({
        limit: Math.max(1, Math.min(5, Number(limit) || Number(maxTasksPerRun) || 2)),
        signal,
        deadlineMs,
        runId
      });
      if (report.status === ADVANCE_STATUS.BLOCKED) {
        state.lastError = report.code || "advance_blocked";
        state.status = "blocked";
      } else {
        state.lastError = report.degraded?.[0] || null;
        state.status = "running";
      }
      let deliveryRecovery = null;
      try {
        deliveryRecovery = await reconcileDeliveryOutcomes({ limit });
      } catch (error) {
        deliveryRecovery = { ok: false, code: "delivery_recovery_failed", state: "unavailable", scanned: 0, completed: 0, advanced: 0, failedMissions: 0, deferred: 0, failed: 1, stranded: 1, findings: [{ code: String(error?.message || error).slice(0, 80) }] };
      }
      // A durable observation for the cockpit and supervisor: the last bounded pass and what it found.
      // It is history with a timestamp, never a claim that the condition is still current.
      state.lastDeliveryRecovery = deliveryRecovery ? { ...deliveryRecovery, at: now() } : null;
      return { ...report, deliveryRecovery };
    } finally {
      state.running = false;
    }
  }

  /**
   * Legacy recovery endpoint shape. It delegates to the same `advance` contract, then translates a
   * deliberate skip back to the historical `ok:false / missions_disabled` response so existing
   * clients do not mistake a disabled runtime for a successful recovery.
   */
  async function tick(options = {}) {
    const report = await advance(options);
    if (report.skipped) return { ok: false, code: report.code, status: report.status };
    return report;
  }

  async function approve(input) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    return engine.approve(input);
  }

  async function missions({ status = null, limit = 50 } = {}) {
    const allowed = guard();
    if (!allowed.ok) return { ...allowed, missions: [] };
    return { ok: true, missions: await engine.list({ status, limit }) };
  }

  async function mission(id) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    const found = await engine.get(String(id));
    if (!found) return { ok: false, code: "mission_not_found" };
    return { ok: true, mission: found.record };
  }

  function shutdown() {
    const service = sharedService;
    if (service && typeof service.shutdown === "function") return service.shutdown();
    if (engine && typeof engine.shutdown === "function") return engine.shutdown();
    return { ok: true, skipped: true };
  }

  async function status() {
    const counts = state.initialized ? await engine.status() : { total: 0, byStatus: {} };
    const operations = state.initialized && typeof sharedService?.operationsStatus === "function"
      ? await sharedService.operationsStatus()
      : { ok: false, code: "operations_runtime_unavailable", migration: "0023_ax_work_orders" };
    return {
      flag: configuration.flag,
      state: state.status,
      enabled: configuration.enabled,
      configured: configuration.configured,
      initialized: state.initialized,
      running: state.running,
      ownerVerifierConfigured: state.ownerVerifierConfigured,
      verified: Number(counts.byStatus?.completed || 0) > 0,
      migration: { version: MISSION_MIGRATION, ready: state.schemaReady, expectedTables: MISSION_TABLE_NAMES.length, appliedByRuntime: false },
      leases: Boolean(sharedService?.leases || leases),
      workforceEnabled: configuration.workforceEnabled,
      nexusRuntimeEnabled: configuration.nexusRuntimeEnabled,
      counts: { total: counts.total || 0, byStatus: counts.byStatus || {} },
      operations,
      // `null` means no bounded delivery pass has run in this process; it never means "clear".
      deliveryRecovery: state.lastDeliveryRecovery || null,
      artifactStorage: state.initialized && typeof sharedService?.artifactStorage === "function"
        ? sharedService.artifactStorage()
        : { ready: false, durable: false, backend: "unavailable", migration: "0032_ax_artifacts", appliedByRuntime: false },
      steps: state.steps,
      lastError: state.lastError,
      detail: describe(state.status)
    };
  }

  async function operationsStatus() {
    const allowed = guard();
    if (!allowed.ok) return { ...allowed, operations: null };
    if (typeof sharedService?.operationsStatus !== "function") {
      return { ok: false, code: "operations_runtime_unavailable", migration: "0023_ax_work_orders" };
    }
    return sharedService.operationsStatus();
  }

  async function intakeOperations(spec, options) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    if (typeof sharedService?.intakeOperations !== "function") {
      return { ok: false, code: "operations_runtime_unavailable", migration: "0023_ax_work_orders" };
    }
    return sharedService.intakeOperations(spec, options);
  }

  async function applyWorkOrderVerification(input) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    if (typeof sharedService?.applyWorkOrderVerification !== "function") {
      return { ok: false, code: "operations_runtime_unavailable", migration: "0023_ax_work_orders" };
    }
    return sharedService.applyWorkOrderVerification(input);
  }

  async function scanWorkOrders() {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    if (typeof sharedService?.scanWorkOrders !== "function") {
      return { ok: false, code: "operations_runtime_unavailable", migration: "0023_ax_work_orders" };
    }
    return sharedService.scanWorkOrders();
  }

  async function recoverWorkOrder(input) {
    const allowed = guard();
    if (!allowed.ok) return allowed;
    if (typeof sharedService?.recoverWorkOrder !== "function") {
      return { ok: false, code: "operations_runtime_unavailable", migration: "0023_ax_work_orders" };
    }
    return sharedService.recoverWorkOrder(input);
  }

  return Object.freeze({
    status, shutdown, initialize, intake, advance, tick, approve, missions, mission, predictedMissionId, recordDeliveryOutcome, recordDeliveryFailure, reconcileDeliveryOutcomes,
    operationsStatus, intakeOperations, applyWorkOrderVerification, scanWorkOrders, recoverWorkOrder,
    configuration: () => ({ ...configuration })
  });
}

function describe(status) {
  switch (status) {
    case "disabled": return "Disabled by HABITAT_MISSIONS_ENABLED; no mission store was created.";
    case "unconfigured": return "Enabled but the D1 binding is incomplete; no mission store was created.";
    case "schema_missing": return "Migration " + MISSION_MIGRATION + " is missing; the runtime did not create tables and is not running.";
    case "worker_unavailable": return "No workforce is attached; a mission without workers would only produce plans.";
    case "initialization_failed": return "Mission storage could not be initialized; the runtime is not running.";
    case "blocked": return "The last advancement pass was blocked; inspect lastError and the tick ledger.";
    case "running": return "Mission coordination is active.";
    default: return "Mission storage is initialized; no mission has run yet.";
  }
}
