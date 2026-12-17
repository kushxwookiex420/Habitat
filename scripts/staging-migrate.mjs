#!/usr/bin/env node
/**
 * Guarded application of migrations 0010 through the latest to the non-production D1 database.
 *
 * Order of operations is deliberate:
 *  1. validate the target and refuse production before any network request;
 *  2. read-only preflight every existing schema prerequisite before requesting a restore point;
 *  3. verify a timestamp-based D1 Time Travel restore point before any migration write;
 *  4. apply only the explicitly scoped migrations and report the ISO timestamp for restore.
 *
 * The token is read from the environment and never printed. Output is JSON; progress goes to stderr.
 */

import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { migrationFiles, runD1StagingVerification } from "./d1-staging-verify.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
export const FROM_MIGRATION = "0010";
export const EXPECTED_TABLES = Object.freeze([
  "habitat_ax_worker_adapters", "habitat_ax_workers", "habitat_ax_worker_assignments",
  "habitat_ax_worker_results", "habitat_ax_worker_audit", "habitat_ax_missions",
  "habitat_ax_mission_events", "habitat_ax_gateway_clients", "habitat_ax_gateway_nonces",
  "habitat_ax_gateway_audit", "habitat_ax_heartbeat_state", "habitat_ax_heartbeat_events",
  "habitat_ax_heartbeat_deliveries", "habitat_ax_gateway_rate_limits", "habitat_ax_mcp_subscriptions",
  "habitat_ax_mcp_verifications",   "habitat_ax_mcp_events", "habitat_ax_mcp_deliveries",
  "habitat_ax_mcp_delivery_leases",
  // 0020 Ax Browser
  "habitat_ax_browser_sessions", "habitat_ax_browser_actions", "habitat_ax_browser_captures",
  // 0021 Ax cockpit
  "habitat_ax_consults", "habitat_ax_work_sessions", "habitat_ax_session_checkpoints",
  "habitat_ax_session_decisions", "habitat_ax_session_facts", "habitat_ax_supervisor_incidents",
  "habitat_ax_control_flags",
  // 0024 ChatGPT submission reservations
  "habitat_ax_chatgpt_submissions",
  // 0034 cross-client commit acceptance claim
  "habitat_ax_acceptance_claims",
  // 0035 per-run capability evidence
  "habitat_ax_tick_run_capabilities",
  // 0036 storage lease clock high-water table
  "habitat_ax_lease_clock",
  // 0037 expired-acknowledgement reconciliation audit
  "habitat_ax_ack_reconciliations",
  // 0038 provider-neutral execution bridge lifecycle, append-only history and escalations
  "habitat_ax_task_lifecycle", "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations",
  // 0039 execution bridge hardening: lease fencing tokens and durable execution attempts
  "habitat_ax_task_leases", "habitat_ax_task_execution_attempts",
  // 0041 owner-authorized task recovery ledger
  "habitat_ax_task_recoveries",
  // 0042 mission transition authorization ledger
  "habitat_ax_mission_transitions",
  // 0043 durable mission intake outbox
  "habitat_ax_mission_outbox",
  // 0044 canonical payload-bound intake outbox and mission-scoped approval identities
  "habitat_ax_mission_intake_outbox", "habitat_ax_mission_approval_ids",
  // 0025 GitHub task delivery ledger
  "habitat_ax_task_deliveries",
  // 0026 durable run checkpoints
  "habitat_ax_run_checkpoints",
  // 0027 durable wake admissions
  "habitat_ax_wake_admissions",
  // 0028 durable tick runs
  "habitat_ax_tick_runs",
  // 0031 durable provider execution records
  "habitat_ax_provider_executions",
  // 0032 durable artifacts and verification records
  "habitat_ax_artifact_objects", "habitat_ax_artifact_chunks", "habitat_ax_artifact_manifests",
  "habitat_ax_artifact_verifications"
]);
export const EXPECTED_INDEXES = Object.freeze([
  "habitat_ax_workers_specialty", "habitat_ax_worker_assignments_active_task",
  "habitat_ax_worker_assignments_agent", "habitat_ax_worker_results_task",
  "habitat_ax_worker_audit_action", "habitat_ax_missions_status",
  "habitat_ax_mission_events_mission", "habitat_ax_gateway_clients_token",
  "habitat_ax_heartbeat_events_dedupe", "habitat_ax_heartbeat_events_pending",
  "habitat_ax_mcp_subscriptions_identity", "habitat_ax_mcp_events_event_id",
  "habitat_ax_mcp_events_name_seq", "habitat_ax_mcp_deliveries_identity",
  "habitat_ax_mcp_deliveries_due", "habitat_ax_mcp_delivery_leases_expiry",
  "habitat_ax_browser_sessions_client", "habitat_ax_browser_sessions_state",
  "habitat_ax_browser_actions_session", "habitat_ax_browser_actions_decision",
  "habitat_ax_browser_captures_session",
  "habitat_ax_consults_client", "habitat_ax_consults_status",
  "habitat_ax_session_checkpoints_session", "habitat_ax_session_decisions_session",
  "habitat_ax_session_facts_session", "habitat_ax_supervisor_incidents_status",
  "habitat_ax_supervisor_incidents_severity",
  "habitat_ax_chatgpt_submissions_mission",
  "habitat_ax_acceptance_claims_mission",
  "habitat_ax_tick_run_capabilities_updated",
  "habitat_ax_ack_reconciliations_delivery",
  "habitat_ax_task_lifecycle_due", "habitat_ax_task_lifecycle_events_delivery",
  "habitat_ax_task_escalations_delivery", "habitat_ax_task_escalations_status",
  "habitat_ax_task_execution_attempts_delivery",
  "habitat_ax_task_recoveries_status",
  "habitat_ax_mission_transitions_status",
  "habitat_ax_mission_outbox_mission",
  "habitat_ax_mission_intake_outbox_mission",
  "habitat_ax_task_deliveries_due", "habitat_ax_task_deliveries_mission",
  "habitat_ax_run_checkpoints_thread",
  "habitat_ax_wake_admissions_agent", "habitat_ax_wake_admissions_task",
  "habitat_ax_wake_admissions_one_claim",
  "habitat_ax_tick_runs_lane_started", "habitat_ax_tick_runs_lane_outcome_started",
  "habitat_ax_provider_executions_provider_state", "habitat_ax_provider_executions_task",
  "habitat_ax_artifact_objects_created", "habitat_ax_artifact_manifests_created",
  "habitat_ax_artifact_verifications_state"
]);

