#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import {
  createD1Query,
  createD1RowQuery,
  createNexusWorker,
  readQueueHealth,
  resolveNexusConfig,
  NEXUS_HEARTBEAT_TABLE_SQL
} from "../nexus-runtime.mjs";
import { createStrictD1RowQuery } from "../d1-strict-row-query.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { createToolRegistry } from "../tool-registry.mjs";
import { reconcileCommandHandoffs } from "../ax-command-intake.mjs";
import { createQueryCheckpoints } from "../ax-checkpoint-d1.mjs";
import { sweepAdmissions } from "../ax-admission.mjs";
import { buildReadOnlyNexusAdapters, READ_ONLY_ADAPTER_PREFIXES } from "../nexus-adapter-registration.mjs";
import { createQueryTickRuns } from "../ax-tick-run-repository.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createQueryControlRepository } from "../ax-control-repository.mjs";

/**
 * One-shot Nexus tick.
 *
 * Executes at most one unit of work and exits. It is the scheduler entrypoint: nothing here keeps a
 * process alive, holds a socket, or starts a timer, so it is safe for a Render Cron Job or any other
 * process-per-run scheduler. All state is read from and written to D1, so an interrupted run is
 * recovered by the ordinary lease path on a later tick.
 *
 * Exit codes (a non-zero code is what a scheduler's failure notification reacts to):
 *   0  tick completed and no eligible work is waiting past the stale deadline
 *   1  tick failed — D1 unreachable, schema unavailable, claim failed, or an unexpected error
 *   2  tick completed but the queue is stale: eligible work has waited past
 *      NEXUS_STALE_QUEUE_SECONDS. Throughput or scheduling is the problem, not correctness.
 *   3  not runnable — required D1 configuration missing or invalid, or NEXUS_RUNTIME_ENABLED is not
 *      exactly "true". Nothing was attempted.
 *   4  execution controls refused this tick: the owner paused or stopped execution, a safety
 *      invariant failed, or a configured bound (queue, concurrency) was reached. No adapter ran.
 *
 * stdout is exactly one JSON line and contains no credential, so it can be captured as evidence.
 */

const REQUIRED_ENV = ["CLOUDFLARE_ACCOUNT_ID", "HABITAT_D1_DATABASE_ID", "HABITAT_D1_API_TOKEN"];
const SCHEMA_VERSION = 1;

export function missingConfiguration(env = {}) {
  return REQUIRED_ENV.filter(key => !String(env?.[key] || "").trim());
}

function commandD1(env) {
  return {
    accountId: String(env.CLOUDFLARE_ACCOUNT_ID || "").trim(),
    databaseId: String(env.HABITAT_D1_DATABASE_ID || "").trim(),
    apiToken: String(env.HABITAT_D1_API_TOKEN || "").trim()
  };
}

function reportOf(extra) {
  return { schemaVersion: SCHEMA_VERSION, ...extra };
}

/**
 * A tick that cannot prove its durable run record exists must not execute. This is an execution
 * entrypoint: the one-shot worker claims and runs tasks, so an unavailable ledger is a hard refusal,
 * not a diagnostic. Return before the engine, worker or adapters are constructed.
 */
function ledgerRefusal(code, startedAt) {
  return {
    exitCode: 1,
    report: reportOf({
      ok: false,
      state: "tick_ledger_unavailable",
      reason: code,
      tickStartedAt: startedAt,
      finishedAt: new Date().toISOString(),
      tickRun: { available: false, code }
    })
  };
}

const TICK_CAPABILITY_IDS = ["handoffReconciliation", "admissionSweep", "checkpointPersistence"];

/**
 * Per-capability lifecycle evidence, written as the tick reaches each step.
 *
 * The run row is written first, so it can only prove that the entrypoint started. This ledger keeps
 * the separate fact for each capability: reached and mounted, unavailable, failed, or never
 * attempted. Each step flushes before the tick moves on, so a crash, timeout or exception leaves the
 * facts that already happened instead of losing all of them at close time.
 */
