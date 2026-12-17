import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Rollback evidence for the P1 migrations.
 *
 * Habitat migrations are forward-only and additive, so there is no `down` file. The honest rollback
 * for 0008/0009 is: stop writing, then drop the seven tables those files created. This harness proves
 * three things that a claim alone cannot:
 *
 *   1. every P1 table is created by 0008/0009 and nothing else is touched;
 *   2. dropping them restores the schema object list to exactly what it was before 0008;
 *   3. pre-existing rows (command tasks, cost ledger, objectives) survive apply, drop and re-apply.
 *
 * What it does **not** prove: that dropping the tables is lossless for P1 data. It is not. Rolling
 * back discards capability snapshots, approvals, revenue events and payouts. Operators must export
 * those first, which the report says plainly.
 */

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/** Reverse order of creation: 0009's tables first, then 0008's. */
export const P1_TABLES = Object.freeze([
  "habitat_ax_treasury_accounts",
  "habitat_ax_payouts",
  "habitat_ax_revenue_events",
  "habitat_ax_channel_rules",
  "habitat_ax_supplier_offers",
  "habitat_ax_suppliers",
  "habitat_ax_access_requests",
  "habitat_ax_capabilities"
]);

/**
 * 0029 is the supervisor's group. It is included in rollbackStatements() because the pre-0008
 * comparison must account for every object a later migration created: an object left behind is
 * reported as `extra`, which is exactly how this group was caught.
 */
export const SUPERVISOR_TABLES = Object.freeze([
  "habitat_ax_recovery_decisions",
  "habitat_ax_operational_events",
  "habitat_ax_supervisor_cycles",
  "habitat_ax_supervisor_state"
]);

export const SUPERVISOR_INDEXES = Object.freeze([
  "habitat_ax_recovery_decisions_task",
  "habitat_ax_operational_events_kind",
  "habitat_ax_operational_events_task",
  "habitat_ax_operational_events_at",
  "habitat_ax_supervisor_cycles_started"
]);

/**
 * 0031 is the provider execution ledger. It is the newest group, so its rollback runs before the
 * pre-0008 comparison, which must otherwise report the table and its indexes as `extra`.
 */
export const PROVIDER_EXECUTION_TABLES = Object.freeze([
  "habitat_ax_provider_executions"
]);

export const PROVIDER_EXECUTION_INDEXES = Object.freeze([
  "habitat_ax_provider_executions_provider_state",
  "habitat_ax_provider_executions_task"
]);