// The runner's postcondition requires the complete pre-existing AX schema plus the P1
// finance tables. Verify every one before any write, excluding only the objects the chain's own
// migrations create (0024/0025/0028/0034/0035) — a table this run is about to create cannot also
// be a prerequisite of the run. In particular the 0035 evidence table and index are not required
// before 0035 is applied.
export const REQUIRED_PREMIGRATION_TABLES = Object.freeze(
  EXPECTED_TABLES.filter((name) => ![
    "habitat_ax_chatgpt_submissions",
    "habitat_ax_acceptance_claims",
    "habitat_ax_task_deliveries",
    "habitat_ax_tick_runs",
    "habitat_ax_tick_run_capabilities",
    "habitat_ax_lease_clock",
    "habitat_ax_ack_reconciliations",
    "habitat_ax_task_lifecycle",
    "habitat_ax_task_lifecycle_events",
    "habitat_ax_task_escalations",
    "habitat_ax_task_leases",
    "habitat_ax_task_execution_attempts",
    "habitat_ax_task_recoveries",
    "habitat_ax_mission_transitions",
    "habitat_ax_mission_outbox"
  ].includes(name))
);
export const REQUIRED_PREMIGRATION_INDEXES = Object.freeze(
  EXPECTED_INDEXES.filter((name) => name !== "habitat_ax_chatgpt_submissions_mission" && name !== "habitat_ax_acceptance_claims_mission" && name !== "habitat_ax_tick_run_capabilities_updated" && name !== "habitat_ax_ack_reconciliations_delivery" && !name.startsWith("habitat_ax_task_deliveries_") && !name.startsWith("habitat_ax_task_lifecycle_") && !name.startsWith("habitat_ax_task_escalations_") && name !== "habitat_ax_task_recoveries_status" && name !== "habitat_ax_mission_transitions_status" && name !== "habitat_ax_mission_outbox_mission" && name !== "habitat_ax_mission_intake_outbox_mission" && !name.startsWith("habitat_ax_tick_runs_"))
);

