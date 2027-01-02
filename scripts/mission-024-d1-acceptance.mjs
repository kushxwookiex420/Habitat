#!/usr/bin/env node
/**
 * Mission 024: bounded staging acceptance planner.
 *
 * This file is a plan, not an executor. It never opens a socket, never reads D1, never writes D1 and
 * never dispatches a workflow. It answers three questions for the owner:
 *
 *   1. Does the declared target look like staging and not production?
 *   2. What does each acceptance gate read and write, with which credential?
 *   3. Does the owner hold the approval phrase for exactly one gate?
 *
 * The approval phrases are separate on purpose. Approval for one gate never enables another gate,
 * which is why `gateApproval` takes a gate id and compares one exact string.
 *
 * Every write listed here is a claim about what the deployed service will do. This script cannot
 * cause any of them. `executePlan` always refuses, so a caller cannot turn the plan into an
 * unapproved database write.
 */

export const GATES = Object.freeze(["A", "B", "C", "D", "E", "F", "G"]);

/** Every table an acceptance gate may write. A gate may not name a table outside this list. */
export const WRITE_TABLES = Object.freeze([
  "habitat_ax_supervisor_cycles",
  "habitat_ax_operational_events",
  "habitat_ax_recovery_decisions",
  "habitat_ax_scheduler",
  "habitat_ax_tick_runs",
  "habitat_ax_task_deliveries",
  "habitat_ax_missions",
  "habitat_ax_provider_executions",
  "habitat_ax_artifact_objects",
  "habitat_ax_artifact_manifests",
  "habitat_ax_artifact_verifications"
]);