export function providerExecutionRollbackStatements() {
  return [
    ...PROVIDER_EXECUTION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...PROVIDER_EXECUTION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0032 is additive durable artifact storage. It is removed after 0031 in the rollback harness so the
 * pre-0008 schema comparison does not treat its tables or indexes as unexpected.
 */
export const ARTIFACT_TABLES = Object.freeze([
  "habitat_ax_artifact_objects",
  "habitat_ax_artifact_chunks",
  "habitat_ax_artifact_manifests",
  "habitat_ax_artifact_verifications"
]);

export const ARTIFACT_INDEXES = Object.freeze([
  "habitat_ax_artifact_objects_created",
  "habitat_ax_artifact_manifests_created",
  "habitat_ax_artifact_verifications_state"
]);

/**
 * 0033 is the scheduler's additive ownership table. It is not part of P1, so it is removed before the
 * pre-0008 comparison and must come back when the later migrations are replayed.
 */
export const SCHEDULER_LOCK_TABLES = Object.freeze(["habitat_ax_scheduler_locks"]);

export function schedulerLockRollbackStatements() {
  return SCHEDULER_LOCK_TABLES.map(name => "DROP TABLE IF EXISTS " + name);
}

export function artifactRollbackStatements() {
  return [
    ...ARTIFACT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...ARTIFACT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export function rollbackStatements() {
  return P1_TABLES.map(name => "DROP TABLE IF EXISTS " + name);
}

/**
 * 0010 is a later, independent group. It gets its own rollback statements so this harness can still
 * prove the stronger pre-0008 claim without pretending the workforce tables are part of P1.
 */
export const WORKFORCE_TABLES = Object.freeze([
  "habitat_ax_worker_audit",
  "habitat_ax_worker_results",
  "habitat_ax_worker_assignments",
  "habitat_ax_workers",
  "habitat_ax_worker_adapters"
]);

export const WORKFORCE_INDEXES = Object.freeze([
  "habitat_ax_worker_audit_action",
  "habitat_ax_worker_results_task",
  "habitat_ax_worker_assignments_agent",
  "habitat_ax_worker_assignments_active_task",
  "habitat_ax_workers_specialty"
]);

export const WORKFORCE_V1_TABLES = Object.freeze([
  "habitat_ax_workforce_recovery",
  "habitat_ax_workforce_executions",
  "habitat_ax_workforce_leases",
  "habitat_ax_workforce_workers"
]);

export const WORKFORCE_V1_INDEXES = Object.freeze([
  "habitat_ax_workforce_recovery_kind",
  "habitat_ax_workforce_recovery_mission",
  "habitat_ax_workforce_executions_state",
  "habitat_ax_workforce_executions_task",
  "habitat_ax_workforce_leases_mission",
  "habitat_ax_workforce_leases_expiry",
  "habitat_ax_workforce_leases_worker",
  "habitat_ax_workforce_leases_active_task",
  "habitat_ax_workforce_workers_state"
]);

export function workforceV1RollbackStatements() {
  return [
    ...WORKFORCE_V1_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...WORKFORCE_V1_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0019 is additive over 0018, so its rollback runs first. Dropping it revokes every worker credential and
 * loses the nonce, operation and reassignment ledgers; the export requirement is the same as for 0018.
 */
export const WORKFORCE_IDENTITY_TABLES = Object.freeze([
  "habitat_ax_workforce_reassignments",
  "habitat_ax_workforce_operations",
  "habitat_ax_workforce_auth_nonces",
  "habitat_ax_workforce_credentials"
]);

export const WORKFORCE_IDENTITY_INDEXES = Object.freeze([
  "habitat_ax_workforce_reassignments_mission",
  "habitat_ax_workforce_operations_reference",
  "habitat_ax_workforce_operations_state",
  "habitat_ax_workforce_auth_nonces_expiry",
  "habitat_ax_workforce_credentials_expiry",
  "habitat_ax_workforce_credentials_worker"
]);

export function workforceIdentityRollbackStatements() {
  return [
    ...WORKFORCE_IDENTITY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...WORKFORCE_IDENTITY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export const APPROVAL_NONCE_TABLES = Object.freeze(["habitat_ax_approval_nonces"]);

export const APPROVAL_NONCE_INDEXES = Object.freeze([
  "habitat_ax_approval_nonces_mission",
  "habitat_ax_approval_nonces_approval",
  "habitat_ax_approval_nonces_expiry"
]);

export function approvalNonceRollbackStatements() {
  return [
    ...APPROVAL_NONCE_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...APPROVAL_NONCE_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export const MCP_TABLES = Object.freeze(["habitat_ax_mcp_delivery_leases", "habitat_ax_mcp_deliveries", "habitat_ax_mcp_events", "habitat_ax_mcp_verifications", "habitat_ax_mcp_subscriptions"]);

export const MCP_INDEXES = Object.freeze(["habitat_ax_mcp_delivery_leases_expiry", "habitat_ax_mcp_deliveries_due", "habitat_ax_mcp_deliveries_identity", "habitat_ax_mcp_events_name_seq", "habitat_ax_mcp_events_event_id", "habitat_ax_mcp_subscriptions_identity"]);

export function mcpRollbackStatements() {
  return [
    ...MCP_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MCP_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export const RATE_LIMIT_TABLES = Object.freeze(["habitat_ax_gateway_rate_limits"]);

export function rateLimitRollbackStatements() {
  return RATE_LIMIT_TABLES.map(name => "DROP TABLE IF EXISTS " + name);
}

export const HEARTBEAT_TABLES = Object.freeze(["habitat_ax_heartbeat_deliveries", "habitat_ax_heartbeat_events", "habitat_ax_heartbeat_state"]);

export const HEARTBEAT_INDEXES = Object.freeze(["habitat_ax_heartbeat_events_pending", "habitat_ax_heartbeat_events_dedupe"]);

export function heartbeatRollbackStatements() {
  return [
    ...HEARTBEAT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...HEARTBEAT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export const GATEWAY_TABLES = Object.freeze(["habitat_ax_gateway_audit", "habitat_ax_gateway_nonces", "habitat_ax_gateway_clients"]);

export const GATEWAY_INDEXES = Object.freeze(["habitat_ax_gateway_clients_token"]);

export function gatewayRollbackStatements() {
  return [
    ...GATEWAY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...GATEWAY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export const MISSION_TABLES = Object.freeze(["habitat_ax_mission_events", "habitat_ax_missions"]);

export const MISSION_INDEXES = Object.freeze(["habitat_ax_mission_events_mission", "habitat_ax_missions_status"]);

export function missionRollbackStatements() {
  return [
    ...MISSION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export function workforceRollbackStatements() {
  return [
    ...WORKFORCE_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...WORKFORCE_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

async function migrationFiles() {
  const names = (await readdir(MIGRATIONS_DIR)).filter(name => name.endsWith(".sql")).sort();
  return names.map(name => ({ name, path: path.join(MIGRATIONS_DIR, name), version: Number(name.slice(0, 4)) }));
}

async function apply(db, files) {
  for (const file of files) db.exec(await readFile(file.path, "utf8"));
}

function objects(db) {
  return db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
    .map(row => row.type + ":" + row.name);
}

function tables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
}

/**
 * 0020 is an independent, additive group: rolling it back only removes browser sessions, the action log
 * and stored captures. It never touches gateway, workforce or mission tables.
 */
export const BROWSER_TABLES = Object.freeze([
  "habitat_ax_browser_captures",
  "habitat_ax_browser_actions",
  "habitat_ax_browser_sessions"
]);

export const BROWSER_INDEXES = Object.freeze([
  "habitat_ax_browser_captures_session",
  "habitat_ax_browser_actions_decision",
  "habitat_ax_browser_actions_session",
  "habitat_ax_browser_sessions_state",
  "habitat_ax_browser_sessions_client"
]);

export function browserRollbackStatements() {
  return [
    ...BROWSER_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...BROWSER_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0021 is additive and independent: rolling it back removes consultations, work sessions and their
 * append-only history, supervision incidents and control flags. No gateway, browser or mission table
 * is touched, and the emergency-stop flag is lost with it (a stopped system cannot rely on rollback).
 */
export const COCKPIT_TABLES = Object.freeze([
  "habitat_ax_session_facts",
  "habitat_ax_session_decisions",
  "habitat_ax_session_checkpoints",
  "habitat_ax_work_sessions",
  "habitat_ax_supervisor_incidents",
  "habitat_ax_control_flags",
  "habitat_ax_consults"
]);

export const COCKPIT_INDEXES = Object.freeze([
  "habitat_ax_consults_client",
  "habitat_ax_consults_status",
  "habitat_ax_session_checkpoints_session",
  "habitat_ax_session_decisions_session",
  "habitat_ax_session_facts_session",
  "habitat_ax_supervisor_incidents_status",
  "habitat_ax_supervisor_incidents_severity"
]);

export function cockpitRollbackStatements() {
  return [
    ...COCKPIT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...COCKPIT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0022 is additive and independent: rolling it back removes the opportunity records and their
 * append-only status history. No cockpit, browser, gateway or mission table is touched, and no
 * opportunity was ever a source of truth for money or a customer relationship.
 */
export const OPPORTUNITY_TABLES = Object.freeze([
  "habitat_ax_opportunity_events",
  "habitat_ax_opportunities"
]);

export const OPPORTUNITY_INDEXES = Object.freeze([
  "habitat_ax_opportunities_status",
  "habitat_ax_opportunities_kind",
  "habitat_ax_opportunity_events_opportunity"
]);

/**
 * 0023 adds engineering work orders. Rolling it back discards the assignment and verification history with the
 * orders, so the same export-first rule applies as for every other group.
 */
export const WORK_ORDER_TABLES = Object.freeze(["habitat_ax_work_order_events", "habitat_ax_work_orders"]);

export const WORK_ORDER_INDEXES = Object.freeze([
  "habitat_ax_work_order_events_order",
  "habitat_ax_work_orders_status",
  "habitat_ax_work_orders_worker"
]);

export function workOrderRollbackStatements() {
  return [
    ...WORK_ORDER_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...WORK_ORDER_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0024 is the ChatGPT submission reservation layer. Rolling it back removes only its
 * idempotency records; gateway identities and mission records remain intact.
 */

/** 0026 durable run checkpoints: additive, dropped last in the 0025+ group. */
export const CHECKPOINT_TABLES = Object.freeze(["habitat_ax_run_checkpoints"]);
export const CHECKPOINT_INDEXES = Object.freeze(["habitat_ax_run_checkpoints_thread"]);
export function checkpointRollbackStatements() {
  return [
    ...CHECKPOINT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...CHECKPOINT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0028 durable tick runs: additive, diagnostics only. */
export const TICK_RUN_TABLES = Object.freeze(["habitat_ax_tick_runs"]);
export const TICK_RUN_INDEXES = Object.freeze([
  "habitat_ax_tick_runs_lane_started", "habitat_ax_tick_runs_lane_outcome_started"
]);
export function tickRunRollbackStatements() {
  return [
    ...TICK_RUN_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...TICK_RUN_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0030 mission graph: sibling tables only. Every row references 0011's habitat_ax_missions(id), so the
 * rollback must drop the graph before the mission aggregate it points at.
 */
export const MISSION_GRAPH_TABLES = Object.freeze(["habitat_ax_mission_graph_tasks", "habitat_ax_mission_graphs"]);
export const MISSION_GRAPH_INDEXES = Object.freeze(["habitat_ax_mission_graph_tasks_state"]);
export function missionGraphRollbackStatements() {
  return [
    ...MISSION_GRAPH_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_GRAPH_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0027 durable wake admissions: additive, and the partial unique claim index drops with it. */
export const ADMISSION_TABLES = Object.freeze(["habitat_ax_wake_admissions"]);
export const ADMISSION_INDEXES = Object.freeze([
  "habitat_ax_wake_admissions_agent", "habitat_ax_wake_admissions_task",
  "habitat_ax_wake_admissions_one_claim"
]);
export function admissionRollbackStatements() {
  return [
    ...ADMISSION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...ADMISSION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export const CHATGPT_TABLES = Object.freeze(["habitat_ax_chatgpt_submissions"]);
export const CHATGPT_INDEXES = Object.freeze(["habitat_ax_chatgpt_submissions_mission"]);
export const ACCEPTANCE_CLAIM_TABLES = Object.freeze(["habitat_ax_acceptance_claims"]);
export const ACCEPTANCE_CLAIM_INDEXES = Object.freeze(["habitat_ax_acceptance_claims_mission"]);
export const TASK_DELIVERY_TABLES = Object.freeze(["habitat_ax_task_deliveries"]);
export const TASK_DELIVERY_INDEXES = Object.freeze(["habitat_ax_task_deliveries_due", "habitat_ax_task_deliveries_mission"]);
export function taskDeliveryRollbackStatements() {
  return [
    ...TASK_DELIVERY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...TASK_DELIVERY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export function chatgptRollbackStatements() {
  return [
    ...CHATGPT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...CHATGPT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0035 tick capability evidence: additive, dropped before the pre-0008 comparison. */
export const CAPABILITY_EVIDENCE_TABLES = Object.freeze(["habitat_ax_tick_run_capabilities"]);
export const CAPABILITY_EVIDENCE_INDEXES = Object.freeze(["habitat_ax_tick_run_capabilities_updated"]);
export function capabilityEvidenceRollbackStatements() {
  return [
    ...CAPABILITY_EVIDENCE_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...CAPABILITY_EVIDENCE_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/**
 * 0036 is the storage lease-clock high-water table and 0037 is the expired-acknowledgement
 * reconciliation ledger plus its audit trigger. Both are additive over 0025 and must be rolled
 * back before the pre-0008 schema comparison.
 */
export const LEASE_CLOCK_TABLES = Object.freeze(["habitat_ax_lease_clock"]);
export const ACK_RECONCILIATION_TABLES = Object.freeze(["habitat_ax_ack_reconciliations"]);
export const ACK_RECONCILIATION_INDEXES = Object.freeze(["habitat_ax_ack_reconciliations_delivery"]);
export const ACK_RECONCILIATION_TRIGGERS = Object.freeze(["habitat_ax_task_deliveries_ack_reconciled"]);
export function leaseClockRollbackStatements() {
  return LEASE_CLOCK_TABLES.map(name => "DROP TABLE IF EXISTS " + name);
}
export function ackReconciliationRollbackStatements() {
  return [
    ...ACK_RECONCILIATION_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...ACK_RECONCILIATION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...ACK_RECONCILIATION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0038 execution bridge lifecycle: additive tables, indexes and triggers over 0025. */
export const BRIDGE_TABLES = Object.freeze([
  "habitat_ax_task_lifecycle_events",
  "habitat_ax_task_escalations",
  "habitat_ax_task_lifecycle"
]);
export const BRIDGE_INDEXES = Object.freeze([
  "habitat_ax_task_lifecycle_due",
  "habitat_ax_task_lifecycle_events_delivery",
  "habitat_ax_task_escalations_delivery",
  "habitat_ax_task_escalations_status"
]);
export const BRIDGE_TRIGGERS = Object.freeze([
  "habitat_ax_task_lifecycle_events_no_update",
  "habitat_ax_task_lifecycle_events_no_delete",
  "habitat_ax_task_deliveries_lifecycle_insert",
  "habitat_ax_task_deliveries_lifecycle_state"
]);
export function bridgeRollbackStatements() {
  return [
    ...BRIDGE_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...BRIDGE_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...BRIDGE_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0039 execution bridge hardening over 0038: lease fencing, attempts and atomic lifecycle triggers. */
export const BRIDGE_HARDENING_TABLES = Object.freeze([
  "habitat_ax_task_execution_attempts",
  "habitat_ax_task_leases"
]);
export const BRIDGE_HARDENING_INDEXES = Object.freeze(["habitat_ax_task_execution_attempts_delivery"]);
export const BRIDGE_HARDENING_TRIGGERS = Object.freeze([
  "habitat_ax_task_bridge_renewed",
  "habitat_ax_task_bridge_progress",
  "habitat_ax_task_bridge_running_uncertain",
  "habitat_ax_task_bridge_blocked_reported",
  "habitat_ax_task_bridge_completed",
  "habitat_ax_task_bridge_running_timeout",
  "habitat_ax_task_bridge_delivery_timeout_requeue",
  "habitat_ax_task_bridge_delivery_timeout_terminal",
  "habitat_ax_task_bridge_ack_timeout_requeue",
  "habitat_ax_task_bridge_ack_timeout_terminal",
  "habitat_ax_task_bridge_manual_recovery",
  "habitat_ax_task_bridge_promoted",
  "habitat_ax_task_bridge_blocked_for_unavailable_adapter",
  "habitat_ax_task_bridge_blocked_by_policy",
  "habitat_ax_task_bridge_delivered",
  "habitat_ax_task_bridge_acknowledged",
  "habitat_ax_task_bridge_started",
  "habitat_ax_task_bridge_insert",
  "habitat_ax_task_deliveries_blocked_recovery_guard",
  "habitat_ax_task_deliveries_mission_immutable"
]);
export function bridgeHardeningRollbackStatements() {
  return [
    ...BRIDGE_HARDENING_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...BRIDGE_HARDENING_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...BRIDGE_HARDENING_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0040 repeat-escalation triggers over 0039: four replaced triggers, no tables or indexes. */
export const BRIDGE_ESCALATION_TRIGGERS = Object.freeze([
  "habitat_ax_task_bridge_blocked_for_unavailable_adapter",
  "habitat_ax_task_bridge_running_timeout",
  "habitat_ax_task_bridge_delivery_timeout_terminal",
  "habitat_ax_task_bridge_ack_timeout_terminal"
]);
const BRIDGE_HARDENING_SQL = readFileSync(new URL("../migrations/0039_ax_execution_bridge_hardening.sql", import.meta.url), "utf8");
function originalHardeningTriggerSql(name) {
  const match = BRIDGE_HARDENING_SQL.match(new RegExp("CREATE TRIGGER IF NOT EXISTS " + name + "[\\s\\S]*?\\nEND;"));
  if (!match) throw new Error("missing 0039 trigger definition for " + name);
  return match[0];
}
export function bridgeEscalationRollbackStatements() {
  return [
    ...BRIDGE_ESCALATION_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...BRIDGE_ESCALATION_TRIGGERS.map(originalHardeningTriggerSql)
  ];
}

/**
 * 0041 is the dedicated task recovery ledger. It is additive to 0025, and it replaces the 0039
 * blocked-recovery guard plus adds one completion trigger. Rollback drops only those objects and
 * restores the original 0039 guard definition; unrelated bridge state is preserved.
 */
export const TASK_RECOVERY_TABLES = Object.freeze(["habitat_ax_task_recoveries"]);
export const TASK_RECOVERY_INDEXES = Object.freeze(["habitat_ax_task_recoveries_status"]);
export const TASK_RECOVERY_TRIGGERS = Object.freeze(["habitat_ax_task_bridge_recovery_completed"]);
export const BLOCKED_RECOVERY_GUARD_TRIGGER = "habitat_ax_task_deliveries_blocked_recovery_guard";
export function taskRecoveryRollbackStatements() {
  return [
    ...TASK_RECOVERY_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    "DROP TRIGGER IF EXISTS " + BLOCKED_RECOVERY_GUARD_TRIGGER,
    ...TASK_RECOVERY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...TASK_RECOVERY_TABLES.map(name => "DROP TABLE IF EXISTS " + name),
    originalHardeningTriggerSql(BLOCKED_RECOVERY_GUARD_TRIGGER)
  ];
}

/**
 * 0042 is the Mission 191 authoritative mission-transition boundary. It adds one additive ledger
 * table, one index and nine triggers over 0011. Rollback drops only those objects; mission rows,
 * events and approval nonces are untouched.
 */
export const MISSION_TRANSITION_TABLES = Object.freeze(["habitat_ax_mission_transitions"]);
export const MISSION_TRANSITION_INDEXES = Object.freeze(["habitat_ax_mission_transitions_status"]);
export const MISSION_TRANSITION_TRIGGERS = Object.freeze([
  "habitat_ax_missions_insert_guard",
  "habitat_ax_missions_metadata_guard",
  "habitat_ax_missions_metadata_audit",
  "habitat_ax_missions_transition_guard",
  "habitat_ax_missions_transition_audit",
  "habitat_ax_missions_delete_guard",
  "habitat_ax_mission_transitions_insert_guard",
  "habitat_ax_mission_transitions_update_guard",
  "habitat_ax_mission_transitions_delete_guard"
]);
export const MISSION_INTEGRITY_REPLACED_TRIGGERS = Object.freeze([
  "habitat_ax_missions_insert_guard",
  "habitat_ax_missions_metadata_guard",
  "habitat_ax_missions_metadata_audit",
  "habitat_ax_missions_transition_guard"
]);
export const MISSION_OUTBOX_TABLES = Object.freeze(["habitat_ax_mission_outbox"]);
export const MISSION_OUTBOX_INDEXES = Object.freeze(["habitat_ax_mission_outbox_mission"]);
// 0044 adds the payload-bound intake outbox, mission-scoped approval identities and their guards.
export const MISSION_INTEGRITY_TABLES = Object.freeze(["habitat_ax_mission_approval_ids", "habitat_ax_mission_intake_outbox"]);
export const MISSION_INTEGRITY_INDEXES = Object.freeze(["habitat_ax_mission_intake_outbox_mission"]);
export const MISSION_INTEGRITY_TRIGGERS = Object.freeze([
  "habitat_ax_missions_approval_ids_insert",
  "habitat_ax_missions_approval_ids_update",
  "habitat_ax_mission_approval_ids_insert_guard",
  "habitat_ax_mission_intake_outbox_insert_guard",
  "habitat_ax_mission_intake_outbox_update_guard",
  "habitat_ax_mission_intake_outbox_delete_guard",
  "habitat_ax_mission_outbox_mirror_insert",
  "habitat_ax_mission_outbox_mirror_update",
  "habitat_ax_mission_outbox_mirror_delete"
]);
export function missionTransitionRollbackStatements() {
  return [
    ...MISSION_INTEGRITY_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...MISSION_TRANSITION_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...MISSION_INTEGRITY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_INTEGRITY_TABLES.map(name => "DROP TABLE IF EXISTS " + name),
    ...MISSION_OUTBOX_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_OUTBOX_TABLES.map(name => "DROP TABLE IF EXISTS " + name),
    ...MISSION_TRANSITION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_TRANSITION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0044-only rollback to 0043. Re-apply 0043 after these statements so replaced guards are restored. */
export function missionIntegrityRollbackStatements() {
  const replaced = [...new Set([...MISSION_INTEGRITY_REPLACED_TRIGGERS, ...MISSION_TRANSITION_TRIGGERS])];
  return [
    ...MISSION_INTEGRITY_TRIGGERS.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...replaced.map(name => "DROP TRIGGER IF EXISTS " + name),
    ...MISSION_INTEGRITY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_INTEGRITY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0034 cross-client commit claim: additive, dropped in the 0030+ group. */
export function acceptanceClaimRollbackStatements() {
  return [
    ...ACCEPTANCE_CLAIM_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...ACCEPTANCE_CLAIM_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export function opportunityRollbackStatements() {
  return [
    ...OPPORTUNITY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...OPPORTUNITY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

export async function runRollbackChecks() {
  const files = await migrationFiles();
  const before = files.filter(file => file.version <= 7);
  const p1 = files.filter(file => file.version === 8 || file.version === 9);
  const later = files.filter(file => file.version >= 10);
  const report = { ok: true, files: files.map(file => file.name), checks: [] };
  const check = (name, condition, detail = null) => {
    report.checks.push({ name, ok: Boolean(condition), detail });
    if (!condition) report.ok = false;
  };

  const db = new DatabaseSync(":memory:");
  try {
    await apply(db, before);
    const baseline = objects(db);
    check("baseline applies through 0007", tables(db).includes("habitat_ax_cost_ledger"));
    check("no P1 table exists before 0008", P1_TABLES.every(name => !tables(db).includes(name)));

    // Pre-existing rows that a rollback must not disturb.
    const stamp = "2026-11-23T12:00:00.000Z";
    db.prepare("INSERT INTO habitat_command_tasks (id, record_json, status, updated_at) VALUES (?, ?, ?, ?)")
      .run("task_legacy", JSON.stringify({ id: "task_legacy", status: "done", objective: "survive" }), "done", stamp);
    db.prepare("INSERT INTO habitat_ax_cost_ledger (day, state_json, updated_at) VALUES (?, ?, ?)")
      .run("2026-11-23", JSON.stringify({ spentUsd: 0.02 }), stamp);
    db.prepare("INSERT INTO habitat_ax_objectives (id, project, status, record_json, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("obj_legacy", "habitat", "executing", JSON.stringify({ id: "obj_legacy" }), stamp);

    await apply(db, p1);
    check("0008 and 0009 create every P1 table", P1_TABLES.every(name => tables(db).includes(name)));
    await apply(db, later);
    check("0010 creates every workforce table", WORKFORCE_TABLES.every(name => tables(db).includes(name)));
    check("0036 creates the lease clock high-water table",
      LEASE_CLOCK_TABLES.every(name => tables(db).includes(name)));
    check("0037 creates the acknowledgement reconciliation table, index and trigger",
      ACK_RECONCILIATION_TABLES.every(name => tables(db).includes(name)) &&
      ACK_RECONCILIATION_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      ACK_RECONCILIATION_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0038 creates the bridge lifecycle, history and escalation tables, indexes and triggers",
      BRIDGE_TABLES.every(name => tables(db).includes(name)) &&
      BRIDGE_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      BRIDGE_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0039 creates lease fencing, execution attempts and atomic lifecycle triggers",
      BRIDGE_HARDENING_TABLES.every(name => tables(db).includes(name)) &&
      BRIDGE_HARDENING_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      BRIDGE_HARDENING_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0041 creates the task recovery ledger, index and completion trigger",
      TASK_RECOVERY_TABLES.every(name => tables(db).includes(name)) &&
      TASK_RECOVERY_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      TASK_RECOVERY_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0042 creates the mission transition ledger, index and guards",
      MISSION_TRANSITION_TABLES.every(name => tables(db).includes(name)) &&
      MISSION_TRANSITION_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      MISSION_TRANSITION_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0043 creates the mission intake outbox and stricter guards",
      MISSION_OUTBOX_TABLES.every(name => tables(db).includes(name)) &&
      MISSION_OUTBOX_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      MISSION_TRANSITION_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0044 creates the payload-bound intake outbox, approval identities and guards",
      MISSION_INTEGRITY_TABLES.every(name => tables(db).includes(name)) &&
      MISSION_INTEGRITY_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      MISSION_INTEGRITY_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    let initialCompletedBlocked = false;
    try {
      db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('mig0043_completed', 'habitat', 'completed', 1, ?, ?, ?)")
        .run(JSON.stringify({ id: "mig0043_completed", status: "completed", version: 1 }), stamp, stamp);
    } catch (error) {
      initialCompletedBlocked = /mission_initial_status_not_allowed/.test(String(error.message));
    }
    check("0043 rejects direct initial completed creation", initialCompletedBlocked);
    db.prepare("INSERT INTO habitat_ax_missions (id, project, status, version, record_json, created_at, updated_at) VALUES ('mig0042_probe', 'habitat', 'planned', 1, ?, ?, ?)")
      .run(JSON.stringify({ id: "mig0042_probe", status: "planned", version: 1 }), stamp, stamp);
    let directTransitionBlocked = false;
    try {
      db.prepare("UPDATE habitat_ax_missions SET status = 'completed', version = 2, record_json = json_set(record_json, '$.status', 'completed', '$.version', 2) WHERE id = 'mig0042_probe'").run();
    } catch (error) {
      directTransitionBlocked = /mission_transition_denied/.test(String(error.message));
    }
    check("0042 rejects a direct SQL status transition without a matching ledger row", directTransitionBlocked);
    check("0011 creates every mission table", MISSION_TABLES.every(name => tables(db).includes(name)));
    check("0012 creates every gateway table", GATEWAY_TABLES.every(name => tables(db).includes(name)));
    check("0013 creates every heartbeat table", HEARTBEAT_TABLES.every(name => tables(db).includes(name)));
    check("0014 creates the shared rate-limit table", RATE_LIMIT_TABLES.every(name => tables(db).includes(name)));
    check("0015 creates every MCP events table", MCP_TABLES.every(name => tables(db).includes(name)));
    check("0017 creates the approval nonce registry", APPROVAL_NONCE_TABLES.every(name => tables(db).includes(name)));
    check("0018 creates every workforce v1 table", WORKFORCE_V1_TABLES.every(name => tables(db).includes(name)));
    check("0019 creates every workforce identity table", WORKFORCE_IDENTITY_TABLES.every(name => tables(db).includes(name)));
    check("0020 creates every Ax Browser table", BROWSER_TABLES.every(name => tables(db).includes(name)));
    check("0021 creates every cockpit table", COCKPIT_TABLES.every(name => tables(db).includes(name)));
    check("0022 creates every opportunity table", OPPORTUNITY_TABLES.every(name => tables(db).includes(name)));
    check("0023 creates every work-order table", WORK_ORDER_TABLES.every(name => tables(db).includes(name)));
    check("0025 creates the task delivery ledger", TASK_DELIVERY_TABLES.every(name => tables(db).includes(name)) && TASK_DELIVERY_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0028 creates the durable tick-run ledger", TICK_RUN_TABLES.every(name => tables(db).includes(name)) && TICK_RUN_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0035 creates the tick capability evidence table and its index",
      CAPABILITY_EVIDENCE_TABLES.every(name => tables(db).includes(name)) &&
      CAPABILITY_EVIDENCE_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0030 creates the mission graph tables and index", MISSION_GRAPH_TABLES.every(name => tables(db).includes(name)) && MISSION_GRAPH_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0024 creates every ChatGPT submission table", CHATGPT_TABLES.every(name => tables(db).includes(name)) && CHATGPT_INDEXES.every(name => objects(db).includes("index:" + name)));
    // 0018 stands alone: a database that stops there still has a working lease layer.
    check("0018 tables do not depend on 0019 tables", tables(db).includes("habitat_ax_workforce_leases") && tables(db).includes("habitat_ax_workforce_credentials"));

    db.prepare("INSERT INTO habitat_ax_capabilities (id, kind, state, requires_approval, record_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("cap_1", "fulfillment", "policy_only", 1, JSON.stringify({ id: "cap_1" }), stamp);
    db.prepare("INSERT INTO habitat_ax_access_requests (id, kind, capability_id, status, fingerprint, amount_cents, currency, requested_at, expires_at, record_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("apr_1", "purchase", null, "approved", "sha256:x", 1237, "USD", stamp, stamp, JSON.stringify({ id: "apr_1" }), stamp);
    db.prepare("INSERT INTO habitat_ax_revenue_events (id, state, currency, amount_cents, occurred_at, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("rev_1", "settled", "USD", 4500, stamp, JSON.stringify({ id: "rev_1" }), stamp);

    // Rollback: later groups first, then P1.
    for (const statement of workforceIdentityRollbackStatements()) db.exec(statement);
    check("0019 rollback removes every workforce identity table and index",
      WORKFORCE_IDENTITY_TABLES.every(name => !tables(db).includes(name)) &&
      WORKFORCE_IDENTITY_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0019 rollback leaves the 0018 lease layer intact", WORKFORCE_V1_TABLES.every(name => tables(db).includes(name)));
    for (const statement of workforceV1RollbackStatements()) db.exec(statement);
    check("0018 rollback removes every workforce v1 table and index",
      WORKFORCE_V1_TABLES.every(name => !tables(db).includes(name)) &&
      WORKFORCE_V1_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of approvalNonceRollbackStatements()) db.exec(statement);
    check("0017 rollback removes the approval nonce registry",
      APPROVAL_NONCE_TABLES.every(name => !tables(db).includes(name)) &&
      APPROVAL_NONCE_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of mcpRollbackStatements()) db.exec(statement);
    check("0015 rollback removes every MCP events table and index",
      MCP_TABLES.every(name => !tables(db).includes(name)) &&
      MCP_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of rateLimitRollbackStatements()) db.exec(statement);
    check("0014 rollback removes the shared rate-limit table", RATE_LIMIT_TABLES.every(name => !tables(db).includes(name)));
    for (const statement of heartbeatRollbackStatements()) db.exec(statement);
    check("0013 rollback removes every heartbeat table and index",
      HEARTBEAT_TABLES.every(name => !tables(db).includes(name)) &&
      HEARTBEAT_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of gatewayRollbackStatements()) db.exec(statement);
    check("0012 rollback removes every gateway table and index",
      GATEWAY_TABLES.every(name => !tables(db).includes(name)) &&
      GATEWAY_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of missionTransitionRollbackStatements()) db.exec(statement);
    check("0042/0043/0044 rollback removes the transition ledger, outboxes, approval identities, indexes and triggers",
      MISSION_TRANSITION_TABLES.every(name => !tables(db).includes(name)) &&
      MISSION_OUTBOX_TABLES.every(name => !tables(db).includes(name)) &&
      MISSION_INTEGRITY_TABLES.every(name => !tables(db).includes(name)) &&
      MISSION_TRANSITION_INDEXES.every(name => !objects(db).includes("index:" + name)) &&
      MISSION_OUTBOX_INDEXES.every(name => !objects(db).includes("index:" + name)) &&
      MISSION_INTEGRITY_INDEXES.every(name => !objects(db).includes("index:" + name)) &&
      MISSION_TRANSITION_TRIGGERS.every(name => !objects(db).includes("trigger:" + name)) &&
      MISSION_INTEGRITY_TRIGGERS.every(name => !objects(db).includes("trigger:" + name)));
    db.prepare("UPDATE habitat_ax_missions SET status = 'completed', version = 2, record_json = json_set(record_json, '$.status', 'completed', '$.version', 2) WHERE id = 'mig0042_probe'").run();
    check("0042 rollback preserves mission data and removes database transition enforcement",
      db.prepare("SELECT status FROM habitat_ax_missions WHERE id = 'mig0042_probe'").get()?.status === "completed" &&
      MISSION_TABLES.every(name => tables(db).includes(name)));
    for (const statement of missionGraphRollbackStatements()) db.exec(statement);
    check("0030 rollback removes every mission graph table and index",
      MISSION_GRAPH_TABLES.every(name => !tables(db).includes(name)) &&
      MISSION_GRAPH_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0030 rollback leaves the 0011 mission aggregate intact", MISSION_TABLES.every(name => tables(db).includes(name)));
    for (const statement of missionRollbackStatements()) db.exec(statement);
    check("0011 rollback removes every mission table and index",
      MISSION_TABLES.every(name => !tables(db).includes(name)) &&
      MISSION_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of workforceRollbackStatements()) db.exec(statement);
    check("0010 rollback removes every workforce table and index",
      WORKFORCE_TABLES.every(name => !tables(db).includes(name)) &&
      WORKFORCE_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    // 0035 depends on 0028, so its rollback runs first and must leave the run ledger in place.
    for (const statement of capabilityEvidenceRollbackStatements()) db.exec(statement);
    check("0035 rollback removes the capability evidence table and its index",
      CAPABILITY_EVIDENCE_TABLES.every(name => !tables(db).includes(name)) &&
      CAPABILITY_EVIDENCE_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0035 rollback leaves the tick-run ledger intact", TICK_RUN_TABLES.every(name => tables(db).includes(name)));
    for (const statement of tickRunRollbackStatements()) db.exec(statement);
    check("0028 rollback removes the tick-run table and its indexes",
      TICK_RUN_TABLES.every(name => !tables(db).includes(name)) &&
      TICK_RUN_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0028 rollback leaves the wake admissions intact", ADMISSION_TABLES.every(name => tables(db).includes(name)));
    for (const statement of admissionRollbackStatements()) db.exec(statement);
    check("0027 rollback removes every wake admission table and index",
      ADMISSION_TABLES.every(name => !tables(db).includes(name)) &&
      ADMISSION_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0027 rollback leaves the run checkpoints intact", CHECKPOINT_TABLES.every(name => tables(db).includes(name)));
    for (const statement of checkpointRollbackStatements()) db.exec(statement);
    check("0026 rollback removes the run checkpoint table and its index",
      CHECKPOINT_TABLES.every(name => !tables(db).includes(name)) &&
      CHECKPOINT_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0026 rollback leaves the task delivery ledger intact", TASK_DELIVERY_TABLES.every(name => tables(db).includes(name)));
    check("0026 and 0027 are additive: the ChatGPT and work-order tables are untouched",
      CHATGPT_TABLES.every(name => tables(db).includes(name)) && WORK_ORDER_TABLES.every(name => tables(db).includes(name)));
    const triggerSql = (name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name)?.sql || "";
    check("0041 narrows the blocked recovery guard and installs the recovery completion trigger",
      triggerSql(BLOCKED_RECOVERY_GUARD_TRIGGER).includes("habitat_ax_task_recoveries") &&
      triggerSql("habitat_ax_task_bridge_recovery_completed").includes("recovery.applied"));
    for (const statement of taskRecoveryRollbackStatements()) db.exec(statement);
    check("0041 rollback removes the task recovery ledger, index and trigger and restores the 0039 guard",
      TASK_RECOVERY_TABLES.every(name => !tables(db).includes(name)) &&
      TASK_RECOVERY_INDEXES.every(name => !objects(db).includes("index:" + name)) &&
      TASK_RECOVERY_TRIGGERS.every(name => !objects(db).includes("trigger:" + name)) &&
      triggerSql(BLOCKED_RECOVERY_GUARD_TRIGGER).length > 0 &&
      !triggerSql(BLOCKED_RECOVERY_GUARD_TRIGGER).includes("habitat_ax_task_recoveries"));
    check("0041 rollback preserves task delivery, lifecycle, events, escalation and lease tables",
      ["habitat_ax_task_deliveries", "habitat_ax_task_lifecycle", "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations", "habitat_ax_task_leases", "habitat_ax_task_execution_attempts"].every(name => tables(db).includes(name)));
    check("0040 installs recovery-aware escalation triggers",
      BRIDGE_ESCALATION_TRIGGERS.every(name => triggerSql(name).includes("manual_recoveries")));
    for (const statement of bridgeEscalationRollbackStatements()) db.exec(statement);
    check("0040 rollback restores the original 0039 escalation trigger definitions",
      BRIDGE_ESCALATION_TRIGGERS.every(name => triggerSql(name).length > 0 && !triggerSql(name).includes("manual_recoveries")));
    check("0040 rollback preserves the bridge escalation, lifecycle and task tables",
      ["habitat_ax_task_deliveries", "habitat_ax_task_lifecycle", "habitat_ax_task_lifecycle_events", "habitat_ax_task_escalations", "habitat_ax_task_leases", "habitat_ax_task_execution_attempts"].every(name => tables(db).includes(name)));
    for (const statement of bridgeHardeningRollbackStatements()) db.exec(statement);
    check("0039 rollback removes lease fencing, execution attempts and hardening triggers",
      BRIDGE_HARDENING_TABLES.every(name => !tables(db).includes(name)) &&
      BRIDGE_HARDENING_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)) &&
      BRIDGE_HARDENING_TRIGGERS.every(name => objects(db).every(item => item !== "trigger:" + name)));
    for (const statement of bridgeRollbackStatements()) db.exec(statement);
    check("0038 rollback removes the bridge lifecycle, history, escalation objects and triggers",
      BRIDGE_TABLES.every(name => !tables(db).includes(name)) &&
      BRIDGE_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)) &&
      BRIDGE_TRIGGERS.every(name => objects(db).every(item => item !== "trigger:" + name)));
    for (const statement of taskDeliveryRollbackStatements()) db.exec(statement);
    check("0025 rollback removes the task delivery ledger and its indexes",
      TASK_DELIVERY_TABLES.every(name => !tables(db).includes(name)) &&
      TASK_DELIVERY_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0025 rollback leaves the ChatGPT submission table intact", CHATGPT_TABLES.every(name => tables(db).includes(name)));
    for (const statement of chatgptRollbackStatements()) db.exec(statement);
    check("0024 rollback removes every ChatGPT submission table and index",
      CHATGPT_TABLES.every(name => !tables(db).includes(name)) && CHATGPT_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0024 rollback leaves the work-order tables intact", WORK_ORDER_TABLES.every(name => tables(db).includes(name)));
    for (const statement of workOrderRollbackStatements()) db.exec(statement);
    check("0023 rollback removes every work-order table and index",
      WORK_ORDER_TABLES.every(name => !tables(db).includes(name)) &&
      WORK_ORDER_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of opportunityRollbackStatements()) db.exec(statement);
    check("0022 rollback removes every opportunity table and index",
      OPPORTUNITY_TABLES.every(name => !tables(db).includes(name)) &&
      OPPORTUNITY_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0022 rollback leaves the cockpit tables intact", COCKPIT_TABLES.every(name => tables(db).includes(name)));
    for (const statement of cockpitRollbackStatements()) db.exec(statement);
    check("0021 rollback removes every cockpit table and index",
      COCKPIT_TABLES.every(name => !tables(db).includes(name)) &&
      COCKPIT_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0021 rollback leaves the browser tables intact", BROWSER_TABLES.every(name => tables(db).includes(name)));
    for (const statement of browserRollbackStatements()) db.exec(statement);
    check("0020 rollback removes every Ax Browser table and index",
      BROWSER_TABLES.every(name => !tables(db).includes(name)) &&
      BROWSER_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0020 rollback leaves the P1 tables intact", tables(db).includes("habitat_ax_capabilities") && tables(db).includes("habitat_ax_payouts"));
    for (const statement of rollbackStatements()) db.exec(statement);
    // 0029, 0031 and 0032 objects are not part of P1; the pre-0008 comparison must account for them.
    for (const statement of artifactRollbackStatements()) db.exec(statement);
    check("0032 rollback removes the artifact tables and their indexes",
      ARTIFACT_TABLES.every(name => !tables(db).includes(name)) &&
      ARTIFACT_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of providerExecutionRollbackStatements()) db.exec(statement);
    check("0031 rollback removes the provider execution ledger and its indexes",
      PROVIDER_EXECUTION_TABLES.every(name => !tables(db).includes(name)) &&
      PROVIDER_EXECUTION_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of acceptanceClaimRollbackStatements()) db.exec(statement);
    check("0034 rollback removes the acceptance claim table and its index",
      ACCEPTANCE_CLAIM_TABLES.every(name => !tables(db).includes(name)) &&
      ACCEPTANCE_CLAIM_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of schedulerLockRollbackStatements()) db.exec(statement);
    check("0033 rollback removes the scheduler lock table", SCHEDULER_LOCK_TABLES.every(name => !tables(db).includes(name)));
    for (const statement of SUPERVISOR_INDEXES.map(name => "DROP INDEX IF EXISTS " + name)) db.exec(statement);
    for (const statement of SUPERVISOR_TABLES.map(name => "DROP TABLE IF EXISTS " + name)) db.exec(statement);
    for (const statement of ackReconciliationRollbackStatements()) db.exec(statement);
    check("0037 rollback removes the acknowledgement reconciliation table, index and trigger",
      ACK_RECONCILIATION_TABLES.every(name => !tables(db).includes(name)) &&
      ACK_RECONCILIATION_INDEXES.every(name => !objects(db).includes("index:" + name)) &&
      ACK_RECONCILIATION_TRIGGERS.every(name => !objects(db).includes("trigger:" + name)));
    for (const statement of leaseClockRollbackStatements()) db.exec(statement);
    check("0036 rollback removes the lease clock high-water table",
      LEASE_CLOCK_TABLES.every(name => !tables(db).includes(name)));

    check("rollback removes every P1 table", P1_TABLES.every(name => !tables(db).includes(name)));
    const after = objects(db);
    check("rollback restores the exact pre-0008 schema", JSON.stringify(after) === JSON.stringify(baseline), {
      missing: baseline.filter(item => !after.includes(item)),
      extra: after.filter(item => !baseline.includes(item))
    });
    check("rollback preserves the command task row", db.prepare("SELECT record_json FROM habitat_command_tasks WHERE id = 'task_legacy'").get()?.record_json?.includes("survive"));
    check("rollback preserves the cost ledger row", db.prepare("SELECT state_json FROM habitat_ax_cost_ledger WHERE day = '2026-11-23'").get()?.state_json?.includes("spentUsd"));
    check("rollback preserves the objective row", db.prepare("SELECT status FROM habitat_ax_objectives WHERE id = 'obj_legacy'").get()?.status === "executing");

    // Re-applying after a rollback must be clean and must not resurrect old P1 rows.
    await apply(db, p1);
    await apply(db, later);
    check("P1 tables can be recreated after rollback", P1_TABLES.every(name => tables(db).includes(name)));
    check("workforce tables can be recreated after rollback", WORKFORCE_TABLES.every(name => tables(db).includes(name)));
    check("mission tables can be recreated after rollback", MISSION_TABLES.every(name => tables(db).includes(name)));
    check("mission graph tables can be recreated after rollback", MISSION_GRAPH_TABLES.every(name => tables(db).includes(name)) && MISSION_GRAPH_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("gateway tables can be recreated after rollback", GATEWAY_TABLES.every(name => tables(db).includes(name)));
    check("provider execution records can be recreated after rollback",
      PROVIDER_EXECUTION_TABLES.every(name => tables(db).includes(name)) &&
      PROVIDER_EXECUTION_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("scheduler lock table can be recreated after rollback", SCHEDULER_LOCK_TABLES.every(name => tables(db).includes(name)));
    check("artifact tables can be recreated after rollback",
      ARTIFACT_TABLES.every(name => tables(db).includes(name)) &&
      ARTIFACT_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("capability evidence table can be recreated after rollback",
      CAPABILITY_EVIDENCE_TABLES.every(name => tables(db).includes(name)) &&
      CAPABILITY_EVIDENCE_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("lease clock high-water table can be recreated after rollback",
      LEASE_CLOCK_TABLES.every(name => tables(db).includes(name)));
    check("acknowledgement reconciliation table, index and trigger can be recreated after rollback",
      ACK_RECONCILIATION_TABLES.every(name => tables(db).includes(name)) &&
      ACK_RECONCILIATION_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      ACK_RECONCILIATION_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("bridge lifecycle, history, escalation objects and triggers can be recreated after rollback",
      BRIDGE_TABLES.every(name => tables(db).includes(name)) &&
      BRIDGE_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      BRIDGE_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("lease fencing, execution attempts and hardening triggers can be recreated after rollback",
      BRIDGE_HARDENING_TABLES.every(name => tables(db).includes(name)) &&
      BRIDGE_HARDENING_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      BRIDGE_HARDENING_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("0040 recovery-aware escalation triggers can be recreated after rollback",
      BRIDGE_ESCALATION_TRIGGERS.every(name => triggerSql(name).includes("manual_recoveries")));
    check("0041 task recovery ledger, completion trigger and narrowed guard can be recreated after rollback",
      TASK_RECOVERY_TABLES.every(name => tables(db).includes(name)) &&
      TASK_RECOVERY_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      TASK_RECOVERY_TRIGGERS.every(name => objects(db).includes("trigger:" + name)) &&
      triggerSql(BLOCKED_RECOVERY_GUARD_TRIGGER).includes("habitat_ax_task_recoveries"));
    check("0042/0043/0044 mission transition ledger, outboxes, approval identities, indexes and guards can be recreated after rollback",
      MISSION_TRANSITION_TABLES.every(name => tables(db).includes(name)) &&
      MISSION_OUTBOX_TABLES.every(name => tables(db).includes(name)) &&
      MISSION_INTEGRITY_TABLES.every(name => tables(db).includes(name)) &&
      MISSION_TRANSITION_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      MISSION_OUTBOX_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      MISSION_INTEGRITY_INDEXES.every(name => objects(db).includes("index:" + name)) &&
      MISSION_TRANSITION_TRIGGERS.every(name => objects(db).includes("trigger:" + name)) &&
      MISSION_INTEGRITY_TRIGGERS.every(name => objects(db).includes("trigger:" + name)));
    check("heartbeat tables can be recreated after rollback", HEARTBEAT_TABLES.every(name => tables(db).includes(name)));
    check("rate-limit table can be recreated after rollback", RATE_LIMIT_TABLES.every(name => tables(db).includes(name)));
    check("MCP events tables can be recreated after rollback", MCP_TABLES.every(name => tables(db).includes(name)));
    check("Ax Browser tables can be recreated after rollback", BROWSER_TABLES.every(name => tables(db).includes(name)));
    check("cockpit tables can be recreated after rollback", COCKPIT_TABLES.every(name => tables(db).includes(name)));
    check("work-order tables can be recreated after rollback", WORK_ORDER_TABLES.every(name => tables(db).includes(name)));
    check("ChatGPT submission tables can be recreated after rollback", CHATGPT_TABLES.every(name => tables(db).includes(name)) && CHATGPT_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("recreated P1 tables start empty", db.prepare("SELECT COUNT(*) AS n FROM habitat_ax_access_requests").get().n === 0);
    check("re-apply still preserves legacy rows", db.prepare("SELECT status FROM habitat_ax_objectives WHERE id = 'obj_legacy'").get()?.status === "executing");
  } finally {
    db.close();
  }

  report.summary = {
    checks: report.checks.length,
    passed: report.checks.filter(item => item.ok).length,
    failed: report.checks.filter(item => !item.ok).length,
    droppedTables: P1_TABLES.length,
    droppedWorkforceTables: WORKFORCE_TABLES.length,
    droppedMissionTables: MISSION_TABLES.length,
    droppedMissionTransitionTables: MISSION_TRANSITION_TABLES.length,
    droppedMissionIntegrityTables: MISSION_INTEGRITY_TABLES.length,
    droppedMissionGraphTables: MISSION_GRAPH_TABLES.length,
    droppedGatewayTables: GATEWAY_TABLES.length,
    droppedHeartbeatTables: HEARTBEAT_TABLES.length,
    droppedRateLimitTables: RATE_LIMIT_TABLES.length,
    droppedMcpTables: MCP_TABLES.length,
    dataLoss: "P1 rows are discarded by rollback; export them first. 0044 approval recovery tables (habitat_ax_mission_approval_ids and habitat_ax_mission_intake_outbox) are also dropped by 0044 rollback; export them first with scripts/mission-198-d1-assurance.mjs. Pre-0008 tables and rows and 0011/0017/0042/0043 mission, event, nonce, transition and legacy outbox rows are not touched.",
    environment: "node:sqlite in-memory (D1-compatible SQL only; not D1 itself)"
  };
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runRollbackChecks();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