// Migrations 0022, 0023 and 0024 form a dependency chain. A run scoped to 0024 skips the
// earlier files, so every object those files create must be proven to exist first. Resolution is
// transitive: the prerequisites of a migration are the union of what all earlier chain
// migrations create, and never include what the selected migration itself creates.
export const MIGRATION_CREATES = Object.freeze({
  "0022_ax_opportunities.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_opportunities","habitat_ax_opportunity_events"]),
    indexes: Object.freeze(["habitat_ax_opportunities_status","habitat_ax_opportunities_kind","habitat_ax_opportunity_events_opportunity"])
  }),
  "0023_ax_work_orders.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_work_orders","habitat_ax_work_order_events"]),
    indexes: Object.freeze(["habitat_ax_work_orders_status","habitat_ax_work_orders_worker","habitat_ax_work_order_events_order"])
  }),
  "0024_chatgpt_submissions.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_chatgpt_submissions"]),
    indexes: Object.freeze(["habitat_ax_chatgpt_submissions_mission"])
  }),
  "0034_ax_acceptance_claims.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_acceptance_claims"]),
    indexes: Object.freeze(["habitat_ax_acceptance_claims_mission"])
  }),
  "0035_ax_tick_run_capabilities.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_tick_run_capabilities"]),
    indexes: Object.freeze(["habitat_ax_tick_run_capabilities_updated"])
  }),
  "0036_ax_lease_clock.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_lease_clock"]),
    indexes: Object.freeze([])
  }),
  "0037_ax_ack_reconciliations.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_ack_reconciliations"]),
    indexes: Object.freeze(["habitat_ax_ack_reconciliations_delivery"])
  }),
  "0038_ax_execution_bridge.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_task_lifecycle", "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations"]),
    indexes: Object.freeze(["habitat_ax_task_lifecycle_due", "habitat_ax_task_lifecycle_events_delivery", "habitat_ax_task_escalations_delivery", "habitat_ax_task_escalations_status"])
  }),
  "0039_ax_execution_bridge_hardening.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_task_leases", "habitat_ax_task_execution_attempts"]),
    indexes: Object.freeze(["habitat_ax_task_execution_attempts_delivery"])
  }),
  "0040_ax_execution_bridge_escalation.sql": Object.freeze({
    tables: Object.freeze([]),
    indexes: Object.freeze([])
  }),
  "0041_ax_task_recoveries.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_task_recoveries"]),
    indexes: Object.freeze(["habitat_ax_task_recoveries_status"])
  }),
  "0042_ax_mission_transition_security.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_mission_transitions"]),
    indexes: Object.freeze(["habitat_ax_mission_transitions_status"])
  }),
  "0043_ax_approval_lifecycle_integrity.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_mission_outbox"]),
    indexes: Object.freeze(["habitat_ax_mission_outbox_mission"])
  }),
  "0044_ax_approval_recovery_event_integrity.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_mission_intake_outbox", "habitat_ax_mission_approval_ids"]),
    indexes: Object.freeze(["habitat_ax_mission_intake_outbox_mission"])
  }),
  "0025_ax_task_deliveries.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_task_deliveries"]),
    indexes: Object.freeze(["habitat_ax_task_deliveries_due","habitat_ax_task_deliveries_mission"])
  }),
  "0026_ax_run_checkpoints.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_run_checkpoints"]),
    indexes: Object.freeze(["habitat_ax_run_checkpoints_thread"])
  }),
  "0027_ax_wake_admissions.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_wake_admissions"]),
    indexes: Object.freeze([
      "habitat_ax_wake_admissions_agent",
      "habitat_ax_wake_admissions_task",
      "habitat_ax_wake_admissions_one_claim"
    ])
  }),
  "0028_ax_tick_runs.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_tick_runs"]),
    indexes: Object.freeze(["habitat_ax_tick_runs_lane_started", "habitat_ax_tick_runs_lane_outcome_started"])
  }),
  "0030_ax_mission_graph.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_mission_graphs", "habitat_ax_mission_graph_tasks"]),
    indexes: Object.freeze(["habitat_ax_mission_graph_tasks_state"])
  }),
  "0031_ax_provider_executions.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_provider_executions"]),
    indexes: Object.freeze([
      "habitat_ax_provider_executions_provider_state",
      "habitat_ax_provider_executions_task"
    ])
  }),
  "0032_ax_artifacts.sql": Object.freeze({
    tables: Object.freeze([
      "habitat_ax_artifact_objects",
      "habitat_ax_artifact_chunks",
      "habitat_ax_artifact_manifests",
      "habitat_ax_artifact_verifications"
    ]),
    indexes: Object.freeze([
      "habitat_ax_artifact_objects_created",
      "habitat_ax_artifact_manifests_created",
      "habitat_ax_artifact_verifications_state"
    ])
  }),
  "0033_ax_scheduler_fencing.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_scheduler_locks"]),
    indexes: Object.freeze([])
  })
});
// Additive migrations outside the 0022–0028 chain declare their direct prerequisites here. 0035
// stores one evidence row per 0028 run, so the parent tick-run table must already exist. The table
// and index 0035 creates are deliberately absent: a migration is never its own prerequisite.
export const MIGRATION_REQUIRES = Object.freeze({
  "0035_ax_tick_run_capabilities.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_tick_runs"]),
    indexes: Object.freeze([])
  }),
  "0038_ax_execution_bridge.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_task_deliveries", "habitat_ax_lease_clock", "habitat_ax_ack_reconciliations"]),
    indexes: Object.freeze(["habitat_ax_ack_reconciliations_delivery"])
  }),
  "0039_ax_execution_bridge_hardening.sql": Object.freeze({
    tables: Object.freeze([
      "habitat_ax_task_deliveries", "habitat_ax_task_lifecycle",
      "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations"
    ]),
    indexes: Object.freeze([
      "habitat_ax_task_lifecycle_events_delivery",
      "habitat_ax_task_escalations_delivery"
    ])
  }),
  "0040_ax_execution_bridge_escalation.sql": Object.freeze({
    tables: Object.freeze([
      "habitat_ax_task_deliveries", "habitat_ax_task_lifecycle", "habitat_ax_task_lifecycle_events",
      "habitat_ax_task_escalations", "habitat_ax_task_leases", "habitat_ax_task_execution_attempts"
    ]),
    indexes: Object.freeze([
      "habitat_ax_task_lifecycle_events_delivery",
      "habitat_ax_task_escalations_delivery",
      "habitat_ax_task_execution_attempts_delivery"
    ])
  }),
  // 0041 records one recovery against one delivery row in the 0025 ledger and integrates with the
  // 0038/0039 lifecycle and escalation tables. The table and index 0041 creates are deliberately
  // absent: a migration is never its own prerequisite.
  "0041_ax_task_recoveries.sql": Object.freeze({
    tables: Object.freeze([
      "habitat_ax_task_deliveries", "habitat_ax_task_lifecycle",
      "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations"
    ]),
    indexes: Object.freeze([])
  }),
  "0042_ax_mission_transition_security.sql": Object.freeze({
    tables: Object.freeze(["habitat_ax_missions", "habitat_ax_mission_events"]),
    indexes: Object.freeze([])
  }),
  "0043_ax_approval_lifecycle_integrity.sql": Object.freeze({
    tables: Object.freeze([
      "habitat_ax_missions", "habitat_ax_mission_events",
      "habitat_ax_mission_transitions", "habitat_ax_approval_nonces"
    ]),
    indexes: Object.freeze([])
  }),
  "0044_ax_approval_recovery_event_integrity.sql": Object.freeze({
    tables: Object.freeze([
      "habitat_ax_missions", "habitat_ax_mission_events", "habitat_ax_mission_outbox",
      "habitat_ax_mission_transitions", "habitat_ax_approval_nonces"
    ]),
    indexes: Object.freeze([])
  })
});