/** Tables the acceptance run depends on. A missing table stops the run before any write. */
export const REQUIRED_TABLES = Object.freeze([
  "habitat_ax_scheduler",
  "habitat_ax_tick_runs",
  "habitat_ax_task_deliveries",
  "habitat_ax_run_checkpoints",
  "habitat_ax_provider_executions",
  "habitat_ax_artifact_manifests"
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[0-9a-f]{32}$/i;

function value(env, name) {
  return String(env?.[name] ?? "").trim();
}

/**
 * Read the target identity from names only. No value is returned to the caller beyond the last four
 * characters of the account id, which is not a credential.
 */
export function evaluateTarget(env = {}) {
  const accountId = value(env, "CLOUDFLARE_ACCOUNT_ID");
  const databaseId = value(env, "HABITAT_D1_DATABASE_ID") || value(env, "STAGING_D1_DATABASE_ID");
  const expected = value(env, "HABITAT_EXPECTED_STAGING_D1_DATABASE_ID");
  const production = value(env, "HABITAT_PRODUCTION_D1_DATABASE_ID") || value(env, "PRODUCTION_D1_DATABASE_ID");
  const declared = value(env, "HABITAT_ENVIRONMENT").toLowerCase();

  if (!accountId) return { ok: false, code: "account_id_missing" };
  if (!ACCOUNT.test(accountId)) return { ok: false, code: "account_id_malformed" };
  if (!databaseId) return { ok: false, code: "target_database_missing" };
  if (!UUID.test(databaseId)) return { ok: false, code: "target_database_malformed" };
  if (!production) return { ok: false, code: "production_database_missing" };
  if (!UUID.test(production)) return { ok: false, code: "production_database_malformed" };
  if (databaseId.toLowerCase() === production.toLowerCase()) {
    return { ok: false, code: "staging_target_equals_production" };
  }
  if (expected && databaseId.toLowerCase() !== expected.toLowerCase()) {
    return { ok: false, code: "staging_target_mismatch" };
  }
  if (declared !== "staging") return { ok: false, code: "environment_not_declared_staging" };

  return {
    ok: true,
    code: "staging_target_confirmed",
    accountIdSuffix: accountId.slice(-4),
    databaseId,
    productionIdDiffers: true
  };
}

/** One exact phrase per gate. Case, spacing and prefixes are not normalized. */
export function approvalPhrase(gate) {
  const id = String(gate || "").toUpperCase();
  if (!GATES.includes(id)) return null;
  return "approve-mission-024-gate-" + id;
}

export function gateApproval(env = {}, gate = "") {
  const id = String(gate || "").toUpperCase();
  const expected = approvalPhrase(id);
  if (!expected) return { ok: false, gate: id || null, approved: false, code: "gate_unknown" };
  const supplied = String(env?.HABITAT_ACCEPTANCE_APPROVAL ?? "");
  if (!supplied) return { ok: true, gate: id, approved: false, code: "approval_phrases_required" };
  if (supplied !== expected) return { ok: true, gate: id, approved: false, code: "approval_phrase_mismatch" };
  return { ok: true, gate: id, approved: true, code: "gate_approved" };
}

/**
 * The gates, in order. `status` is `ready` only when the code path exists and no activation flag is
 * missing. Gate G is `blocked` because the durable artifact verifier is not wired into the worker.
 */
export const ACCEPTANCE_STEPS = Object.freeze([
  Object.freeze({
    gate: "A",
    title: "Read-only staging identity and health",
    status: "ready",
    command: "curl -fsS https://habitat-staging-e3ie.onrender.com/health",
    d1Command: "CLOUDFLARE_ACCOUNT_ID=<account> STAGING_D1_DATABASE_ID=<staging> PRODUCTION_D1_DATABASE_ID=<production> node scripts/d1-staging-verify.mjs --mode verify",
    credential: "none for /health; HABITAT_D1_API_TOKEN for the read-only D1 verify",
    scopes: [],
    reads: ["/health", "sqlite_master (SELECT only)"],
    writes: [],
    expected: "HTTP 200 and the deployed commit equals the approved head; D1 report ok=true, 8/8 P1 tables, production id differs",
    timeoutSeconds: 180,
    rollback: "nothing to roll back; the gate changes nothing",
    stopOn: ["non-200 health", "deployed commit differs", "staging id equals production", "any P1 table missing"]
  }),
  Object.freeze({
    gate: "B",
    title: "Recovery-only acceptance",
    status: "ready",
    command: "node scripts/nexus-recovery.mjs",
    credential: "CLOUDFLARE_ACCOUNT_ID, HABITAT_D1_API_TOKEN, HABITAT_D1_DATABASE_ID, HABITAT_EXPECTED_STAGING_D1_DATABASE_ID, HABITAT_PRODUCTION_D1_DATABASE_ID",
    scopes: [],
    reads: ["task deliveries", "missions", "tick runs", "supervisor cycles"],
    writes: [
      { table: "habitat_ax_supervisor_cycles", rows: "1 new cycle row, plus a close of a stale running cycle if one exists" },
      { table: "habitat_ax_operational_events", rows: "0 to 2 append-only events" },
      { table: "habitat_ax_recovery_decisions", rows: "0 expected; a decision is recorded, never applied" }
    ],
    expected: "exit 0, 1 cycle, 1 event, 0 applied decisions, 0 reaps; autonomy stays OBSERVE",
    timeoutSeconds: 180,
    rollback: "none needed; rows are append-only and an extra cycle is not a repair",
    stopOn: ["exit 3 identity refusal", "exit 1 read or cycle failure", "any repair", "any claim", "any provider call"]
  }),
  Object.freeze({
    gate: "C",
    title: "Authenticated read and bad-token rejection",
    status: "ready",
    command: "curl -fsS -H 'authorization: Bearer <client-token>' https://habitat-staging-e3ie.onrender.com/ax/v1/status",
    credential: "gateway client token with status:read; a second request uses a deliberately invalid token",
    scopes: ["status:read"],
    reads: ["/ax/v1/status"],
    writes: [],
    expected: "200 for the real token, 401 for the invalid token, no write on either request",
    timeoutSeconds: 180,
    rollback: "nothing to roll back",
    stopOn: ["200 for the invalid token", "any write", "scope other than status:read needed"]
  }),
  Object.freeze({
    gate: "D",
    title: "One bounded scheduler tick",
    status: "ready",
    command: "gh workflow run staging-scheduler-tick.yml -f confirm=tick",
    credential: "repository owner dispatch; HABITAT_AX_COMMAND_TOKEN for the preflight",
    scopes: ["missions:write"],
    reads: ["scheduler queue", "mission graph"],
    writes: [
      { table: "habitat_ax_scheduler", rows: "1 state row updated" },
      { table: "habitat_ax_tick_runs", rows: "1 tick-run row" },
      { table: "habitat_ax_missions", rows: "0 new missions; the queue must be empty first" }
    ],
    expected: "one tick, one tick-run row, no provider row, no duplicate mission",
    timeoutSeconds: 300,
    rollback: "do not delete the tick run; a second tick is a separate approval",
    stopOn: ["non-empty queue", "deployed commit differs", "any provider execution row", "more than one tick in one dispatch"]
  }),
  Object.freeze({
    gate: "E",
    title: "One ci.status task to verified completion",
    status: "ready",
    command: "gh workflow run habitat-task-worker.yml -f worker=manual",
    credential: "HABITAT_STAGING_TASKS_TOKEN with tasks:write",
    scopes: ["tasks:write"],
    reads: ["task delivery", "GitHub Actions runs for one commit"],
    writes: [
      { table: "habitat_ax_task_deliveries", rows: "1 existing row moves acknowledged, running, completed" },
      { table: "habitat_ax_provider_executions", rows: "0; ci.status never dispatches a provider" }
    ],
    expected: "claim, start, progress, complete with evidence, read-back state completed",
    timeoutSeconds: 300,
    rollback: "the lease sweep recovers an abandoned run; do not edit the row by hand",
    stopOn: ["any refusal code", "provider row created", "task state not completed on read-back", "a second task claimed"]
  }),
  Object.freeze({
    gate: "F",
    title: "Restart and checkpoint recovery",
    status: "ready",
    command: "restart the staging service, then read back the task, lease and checkpoint rows",
    credential: "tasks:write for the read-back; hosting dashboard access for the restart",
    scopes: ["tasks:write"],
    reads: ["task delivery", "lease", "checkpoint rows", "provider execution rows"],
    writes: [
      { table: "habitat_ax_task_deliveries", rows: "0 new rows; at most 1 lease state update on an existing row" }
    ],
    expected: "the checkpoint rows survive; a lease left by an interrupted run is recovered once; no duplicate execution",
    timeoutSeconds: 600,
    rollback: "if a duplicate execution appears, stop the worker and record the execution ids before any further run",
    stopOn: ["a second provider execution for one task", "a checkpoint disappeared", "the task returned to queued with no lease owner"]
  }),
  Object.freeze({
    gate: "G",
    title: "Provider execution with a durable artifact verifier",
    status: "blocked",
    command: "not prepared; scripts/habitat-agent-worker.mjs refuses with agent_artifact_verifier_unconfigured",
    credential: "HABITAT_PROVIDER_EXECUTION_ENABLED=true, HABITAT_OPENHANDS_BASE_URL, HABITAT_OPENHANDS_API_KEY",
    scopes: ["tasks:write"],
    reads: ["task delivery", "provider execution ledger", "artifact store"],
    writes: [
      { table: "habitat_ax_provider_executions", rows: "1 row per execution, written before the provider call" },
      { table: "habitat_ax_artifact_objects", rows: "unbounded by the current design; needs a stated cap first" },
      { table: "habitat_ax_artifact_manifests", rows: "1 manifest per task" },
      { table: "habitat_ax_artifact_verifications", rows: "1 pending, then 1 terminal verdict" }
    ],
    expected: "blocked until the durable verifier is wired and tested; provider activation stays off",
    timeoutSeconds: 0,
    rollback: "not applicable while blocked",
    stopOn: ["any attempt to enable the provider flag before the verifier is wired"]
  })
]);

/** Build the plan. Reads no file, no network, no D1. */
export function buildPlan({ env = {}, gate = null } = {}) {
  const target = evaluateTarget(env);
  const requested = gate ? String(gate).toUpperCase() : null;
  if (requested && !GATES.includes(requested)) {
    return { ok: false, code: "gate_unknown", gate: requested, plannerWrites: 0 };
  }
  const steps = requested ? ACCEPTANCE_STEPS.filter((step) => step.gate === requested) : ACCEPTANCE_STEPS;
  return {
    ok: target.ok,
    code: target.ok ? "plan_ready" : target.code,
    plannerWrites: 0,
    plannerNetworkCalls: 0,
    identity: target,
    approval: requested ? gateApproval(env, requested) : null,
    gates: steps.map((step) => step.gate),
    blockedGates: steps.filter((step) => step.status !== "ready").map((step) => step.gate),
    requiredTables: [...REQUIRED_TABLES],
    steps
  };
}

/**
 * There is no execution path here. The owner performs each gate with its own approval; this module
 * must not be able to write to D1 even if someone calls it with an approved environment.
 */
export function executePlan() {
  return {
    ok: false,
    code: "owner_execution_required",
    writes: 0,
    detail: "This planner never writes. Run one gate at a time under its own approval."
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === "file://" + process.argv[1];
if (invokedDirectly) {
  const gateIndex = process.argv.indexOf("--gate");
  const gate = gateIndex > -1 ? process.argv[gateIndex + 1] : null;
  const plan = buildPlan({ env: process.env, gate });
  console.log(JSON.stringify(plan, null, 2));
  process.exitCode = plan.ok ? 0 : 1;
}