function createCapabilityEvidence({ tickRuns, runRecord }) {
  const snapshot = Object.fromEntries(TICK_CAPABILITY_IDS.map(id => [id, { state: "not_attempted" }]));
  async function flush() {
    if (!tickRuns || typeof tickRuns.recordCapabilities !== "function" || !runRecord?.id) {
      return { recorded: false, reason: "tick_run_unavailable" };
    }
    try {
      const answer = await tickRuns.recordCapabilities({ runId: runRecord.id, capabilities: snapshot });
      return answer && answer.ok === true
        ? { recorded: answer.recorded !== false, reason: null }
        : { recorded: false, reason: "capability_evidence_rejected" };
    } catch {
      return { recorded: false, reason: "capability_evidence_write_failed" };
    }
  }
  async function record(id, patch = {}) {
    // Merge: a checkpoint store that was mounted stays mounted when the write result is added later.
    // Null and undefined fields are dropped so the report and the durable record are the same facts.
    const merged = { ...snapshot[id], ...patch, at: new Date().toISOString() };
    snapshot[id] = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== null && value !== undefined));
    return flush();
  }
  return { snapshot: () => ({ ...snapshot }), record, flush };
}

/**
 * Close the durable run row if one is open. Never throws and never changes the tick's exit code: the
 * ledger is diagnostics, while the task outcome is owned by the fenced task repository. A failure to
 * record is reported so an operator sees an incomplete history instead of a missing one.
 */
async function closeTickRun({ tickRuns, runRecord, outcome, stage = null, code = null, detail = null, counters = {}, checkpointStore = null, capabilities = null }) {
  if (!tickRuns || !runRecord || !runRecord.id) return { recorded: false, reason: "tick_run_unavailable" };
  // The evidence write is separate from the close: a failed evidence write must not stop the run
  // from being closed, and a closed run must not be reported as evidence it did not store.
  let evidenceRecorded = false;
  if (capabilities && typeof tickRuns.recordCapabilities === "function") {
    try {
      const answer = await tickRuns.recordCapabilities({ runId: runRecord.id, capabilities });
      evidenceRecorded = Boolean(answer && answer.ok === true && answer.recorded !== false);
    } catch {
      evidenceRecorded = false;
    }
  }
  try {
    const closed = await tickRuns.finish({
      runId: runRecord.id, outcome, stage, code, detail, counters, checkpointStore
    });
    return closed.ok
      ? { recorded: true, runId: runRecord.id, outcome, evidenceRecorded }
      : { recorded: false, reason: closed.code || "tick_run_not_open" };
  } catch {
    return { recorded: false, reason: "tick_run_finish_failed" };
  }
}

function tickRunCounters({ tick, worker, handoffs, admissions }) {
  const checkpoints = typeof worker?.checkpoints === "function" ? worker.checkpoints() : {};
  return {
    tasksClaimed: Number(tick?.claimed || 0),
    tasksCompleted: Number(tick?.completed || 0),
    tasksFailed: Number(tick?.failed || 0) + Number(tick?.exhausted || 0),
    checkpointsSaved: Number(checkpoints.saved || 0),
    checkpointsFailed: Number(checkpoints.failed || 0),
    handoffsReconciled: Number(handoffs?.reconciled || 0),
    admissionsSwept: Number(admissions?.scanned || 0)
  };
}

function configSummary(config) {
  return {
    pollMs: config.pollMs,
    leaseMs: config.leaseMs,
    maxAttempts: config.maxAttempts,
    heartbeatSeconds: config.heartbeatMs / 1000,
    retentionDays: config.retentionDays,
    staleQueueSeconds: config.staleQueueMs / 1000
  };
}

/**
 * Run exactly one tick. Exported for tests: they drive it with a SQLite-backed fetch shim, which is
 * the same code path a deployment takes apart from the network transport.
 */