// 0022's own prerequisites (the 0021 cockpit objects) are part of the global pre-migration list,
// so the chain only has to add what the migrations between the scope start and 0024 create.
const CHAIN = Object.freeze([
  "0022_ax_opportunities.sql", "0023_ax_work_orders.sql", "0024_chatgpt_submissions.sql",
  "0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql",
  "0028_ax_tick_runs.sql"
]);

/** Every object that must already exist for the selected migrations, transitively. */
export function transitivePrerequisites(scoped) {
  const tables = new Set();
  const indexes = new Set();
  for (const name of scoped) {
    const direct = MIGRATION_REQUIRES[name];
    if (direct) {
      for (const table of direct.tables) tables.add(table);
      for (const key of direct.indexes) indexes.add(key);
    }
    const position = CHAIN.indexOf(name);
    if (position <= 0) continue;
    for (let index = 0; index < position; index += 1) {
      const created = MIGRATION_CREATES[CHAIN[index]];
      if (!created) continue;
      for (const table of created.tables) tables.add(table);
      for (const key of created.indexes) indexes.add(key);
    }
  }
  return { tables: [...tables].sort(), indexes: [...indexes].sort() };
}

/** Read-only prerequisite check for the scoped migration chain; never issues a write. */
export function missingChainPrerequisites(scoped, existingTables, existingIndexes) {
  const required = transitivePrerequisites(scoped);
  return {
    tables: required.tables.filter((name) => !existingTables.has(name)),
    indexes: required.indexes.filter((name) => !existingIndexes.has(name))
  };
}

function trimmed(value) {
  return String(value ?? "").trim();
}

/** A stable, non-reversible target marker for evidence; the raw database id is never written. */
function targetEvidence(databaseId) {
  return {
    environment: "staging",
    databaseFingerprint: crypto.createHash("sha256").update(String(databaseId).toLowerCase()).digest("hex").slice(0, 16)
  };
}

/** Remove the raw database id from a lower-level report before it can reach the evidence file. */
function withoutDatabaseId(report) {
  const { databaseId, ...safe } = report || {};
  return safe;
}

function validate(env) {
  const accountId = trimmed(env.CLOUDFLARE_ACCOUNT_ID);
  const token = trimmed(env.HABITAT_D1_API_TOKEN) || trimmed(env.CLOUDFLARE_API_TOKEN);
  const databaseId = trimmed(env.STAGING_D1_DATABASE_ID);
  const productionId = trimmed(env.PRODUCTION_D1_DATABASE_ID);
  if (!accountId || !token || !databaseId) return { ok: false, code: "missing_configuration", error: "CLOUDFLARE_ACCOUNT_ID, a D1 API token and STAGING_D1_DATABASE_ID are required." };
  if (!ACCOUNT_ID.test(accountId)) return { ok: false, code: "malformed_account_id", error: "CLOUDFLARE_ACCOUNT_ID must be the 32-character account id." };
  if (!UUID.test(databaseId)) return { ok: false, code: "malformed_database_id", error: "The target database id must be a D1 UUID." };
  if (!UUID.test(productionId)) return { ok: false, code: "production_id_unavailable", error: "PRODUCTION_D1_DATABASE_ID must be a D1 UUID; refusing without an isolation guard." };
  if (databaseId.toLowerCase() === productionId.toLowerCase()) return { ok: false, code: "staging_is_production", error: "The target equals production. Nothing was sent." };
  return { ok: true, accountId, token, databaseId, productionId };
}

/** Resolve the nearest D1 Time Travel bookmark at/before the supplied ISO timestamp. */
async function verifyTimestampRestorePoint({ accountId, databaseId, token, fetchImpl, timestamp }) {
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/d1/database/" + databaseId + "/time_travel/bookmark?timestamp=" + encodeURIComponent(timestamp);
  let response;
  try {
    response = await fetchImpl(endpoint, { method: "GET", headers: { authorization: "Bearer " + token } });
  } catch (error) {
    return { ok: false, code: "backup_unavailable", error: String(error?.message || error).slice(0, 200) };
  }
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok || body?.success === false) {
    const detail = body?.errors?.map((item) => item?.message).filter(Boolean).join("; ") || "HTTP " + response.status;
    return { ok: false, code: "backup_unavailable", error: "Time Travel bookmark failed: " + String(detail).slice(0, 200) };
  }
  const bookmark = String(body?.result?.bookmark || "").trim();
  if (!bookmark) return { ok: false, code: "backup_unavailable", error: "Time Travel bookmark response had no bookmark." };
  return { ok: true };
}