export async function runTick({ env = process.env, fetchImpl = fetch, rootDir = process.cwd(), log = console, checkpoints: checkpointsOverride = null, adapters: adaptersOverride = null, tickRuns: tickRunsOverride = null, nowMs = Date.now } = {}) {
  const startedAt = new Date().toISOString();
  // Declared outside the main try so both the success path and the catch-all can close the run.
  let tickRuns = null;
  let runRecord = null;
  let runState = { available: false, code: null };
  let reapedRuns = 0;
  // Declared here so both the success path and the catch-all can report the same evidence.
  let capabilityEvidence = null;
  const missing = missingConfiguration(env);
  if (missing.length) {
    return {
      exitCode: 3,
      report: reportOf({
        ok: false,
        state: "disabled",
        reason: "missing_configuration",
        missing,
        tickStartedAt: startedAt,
        finishedAt: new Date().toISOString()
      })
    };
  }

  // One switch for "NEXUS may execute", shared with the mounted runtime. A cron job created by
  // mistake, or left behind after the feature is turned off, must not execute work on its own.
  if (String(env.NEXUS_RUNTIME_ENABLED || "").trim().toLowerCase() !== "true") {
    return {
      exitCode: 3,
      report: reportOf({
        ok: false,
        state: "disabled",
        reason: "NEXUS_RUNTIME_ENABLED is not true",
        tickStartedAt: startedAt,
        finishedAt: new Date().toISOString()
      })
    };
  }

  let config = null;
  try {
    config = resolveNexusConfig(env);
  } catch (error) {
    return {
      exitCode: 3,
      report: reportOf({
        ok: false,
        state: "invalid_configuration",
        reason: String(error?.message || error),
        tickStartedAt: startedAt,
        finishedAt: new Date().toISOString()
      })
    };
  }

  try {
    const d1 = commandD1(env);
    const repository = createD1CommandTaskRepository({ ...d1, fetchImpl });
    const query = createD1Query({ ...d1, fetchImpl });
    // Row-shaped view for the delivery ledger; the task repository consumes the raw D1 shape.
    const rowQuery = createD1RowQuery({ ...d1, fetchImpl });
    // The tick ledger gets a strict view: a malformed D1 envelope must not look like an empty ledger.
    const tickRowQuery = createStrictD1RowQuery({ ...d1, fetchImpl });
    // Idempotent DDL: a first run against an empty database is a supported case.
    await repository.initialize();
    await query(NEXUS_HEARTBEAT_TABLE_SQL);

    // Durable execution control plane. A control state that cannot be read refuses the tick rather
    // than silently executing as if the owner had never paused anything.
    const controlRepository = createQueryControlRepository({ query: rowQuery });
    const controls = createExecutionControls({ repository: controlRepository });
    const controlInit = await controls.initialize();
    if (controlInit && controlInit.ok === false) {
      return {
        exitCode: 1,
        report: reportOf({
          ok: false,
          state: "control_unavailable",
          reason: "execution_control_store_unavailable",
          tickStartedAt: startedAt,
          finishedAt: new Date().toISOString()
        })
      };
    }
    // Identity isolation is an invariant, not a convention: pointing this tick at the production
    // database while a production id is declared stops execution before any claim happens.
    const declaredProductionId = String(env.HABITAT_PRODUCTION_D1_DATABASE_ID || "").trim();
    const invariants = await controls.evaluateInvariants({
      databaseIdentityOk: !declaredProductionId || declaredProductionId !== String(env.HABITAT_D1_DATABASE_ID || "").trim()
    });
    if (invariants && invariants.ok === false) {
      return {
        exitCode: 4,
        report: reportOf({
          ok: false,
          state: "invariant_failed",
          reason: "execution_controls_stopped",
          failures: invariants.failures || [],
          tickStartedAt: startedAt,
          finishedAt: new Date().toISOString()
        })
      };
    }

    // Durable tick ledger. This is an execution path: a database without 0028, a malformed D1
    // envelope and a failed query are all hard refusals. Continuing without a run record would let
    // this one-shot worker claim and run tasks with no durable evidence that a tick happened.
    tickRuns = tickRunsOverride || createQueryTickRuns({ query: tickRowQuery });
    try {
      await tickRuns.verify();
      runState = { available: true, code: null };
    } catch (error) {
      const code = /no such table/i.test(String(error?.message || error)) ? "tick_run_schema_missing" : "tick_run_store_unavailable";
      return ledgerRefusal(code, startedAt);
    }
    // The ledger answer is part of the safety contract: only a fresh, matching run row proves this
    // tick owns a durable record. A rejected, duplicate, malformed or mismatched answer must refuse
    // before the engine exists.
    const runId = "tick_" + randomUUID();
    let begun;
    try {
      begun = await tickRuns.begin({ runId, lane: "nexus_tick", owner: "nexus-tick", startedAt });
    } catch {
      return ledgerRefusal("tick_run_begin_failed", startedAt);
    }
    const begunValid = begun !== null && typeof begun === "object" && !Array.isArray(begun) &&
      begun.ok === true && begun.duplicate !== true &&
      typeof begun.runId === "string" && begun.runId.trim() !== "" && begun.runId === runId;
    if (!begunValid) return ledgerRefusal("tick_run_begin_rejected", startedAt);
    runRecord = { id: begun.runId, duplicate: false };
    // Baseline evidence: every capability is explicitly not attempted until its step is reached. A
    // crash after this point leaves that fact durable instead of leaving the row silent.
    capabilityEvidence = createCapabilityEvidence({ tickRuns, runRecord });
    await capabilityEvidence.flush();
    // A row still 'running' past twice the lease window means the previous process vanished.
    // Close it as interrupted before this tick adds its own row.
    try {
      const stale = await tickRuns.reapStale({ lane: "nexus_tick", maxAgeMs: Math.max(config.leaseMs * 2, 60_000) });
      reapedRuns = stale.reaped;
    } catch {
      // The run row exists; a failed reap is reported but does not remove the record.
      runState = { available: true, code: "tick_run_reap_failed" };
    }

    const engine = createUniversalCommandEngine({ repository, registry: createToolRegistry({ env }) });
    // Recover crashed command handoffs before claiming work, so a reservation whose worker died is
    // re-driven through the same idempotent submit and can be executed in this tick. Best effort:
    // a missing delivery ledger (older schema) is reported, never allowed to fail the whole tick.
    let handoffs = { ok: false, code: "handoff_reconcile_not_attempted" };
    try {
      handoffs = await reconcileCommandHandoffs({ query: rowQuery, engine });
      await capabilityEvidence.record("handoffReconciliation", handoffs.ok === true
        ? { state: "mounted", lastResult: "ok", work: Number(handoffs.attempted || 0), code: null }
        : handoffs.code === "command_engine_unavailable" || handoffs.code === "handoff_ledger_unavailable"
          ? { state: "unavailable", lastResult: null, code: handoffs.code }
          : { state: "failed", lastResult: "failed", code: handoffs.code || "handoff_reconcile_failed" });
    } catch (error) {
      handoffs = { ok: false, code: "handoff_reconcile_failed", error: String(error?.message || error).slice(0, 200) };
      await capabilityEvidence.record("handoffReconciliation", {
        state: "failed", lastResult: "failed", code: "handoff_reconcile_failed"
      });
    }
    // Wake admissions are written once at intake. Sweeping them against the task ledger here is what
    // keeps the one-claim index and the per-agent capacity count from being permanently blocked by a
    // task that finished. Bounded, guarded and idempotent; a missing ledger is reported, not fatal.
    let admissions = { ok: false, code: "admission_sweep_not_attempted" };
    try {
      admissions = await sweepAdmissions({ query: rowQuery });
      // `scanned` is how many rows were examined; only a state change is work. A sweep that returns ok
      // after scanning nothing is an invocation, not recovery work.
      const admissionWork = Number(admissions.completed || 0) + Number(admissions.failed || 0) +
        Number(admissions.claimed || 0) + Number(admissions.abandoned || 0);
      await capabilityEvidence.record("admissionSweep", admissions.ok === true
        ? { state: "mounted", lastResult: "ok", work: admissionWork, scanned: Number(admissions.scanned || 0), code: null }
        : admissions.code === "admission_ledger_unavailable"
          ? { state: "unavailable", lastResult: null, code: admissions.code }
          : { state: "failed", lastResult: "failed", code: admissions.code || "admission_sweep_failed" });
    } catch (error) {
      admissions = { ok: false, code: "admission_sweep_failed", error: String(error?.message || error).slice(0, 200) };
      await capabilityEvidence.record("admissionSweep", {
        state: "failed", lastResult: "failed", code: "admission_sweep_failed"
      });
    }
    // Durable checkpoints are mounted only when the 0026 table exists. A missing schema is reported
    // and the tick runs exactly as before, so an older database never blocks execution.
    let checkpoints = checkpointsOverride;
    let checkpointState;
    if (checkpoints) {
      checkpointState = { store: "injected", reason: null };
    } else {
      const candidate = createQueryCheckpoints({ query: rowQuery });
    try {
        await candidate.verify();
        checkpoints = candidate;
        checkpointState = { store: "d1", reason: null };
      } catch (error) {
        checkpoints = null;
        checkpointState = {
          store: null,
          reason: /no such table/i.test(String(error?.message || error)) ? "checkpoint_schema_missing" : "checkpoint_store_unavailable"
        };
      }
    }
    // The store being reachable is one fact; a checkpoint write succeeding is another, recorded
    // after the tick so a zero-write run is never presented as a successful persistence.
    await capabilityEvidence.record("checkpointPersistence", checkpoints
      ? { state: "mounted", store: checkpointState.store || "injected", code: null }
      : { state: "unavailable", store: null, code: checkpointState.reason || "checkpoint_store_unavailable" });
    const adapters = adaptersOverride || buildReadOnlyNexusAdapters({
      rootDir,
      allowedPrefixes: READ_ONLY_ADAPTER_PREFIXES,
      taskRepository: repository,
      d1Query: query
    });
    const worker = createNexusWorker({ repository, engine, query, adapters, ...config, checkpoints, controls, log });

    const tickStartedMs = nowMs();
    const tick = await worker.tick();
    const tickElapsedMs = nowMs() - tickStartedMs;
    const tickFailed = tick?.ok === false;
    const counters = worker.counters();
    const checkpointCounts = typeof worker.checkpoints === "function" ? worker.checkpoints() : {};
    const checkpointWrites = Number(checkpointCounts.failed) > 0
      ? "failed"
      : Number(checkpointCounts.saved) > 0 ? "ok" : "not_attempted";
    await capabilityEvidence.record("checkpointPersistence", {
      writes: checkpointWrites,
      work: Number(checkpointCounts.saved || 0),
      lastResult: checkpointWrites === "ok" ? "ok" : checkpointWrites === "failed" ? "failed" : null
    });
    let controlSnapshot = null;
    try { controlSnapshot = await controls.snapshot(); } catch { controlSnapshot = null; }
    const tickLimitMs = Number(controlSnapshot?.ok === false ? null : controlSnapshot?.limits?.maxTickDurationMs);
    const durationExceeded = Number.isFinite(tickLimitMs) && tickLimitMs > 0 && tickElapsedMs > tickLimitMs;
    // One durable audit row per tick: owner decisions are audited by the control routes; execution
    // events are audited here so the cockpit's event history is not a UI-only log.
    try {
      await controls.audit({
        event: tick?.skipped ? "tick.blocked" : "tick.completed",
        actor: worker.workerId,
        subject: runRecord?.id ?? null,
        detail: tick?.skipped ? String(tick.reason || "blocked").slice(0, 120) : "claimed " + Number(tick?.claimed || 0) + ", completed " + Number(tick?.completed || 0),
        outcome: durationExceeded ? "duration_exceeded" : tickFailed ? "failed" : "ok",
        dedupeKey: "tick:" + (runRecord?.id || startedAt)
      });
    } catch (error) {
      log.warn?.("NEXUS_TICK: control audit not recorded: " + String(error?.message || error).slice(0, 160));
    }

    let queue = { ok: false, error: "unavailable" };
    try {
      queue = { ok: true, ...(await readQueueHealth(query, { staleAfterMs: config.staleQueueMs })) };
    } catch (error) {
      log.warn?.("NEXUS_TICK: queue read failed: " + String(error?.message || error));
    }
    const staleQueue = queue.ok === true && queue.stale === true;
    // An overrun is not success. The audit row already said duration_exceeded; the run row must
    // agree, or the ledger reports a healthy tick that the next bounded start will refuse.
    const overrun = durationExceeded === true;
    const tickRun = {
      ...runState,
      runId: runRecord?.id ?? null,
      duplicate: runRecord?.duplicate === true,
      reaped: reapedRuns,
      ...(await closeTickRun({
        tickRuns,
        runRecord,
        outcome: overrun ? (tickFailed ? "failed" : "interrupted") : tickFailed ? "failed" : "ok",
        stage: overrun ? "run" : tickFailed ? (tick?.stage || "tick") : "complete",
        code: overrun
          ? (tickFailed ? "duration_exceeded_unsettled" : "duration_exceeded_settled")
          : tickFailed ? "tick_failed" : null,
        detail: overrun
          ? "elapsed " + tickElapsedMs + "ms exceeded " + tickLimitMs + "ms"
          : tickFailed ? String(tick?.error || "tick reported failure").slice(0, 200) : null,
        counters: tickRunCounters({ tick, worker, handoffs, admissions }),
        checkpointStore: checkpointState.store,
        capabilities: capabilityEvidence.snapshot()
      }))
    };

    const controlBlocked = tick?.skipped === true && ["paused", "stopped", "concurrency_limit", "queue_saturated", "control_unavailable"].includes(tick?.reason);
    return {
      exitCode: overrun ? 1 : controlBlocked ? 4 : tickFailed ? 1 : staleQueue ? 2 : 0,
      report: reportOf({
        ok: !tickFailed && !overrun,
        state: overrun ? "duration_exceeded" : controlBlocked ? "control_blocked" : tickFailed ? "tick_failed" : staleQueue ? "queue_stale" : "ticked",
        control: controlSnapshot && controlSnapshot.ok !== false
          ? { state: controlSnapshot.state || null, limits: controlSnapshot.limits || null, scheduler: controlSnapshot.scheduler || null }
          : { state: "unavailable", limits: null, scheduler: null },
        tickElapsedMs,
        durationExceeded,
        workerId: worker.workerId,
        tickStartedAt: startedAt,
        finishedAt: new Date().toISOString(),
        tick,
        handoffs,
        admissions,
        checkpoints: { ...checkpointState, ...worker.checkpoints() },
        // The same per-capability facts that were written to the durable run record.
        capabilities: capabilityEvidence.snapshot(),
        counters,
        tickRun,
        queue,
        staleQueue,
        heartbeat: worker.heartbeat(),
        config: configSummary(config)
      })
    };
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500);
    const tickRun = {
      ...runState,
      runId: runRecord?.id ?? null,
      duplicate: runRecord?.duplicate === true,
      reaped: reapedRuns,
      ...(await closeTickRun({
        tickRuns,
        runRecord,
        outcome: "failed",
        stage: "tick",
        code: "tick_error",
        detail: message.slice(0, 200),
        capabilities: capabilityEvidence ? capabilityEvidence.snapshot() : null
      }))
    };
    return {
      exitCode: 1,
      report: reportOf({
        ok: false,
        state: "failed",
        reason: "tick_error",
        error: message,
        capabilities: capabilityEvidence ? capabilityEvidence.snapshot() : null,
        tickRun,
        tickStartedAt: startedAt,
        finishedAt: new Date().toISOString(),
        config: configSummary(config)
      })
    };
  }
}

export async function main({ env = process.env, fetchImpl = fetch, rootDir = process.cwd(), stdout = process.stdout, log = console } = {}) {
  const { exitCode, report } = await runTick({ env, fetchImpl, rootDir, log });
  stdout.write(JSON.stringify(report) + "\n");
  return exitCode;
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
      process.stderr.write(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ok: false, state: "crashed", error: String(error?.message || error) }) + "\n");
      process.exitCode = 1;
    }
  );
}