export async function runStagingMigration({ env = process.env, fetchImpl = fetch, rootDir = process.cwd(), log = () => {} } = {}) {
  const target = validate(env);
  if (!target.ok) return { ...target, mode: "migrate" };

  // An explicit scope keeps a targeted apply from ever reaching a migration the operator did not
  // authorise: the file list is resolved and checked before the restore-point lookup and any SQL is sent.
  const targetIdentity = targetEvidence(target.databaseId);
  const from = trimmed(env.STAGING_MIGRATE_FROM) || FROM_MIGRATION;
  if (!/^\d{4}$/.test(from)) {
    return { ok: false, code: "invalid_migration_scope", error: "STAGING_MIGRATE_FROM must be a four-digit migration prefix.", mode: "migrate", target: targetIdentity };
  }
  const expected = trimmed(env.STAGING_MIGRATE_EXPECT)
    ? trimmed(env.STAGING_MIGRATE_EXPECT).split(",").map((name) => name.trim()).filter(Boolean)
    : null;
  // 0034 through 0041 are exact-scope approvals: the operator must state every file the approval
  // covers. Refuse an unstated scope rather than applying every later file that happens to exist.
  const exactScopes = {
    "0034": "0034_ax_acceptance_claims.sql,0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0035": "0035_ax_tick_run_capabilities.sql,0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0036": "0036_ax_lease_clock.sql,0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0037": "0037_ax_ack_reconciliations.sql,0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0038": "0038_ax_execution_bridge.sql,0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0039": "0039_ax_execution_bridge_hardening.sql,0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0040": "0040_ax_execution_bridge_escalation.sql,0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0041": "0041_ax_task_recoveries.sql,0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0042": "0042_ax_mission_transition_security.sql,0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0043": "0043_ax_approval_lifecycle_integrity.sql,0044_ax_approval_recovery_event_integrity.sql",
    "0044": "0044_ax_approval_recovery_event_integrity.sql"
  };
  const exactRequired = exactScopes[from];
  if (exactRequired && !expected) {
    return {
      ok: false,
      code: "scope_violation",
      error: "STAGING_MIGRATE_FROM=" + from + " requires STAGING_MIGRATE_EXPECT=" + exactRequired + "; nothing was written.",
      mode: "migrate",
      target: targetIdentity,
      scope: { from, expected: null, selected: [] }
    };
  }
  const scoped = migrationFiles(rootDir).filter((name) => Number(name.slice(0, 4)) >= Number(from));
  const scope = { from, expected: expected || null, selected: scoped };
  if (expected && (scoped.length !== expected.length || scoped.some((name, index) => name !== expected[index]))) {
    return {
      ok: false,
      code: "scope_violation",
      error: "the scoped list is " + (scoped.join(",") || "empty") + ", not the authorised " + expected.join(",") + "; nothing was written.",
      mode: "migrate",
      target: targetIdentity,
      scope,
      result: { ok: false, code: "scope_violation", applied: [] }
    };
  }
  // Read-only schema preflight must pass before taking a restore point or issuing any DDL.
  // The D1 query API uses HTTP POST even for SELECT; this call is strictly read-only SQL.
  const preflight = await runD1StagingVerification({ env, mode: "verify", fetchImpl, rootDir });
  if (!preflight.after) {
    return {
      ok: false,
      code: "preflight_unavailable",
      error: preflight.error || "Could not inspect the staging schema.",
      mode: "migrate",
      target: targetIdentity,
      scope,
      writesAttempted: false,
      result: { ok: false, code: "preflight_unavailable", applied: [] }
    };
  }
  const existingTables = new Set(preflight.after.tables || []);
  const existingIndexes = new Set(preflight.after.indexes || []);
  // Objects this run is authorised to create also satisfy the chain: 0026 and 0027 are applied in
  // order, so 0027's dependency on 0026 is met by the same run rather than by a prior deployment.
  const scopedCreatedTables = new Set(scoped.flatMap((name) => (MIGRATION_CREATES[name]?.tables) || []));
  const scopedCreatedIndexes = new Set(scoped.flatMap((name) => (MIGRATION_CREATES[name]?.indexes) || []));
  const chainMissing = missingChainPrerequisites(scoped, existingTables, existingIndexes);
  chainMissing.tables = chainMissing.tables.filter((name) => !scopedCreatedTables.has(name));
  chainMissing.indexes = chainMissing.indexes.filter((name) => !scopedCreatedIndexes.has(name));
  const missingTablesBeforeWrite = [...new Set([
    ...REQUIRED_PREMIGRATION_TABLES.filter((name) => !existingTables.has(name) && !scopedCreatedTables.has(name)),
    ...(preflight.after.missingP1Tables || []).filter((name) => !scopedCreatedTables.has(name)),
    ...chainMissing.tables
  ])];
  const missingIndexesBeforeWrite = [...new Set([
    ...REQUIRED_PREMIGRATION_INDEXES.filter((name) => !existingIndexes.has(name) && !scopedCreatedIndexes.has(name)),
    ...chainMissing.indexes
  ])];
  if (missingTablesBeforeWrite.length || missingIndexesBeforeWrite.length) {
    return {
      ok: false,
      code: "preflight_schema_incomplete",
      mode: "migrate",
      target: targetIdentity,
      scope,
      missing: { tables: missingTablesBeforeWrite, indexes: missingIndexesBeforeWrite },
      writesAttempted: false,
      result: { ok: false, code: "preflight_schema_incomplete", applied: [] },
      note: "Read-only preflight failed. No bookmark request or migration DDL was sent."
    };
  }

  // Persist only the timestamp in the workflow evidence. Cloudflare documents deterministic
  // timestamp-to-bookmark conversion and accepts timestamp directly for restore.
  const recoveryTimestamp = new Date().toISOString();
  const restorePoint = await verifyTimestampRestorePoint({ ...target, fetchImpl, timestamp: recoveryTimestamp });
  if (!restorePoint.ok) {
    return {
      ...restorePoint,
      mode: "migrate",
      target: targetIdentity,
      scope,
      restorePoint: { verified: false, timestamp: null },
      writesAttempted: false,
      result: { ok: false, code: restorePoint.code || "backup_unavailable", applied: [] },
      note: "Refused to migrate without a resolvable Time Travel restore point; nothing was written."
    };
  }
  log("Time Travel restore point verified at " + recoveryTimestamp + " (timestamp only; bookmark withheld)");
  const recovery = {
    timestamp: recoveryTimestamp,
    restore: "POST /accounts/{account_id}/d1/database/{database_id}/time_travel/restore?timestamp=" + encodeURIComponent(recoveryTimestamp),
    retention: "Cloudflare D1 Time Travel retention applies; execute restore within the account's retention window."
  };

  const report = await runD1StagingVerification({ env, mode: "migrate", fromMigration: from, fetchImpl, rootDir, log });
  if (!report.ok) {
    return {
      ...withoutDatabaseId(report),
      target: targetIdentity,
      scope,
      recovery,
      restorePoint: { verified: true, timestamp: recoveryTimestamp },
      result: { ok: false, code: report.code || "migration_failed", applied: report.applied || [] }
    };
  }

  const tables = new Set(report.after?.tables || []);
  const indexes = new Set(report.after?.indexes || []);
  // Readiness is required for everything the authorised scope could have produced. Objects that only
  // a later, unauthorised migration creates are not demanded, so a deliberately scoped run is never
  // failed for not having applied work the operator did not authorise.
  const ceiling = scoped.reduce((max, name) => Math.max(max, Number(name.slice(0, 4))), 0);
  const laterTables = new Set();
  const laterIndexes = new Set();
  for (const [name, created] of Object.entries(MIGRATION_CREATES)) {
    if (Number(name.slice(0, 4)) <= ceiling) continue;
    for (const table of created.tables) laterTables.add(table);
    for (const index of created.indexes) laterIndexes.add(index);
  }
  const requiredTables = new Set([...EXPECTED_TABLES.filter((name) => !laterTables.has(name)), ...scopedCreatedTables]);
  const requiredIndexes = new Set([...EXPECTED_INDEXES.filter((name) => !laterIndexes.has(name)), ...scopedCreatedIndexes]);
  const missingTables = [...requiredTables].filter((name) => !tables.has(name));
  const missingIndexes = [...requiredIndexes].filter((name) => !indexes.has(name));
  const ok = missingTables.length === 0 && missingIndexes.length === 0;
  return {
    ok,
    code: ok ? null : "readiness_schema_incomplete",
    mode: "migrate",
    target: targetIdentity,
    scope,
    productionIdDiffers: true,
    fromMigration: from,
    applied: report.applied,
    before: report.before,
    after: report.after,
    missingTables,
    missingIndexes,
    recovery,
    restorePoint: { verified: true, timestamp: recoveryTimestamp },
    result: { ok, code: ok ? null : "readiness_schema_incomplete", applied: report.applied },
    note: "No token, header, encryption key or credential value appears in this report. Production was never targeted."
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const report = await runStagingMigration({ rootDir: path.resolve(process.cwd()), log: (line) => console.error(line) });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
