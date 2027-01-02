/**
 * Central migration and schema expectation contract.
 *
 * Mission 043 repair: every verification harness (migration check, rollback check,
 * staging migration runner, D1 staging verification, staging read-only audit) reads its
 * table and index expectations from this module. A test parses every migrations/*.sql file and
 * proves this contract matches the SQL exactly, so a harness cannot silently drift.
 */

export const MIGRATION_OBJECTS = Object.freeze({
  "0001_habitat_tasks.sql": Object.freeze({ tables: Object.freeze(["habitat_tasks"]), indexes: Object.freeze(["habitat_tasks_status_updated_at"]) }),
  "0002_habitat_command_tasks.sql": Object.freeze({ tables: Object.freeze(["habitat_command_tasks"]), indexes: Object.freeze(["habitat_command_tasks_status_updated_at"]) }),
  "0003_ax_memory_notifications.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_memory","habitat_ax_memory_revisions","habitat_ax_notifications"]), indexes: Object.freeze(["habitat_ax_memory_project_key","habitat_ax_notifications_dedupe"]) }),
  "0004_ax_objectives_incidents.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_objectives","habitat_ax_incidents"]), indexes: Object.freeze(["habitat_ax_objectives_updated_at","habitat_ax_objectives_status","habitat_ax_incidents_fingerprint","habitat_ax_incidents_created_at"]) }),
  "0005_ax_security_scheduler.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_security_events","habitat_ax_scheduler"]), indexes: Object.freeze(["habitat_ax_security_events_seq","habitat_ax_security_events_created_at","habitat_ax_security_events_category"]) }),
  "0006_ax_nexus_messages.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_messages"]), indexes: Object.freeze(["habitat_ax_messages_correlation","habitat_ax_messages_status_updated","habitat_ax_messages_origin_created"]) }),
  "0007_ax_cost_ledger.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_cost_ledger"]), indexes: Object.freeze(["habitat_ax_cost_ledger_updated_at"]) }),
  "0008_ax_capability_registry.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_capabilities","habitat_ax_access_requests"]), indexes: Object.freeze(["habitat_ax_capabilities_kind","habitat_ax_capabilities_state","habitat_ax_access_requests_status","habitat_ax_access_requests_kind","habitat_ax_access_requests_fingerprint"]) }),
  "0009_ax_fulfillment_treasury.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_suppliers","habitat_ax_supplier_offers","habitat_ax_channel_rules","habitat_ax_revenue_events","habitat_ax_payouts","habitat_ax_treasury_accounts"]), indexes: Object.freeze(["habitat_ax_suppliers_layer","habitat_ax_suppliers_order_model","habitat_ax_supplier_offers_supplier","habitat_ax_channel_rules_channel","habitat_ax_revenue_events_state","habitat_ax_revenue_events_currency","habitat_ax_payouts_state","habitat_ax_treasury_accounts_kind"]) }),
  "0010_ax_workforce.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_worker_adapters","habitat_ax_workers","habitat_ax_worker_assignments","habitat_ax_worker_results","habitat_ax_worker_audit"]), indexes: Object.freeze(["habitat_ax_workers_specialty","habitat_ax_worker_assignments_active_task","habitat_ax_worker_assignments_agent","habitat_ax_worker_results_task","habitat_ax_worker_audit_action"]) }),
  "0011_ax_missions.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_missions","habitat_ax_mission_events"]), indexes: Object.freeze(["habitat_ax_missions_status","habitat_ax_mission_events_mission"]) }),
  "0012_ax_gateway.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_gateway_clients","habitat_ax_gateway_nonces","habitat_ax_gateway_audit"]), indexes: Object.freeze(["habitat_ax_gateway_clients_token"]) }),
  "0013_ax_heartbeat.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_heartbeat_state","habitat_ax_heartbeat_events","habitat_ax_heartbeat_deliveries"]), indexes: Object.freeze(["habitat_ax_heartbeat_events_dedupe","habitat_ax_heartbeat_events_pending"]) }),
  "0014_ax_gateway_rate_limits.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_gateway_rate_limits"]), indexes: Object.freeze([]) }),
  "0015_ax_mcp_events.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_mcp_subscriptions","habitat_ax_mcp_verifications","habitat_ax_mcp_events","habitat_ax_mcp_deliveries"]), indexes: Object.freeze(["habitat_ax_mcp_subscriptions_identity","habitat_ax_mcp_events_event_id","habitat_ax_mcp_events_name_seq","habitat_ax_mcp_deliveries_identity","habitat_ax_mcp_deliveries_due"]) }),
  "0016_ax_mcp_delivery_leases.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_mcp_delivery_leases"]), indexes: Object.freeze(["habitat_ax_mcp_delivery_leases_expiry"]) }),
  "0017_ax_approval_nonces.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_approval_nonces"]), indexes: Object.freeze(["habitat_ax_approval_nonces_mission","habitat_ax_approval_nonces_approval","habitat_ax_approval_nonces_expiry"]) }),
  "0018_ax_workforce_v1.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_workforce_workers","habitat_ax_workforce_leases","habitat_ax_workforce_executions","habitat_ax_workforce_recovery"]), indexes: Object.freeze(["habitat_ax_workforce_workers_state","habitat_ax_workforce_leases_active_task","habitat_ax_workforce_leases_worker","habitat_ax_workforce_leases_expiry","habitat_ax_workforce_leases_mission","habitat_ax_workforce_executions_task","habitat_ax_workforce_executions_state","habitat_ax_workforce_recovery_mission","habitat_ax_workforce_recovery_kind"]) }),
  "0019_ax_workforce_identity.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_workforce_credentials","habitat_ax_workforce_auth_nonces","habitat_ax_workforce_operations","habitat_ax_workforce_reassignments"]), indexes: Object.freeze(["habitat_ax_workforce_credentials_worker","habitat_ax_workforce_credentials_expiry","habitat_ax_workforce_auth_nonces_expiry","habitat_ax_workforce_operations_state","habitat_ax_workforce_operations_reference","habitat_ax_workforce_reassignments_mission"]) }),
  "0020_ax_browser.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_browser_sessions","habitat_ax_browser_actions","habitat_ax_browser_captures"]), indexes: Object.freeze(["habitat_ax_browser_sessions_client","habitat_ax_browser_sessions_state","habitat_ax_browser_actions_session","habitat_ax_browser_actions_decision","habitat_ax_browser_captures_session"]) }),
  "0021_ax_cockpit.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_consults","habitat_ax_work_sessions","habitat_ax_session_checkpoints","habitat_ax_session_decisions","habitat_ax_session_facts","habitat_ax_supervisor_incidents","habitat_ax_control_flags"]), indexes: Object.freeze(["habitat_ax_consults_client","habitat_ax_consults_status","habitat_ax_session_checkpoints_session","habitat_ax_session_decisions_session","habitat_ax_session_facts_session","habitat_ax_supervisor_incidents_status","habitat_ax_supervisor_incidents_severity"]) }),
  "0022_ax_opportunities.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_opportunities","habitat_ax_opportunity_events"]), indexes: Object.freeze(["habitat_ax_opportunities_status","habitat_ax_opportunities_kind","habitat_ax_opportunity_events_opportunity"]) }),
  "0023_ax_work_orders.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_work_orders","habitat_ax_work_order_events"]), indexes: Object.freeze(["habitat_ax_work_orders_status","habitat_ax_work_orders_worker","habitat_ax_work_order_events_order"]) }),
  "0024_chatgpt_submissions.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_chatgpt_submissions"]), indexes: Object.freeze(["habitat_ax_chatgpt_submissions_mission"]) }),
  "0025_ax_task_deliveries.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_task_deliveries"]), indexes: Object.freeze(["habitat_ax_task_deliveries_due","habitat_ax_task_deliveries_mission"]) }),
  "0026_ax_run_checkpoints.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_run_checkpoints"]), indexes: Object.freeze(["habitat_ax_run_checkpoints_thread"]) }),
  "0027_ax_wake_admissions.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_wake_admissions"]), indexes: Object.freeze(["habitat_ax_wake_admissions_agent","habitat_ax_wake_admissions_task","habitat_ax_wake_admissions_one_claim"]) }),
  "0028_ax_tick_runs.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_tick_runs"]), indexes: Object.freeze(["habitat_ax_tick_runs_lane_started","habitat_ax_tick_runs_lane_outcome_started"]) }),
  "0029_ax_supervisor.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_supervisor_state","habitat_ax_supervisor_cycles","habitat_ax_operational_events","habitat_ax_recovery_decisions"]), indexes: Object.freeze(["habitat_ax_supervisor_cycles_started","habitat_ax_operational_events_at","habitat_ax_operational_events_task","habitat_ax_operational_events_kind","habitat_ax_recovery_decisions_task"]) }),
  "0030_ax_mission_graph.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_mission_graphs","habitat_ax_mission_graph_tasks"]), indexes: Object.freeze(["habitat_ax_mission_graph_tasks_state"]) }),
  "0031_ax_provider_executions.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_provider_executions"]), indexes: Object.freeze(["habitat_ax_provider_executions_provider_state","habitat_ax_provider_executions_task"]) }),
  "0032_ax_artifacts.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_artifact_objects","habitat_ax_artifact_manifests","habitat_ax_artifact_chunks","habitat_ax_artifact_verifications"]), indexes: Object.freeze(["habitat_ax_artifact_objects_created","habitat_ax_artifact_manifests_created","habitat_ax_artifact_verifications_state"]) }),
  "0033_ax_scheduler_fencing.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_scheduler_locks"]), indexes: Object.freeze([]) }),
  "0034_ax_acceptance_claims.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_acceptance_claims"]), indexes: Object.freeze(["habitat_ax_acceptance_claims_mission"]) }),
  "0035_ax_tick_run_capabilities.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_tick_run_capabilities"]), indexes: Object.freeze(["habitat_ax_tick_run_capabilities_updated"]) }),
  "0036_ax_scheduler_overrun_ack_nonces.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_scheduler_overrun_ack_nonces"]), indexes: Object.freeze(["habitat_ax_scheduler_overrun_ack_ack_key","habitat_ax_scheduler_overrun_ack_previous_run","habitat_ax_scheduler_overrun_ack_expires"]) }),
  "0037_ax_scheduler_overrun_ack_claims.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_scheduler_overrun_ack_claims"]), indexes: Object.freeze(["habitat_ax_scheduler_overrun_ack_claims_token","habitat_ax_scheduler_overrun_ack_claims_previous_run","habitat_ax_scheduler_overrun_ack_claims_claimed_at"]) }),
  "0038_ax_scheduler_overrun_ack_confirmations.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_scheduler_overrun_ack_confirmations"]), indexes: Object.freeze(["habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"]) }),
  "0039_ax_scheduler_findings.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_scheduler_findings","habitat_ax_scheduler_evidence_status"]), indexes: Object.freeze(["habitat_ax_scheduler_findings_recorded"]) }),
  "0040_ax_owner_device_rotation.sql": Object.freeze({ tables: Object.freeze(["habitat_ax_owner_device_rotation_nonces"]), indexes: Object.freeze(["habitat_ax_owner_device_rotation_device"]) }),
});

export const ALL_MIGRATION_TABLES = Object.freeze([...new Set(Object.values(MIGRATION_OBJECTS).flatMap(item => item.tables))].sort());
export const ALL_MIGRATION_INDEXES = Object.freeze([...new Set(Object.values(MIGRATION_OBJECTS).flatMap(item => item.indexes))].sort());

export function migrationObjectsFor(file) {
  return MIGRATION_OBJECTS[file] || null;
}

// Rollback groups (reverse creation order). Shared by the rollback harness and tests.
export const ACCEPTANCE_CLAIM_INDEXES = Object.freeze(["habitat_ax_acceptance_claims_mission"]);
export const ACCEPTANCE_CLAIM_TABLES = Object.freeze(["habitat_ax_acceptance_claims"]);
export const ADMISSION_INDEXES = Object.freeze(["habitat_ax_wake_admissions_agent","habitat_ax_wake_admissions_task","habitat_ax_wake_admissions_one_claim"]);
export const ADMISSION_TABLES = Object.freeze(["habitat_ax_wake_admissions"]);
export const APPROVAL_NONCE_INDEXES = Object.freeze(["habitat_ax_approval_nonces_mission","habitat_ax_approval_nonces_approval","habitat_ax_approval_nonces_expiry"]);
export const APPROVAL_NONCE_TABLES = Object.freeze(["habitat_ax_approval_nonces"]);
export const ARTIFACT_INDEXES = Object.freeze(["habitat_ax_artifact_objects_created","habitat_ax_artifact_manifests_created","habitat_ax_artifact_verifications_state"]);
export const ARTIFACT_TABLES = Object.freeze(["habitat_ax_artifact_objects","habitat_ax_artifact_chunks","habitat_ax_artifact_manifests","habitat_ax_artifact_verifications"]);
export const BROWSER_INDEXES = Object.freeze(["habitat_ax_browser_captures_session","habitat_ax_browser_actions_decision","habitat_ax_browser_actions_session","habitat_ax_browser_sessions_state","habitat_ax_browser_sessions_client"]);
export const BROWSER_TABLES = Object.freeze(["habitat_ax_browser_captures","habitat_ax_browser_actions","habitat_ax_browser_sessions"]);
export const CAPABILITY_EVIDENCE_INDEXES = Object.freeze(["habitat_ax_tick_run_capabilities_updated"]);
export const CAPABILITY_EVIDENCE_TABLES = Object.freeze(["habitat_ax_tick_run_capabilities"]);
export const CHATGPT_INDEXES = Object.freeze(["habitat_ax_chatgpt_submissions_mission"]);
export const CHATGPT_TABLES = Object.freeze(["habitat_ax_chatgpt_submissions"]);
export const CHECKPOINT_INDEXES = Object.freeze(["habitat_ax_run_checkpoints_thread"]);
export const CHECKPOINT_TABLES = Object.freeze(["habitat_ax_run_checkpoints"]);
export const COCKPIT_INDEXES = Object.freeze(["habitat_ax_consults_client","habitat_ax_consults_status","habitat_ax_session_checkpoints_session","habitat_ax_session_decisions_session","habitat_ax_session_facts_session","habitat_ax_supervisor_incidents_status","habitat_ax_supervisor_incidents_severity"]);
export const COCKPIT_TABLES = Object.freeze(["habitat_ax_session_facts","habitat_ax_session_decisions","habitat_ax_session_checkpoints","habitat_ax_work_sessions","habitat_ax_supervisor_incidents","habitat_ax_control_flags","habitat_ax_consults"]);
export const GATEWAY_INDEXES = Object.freeze(["habitat_ax_gateway_clients_token"]);
export const GATEWAY_TABLES = Object.freeze(["habitat_ax_gateway_audit","habitat_ax_gateway_nonces","habitat_ax_gateway_clients"]);
export const HEARTBEAT_INDEXES = Object.freeze(["habitat_ax_heartbeat_events_pending","habitat_ax_heartbeat_events_dedupe"]);
export const HEARTBEAT_TABLES = Object.freeze(["habitat_ax_heartbeat_deliveries","habitat_ax_heartbeat_events","habitat_ax_heartbeat_state"]);
export const MCP_INDEXES = Object.freeze(["habitat_ax_mcp_delivery_leases_expiry","habitat_ax_mcp_deliveries_due","habitat_ax_mcp_deliveries_identity","habitat_ax_mcp_events_name_seq","habitat_ax_mcp_events_event_id","habitat_ax_mcp_subscriptions_identity"]);
export const MCP_TABLES = Object.freeze(["habitat_ax_mcp_delivery_leases","habitat_ax_mcp_deliveries","habitat_ax_mcp_events","habitat_ax_mcp_verifications","habitat_ax_mcp_subscriptions"]);
export const MISSION_GRAPH_INDEXES = Object.freeze(["habitat_ax_mission_graph_tasks_state"]);
export const MISSION_GRAPH_TABLES = Object.freeze(["habitat_ax_mission_graph_tasks","habitat_ax_mission_graphs"]);
export const MISSION_INDEXES = Object.freeze(["habitat_ax_mission_events_mission","habitat_ax_missions_status"]);
export const MISSION_TABLES = Object.freeze(["habitat_ax_mission_events","habitat_ax_missions"]);
export const OPPORTUNITY_INDEXES = Object.freeze(["habitat_ax_opportunities_status","habitat_ax_opportunities_kind","habitat_ax_opportunity_events_opportunity"]);
export const OPPORTUNITY_TABLES = Object.freeze(["habitat_ax_opportunity_events","habitat_ax_opportunities"]);
export const P1_TABLES = Object.freeze(["habitat_ax_treasury_accounts","habitat_ax_payouts","habitat_ax_revenue_events","habitat_ax_channel_rules","habitat_ax_supplier_offers","habitat_ax_suppliers","habitat_ax_access_requests","habitat_ax_capabilities"]);
export const PROVIDER_EXECUTION_INDEXES = Object.freeze(["habitat_ax_provider_executions_provider_state","habitat_ax_provider_executions_task"]);
export const PROVIDER_EXECUTION_TABLES = Object.freeze(["habitat_ax_provider_executions"]);
export const RATE_LIMIT_TABLES = Object.freeze(["habitat_ax_gateway_rate_limits"]);
export const SCHEDULER_ACK_CLAIM_INDEXES = Object.freeze(["habitat_ax_scheduler_overrun_ack_claims_token","habitat_ax_scheduler_overrun_ack_claims_previous_run","habitat_ax_scheduler_overrun_ack_claims_claimed_at"]);
export const SCHEDULER_ACK_CLAIM_TABLES = Object.freeze(["habitat_ax_scheduler_overrun_ack_claims"]);
export const SCHEDULER_ACK_CONFIRMATION_INDEXES = Object.freeze(["habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"]);
export const SCHEDULER_ACK_CONFIRMATION_TABLES = Object.freeze(["habitat_ax_scheduler_overrun_ack_confirmations"]);
export const SCHEDULER_ACK_INDEXES = Object.freeze(["habitat_ax_scheduler_overrun_ack_ack_key","habitat_ax_scheduler_overrun_ack_previous_run","habitat_ax_scheduler_overrun_ack_expires"]);
export const SCHEDULER_ACK_TABLES = Object.freeze(["habitat_ax_scheduler_overrun_ack_nonces"]);
export const SCHEDULER_FINDING_INDEXES = Object.freeze(["habitat_ax_scheduler_findings_recorded"]);
export const SCHEDULER_FINDING_TABLES = Object.freeze(["habitat_ax_scheduler_evidence_status","habitat_ax_scheduler_findings"]);
export const OWNER_DEVICE_ROTATION_INDEXES = Object.freeze(["habitat_ax_owner_device_rotation_device"]);
export const OWNER_DEVICE_ROTATION_TABLES = Object.freeze(["habitat_ax_owner_device_rotation_nonces"]);
export const SCHEDULER_LOCK_TABLES = Object.freeze(["habitat_ax_scheduler_locks"]);
export const SUPERVISOR_INDEXES = Object.freeze(["habitat_ax_recovery_decisions_task","habitat_ax_operational_events_kind","habitat_ax_operational_events_task","habitat_ax_operational_events_at","habitat_ax_supervisor_cycles_started"]);
export const SUPERVISOR_TABLES = Object.freeze(["habitat_ax_recovery_decisions","habitat_ax_operational_events","habitat_ax_supervisor_cycles","habitat_ax_supervisor_state"]);
export const TASK_DELIVERY_INDEXES = Object.freeze(["habitat_ax_task_deliveries_due","habitat_ax_task_deliveries_mission"]);
export const TASK_DELIVERY_TABLES = Object.freeze(["habitat_ax_task_deliveries"]);
export const TICK_RUN_INDEXES = Object.freeze(["habitat_ax_tick_runs_lane_started","habitat_ax_tick_runs_lane_outcome_started"]);
export const TICK_RUN_TABLES = Object.freeze(["habitat_ax_tick_runs"]);
export const WORKFORCE_IDENTITY_INDEXES = Object.freeze(["habitat_ax_workforce_reassignments_mission","habitat_ax_workforce_operations_reference","habitat_ax_workforce_operations_state","habitat_ax_workforce_auth_nonces_expiry","habitat_ax_workforce_credentials_expiry","habitat_ax_workforce_credentials_worker"]);
export const WORKFORCE_IDENTITY_TABLES = Object.freeze(["habitat_ax_workforce_reassignments","habitat_ax_workforce_operations","habitat_ax_workforce_auth_nonces","habitat_ax_workforce_credentials"]);
export const WORKFORCE_INDEXES = Object.freeze(["habitat_ax_worker_audit_action","habitat_ax_worker_results_task","habitat_ax_worker_assignments_agent","habitat_ax_worker_assignments_active_task","habitat_ax_workers_specialty"]);
export const WORKFORCE_TABLES = Object.freeze(["habitat_ax_worker_audit","habitat_ax_worker_results","habitat_ax_worker_assignments","habitat_ax_workers","habitat_ax_worker_adapters"]);
export const WORKFORCE_V1_INDEXES = Object.freeze(["habitat_ax_workforce_recovery_kind","habitat_ax_workforce_recovery_mission","habitat_ax_workforce_executions_state","habitat_ax_workforce_executions_task","habitat_ax_workforce_leases_mission","habitat_ax_workforce_leases_expiry","habitat_ax_workforce_leases_worker","habitat_ax_workforce_leases_active_task","habitat_ax_workforce_workers_state"]);
export const WORKFORCE_V1_TABLES = Object.freeze(["habitat_ax_workforce_recovery","habitat_ax_workforce_executions","habitat_ax_workforce_leases","habitat_ax_workforce_workers"]);
export const WORK_ORDER_INDEXES = Object.freeze(["habitat_ax_work_order_events_order","habitat_ax_work_orders_status","habitat_ax_work_orders_worker"]);
export const WORK_ORDER_TABLES = Object.freeze(["habitat_ax_work_order_events","habitat_ax_work_orders"]);

// Staging migration runner expectations.
export const STAGING_EXPECTED_TABLES = Object.freeze(["habitat_ax_worker_adapters","habitat_ax_workers","habitat_ax_worker_assignments","habitat_ax_worker_results","habitat_ax_worker_audit","habitat_ax_missions","habitat_ax_mission_events","habitat_ax_gateway_clients","habitat_ax_gateway_nonces","habitat_ax_gateway_audit","habitat_ax_heartbeat_state","habitat_ax_heartbeat_events","habitat_ax_heartbeat_deliveries","habitat_ax_gateway_rate_limits","habitat_ax_mcp_subscriptions","habitat_ax_mcp_verifications","habitat_ax_mcp_events","habitat_ax_mcp_deliveries","habitat_ax_mcp_delivery_leases","habitat_ax_browser_sessions","habitat_ax_browser_actions","habitat_ax_browser_captures","habitat_ax_consults","habitat_ax_work_sessions","habitat_ax_session_checkpoints","habitat_ax_session_decisions","habitat_ax_session_facts","habitat_ax_supervisor_incidents","habitat_ax_control_flags","habitat_ax_chatgpt_submissions","habitat_ax_acceptance_claims","habitat_ax_tick_run_capabilities","habitat_ax_task_deliveries","habitat_ax_run_checkpoints","habitat_ax_wake_admissions","habitat_ax_tick_runs","habitat_ax_provider_executions","habitat_ax_artifact_objects","habitat_ax_artifact_chunks","habitat_ax_artifact_manifests","habitat_ax_artifact_verifications","habitat_ax_scheduler_overrun_ack_nonces","habitat_ax_scheduler_overrun_ack_claims","habitat_ax_scheduler_overrun_ack_confirmations","habitat_ax_scheduler_findings","habitat_ax_scheduler_evidence_status","habitat_ax_owner_device_rotation_nonces"]);
export const STAGING_EXPECTED_INDEXES = Object.freeze(["habitat_ax_workers_specialty","habitat_ax_worker_assignments_active_task","habitat_ax_worker_assignments_agent","habitat_ax_worker_results_task","habitat_ax_worker_audit_action","habitat_ax_missions_status","habitat_ax_mission_events_mission","habitat_ax_gateway_clients_token","habitat_ax_heartbeat_events_dedupe","habitat_ax_heartbeat_events_pending","habitat_ax_mcp_subscriptions_identity","habitat_ax_mcp_events_event_id","habitat_ax_mcp_events_name_seq","habitat_ax_mcp_deliveries_identity","habitat_ax_mcp_deliveries_due","habitat_ax_mcp_delivery_leases_expiry","habitat_ax_browser_sessions_client","habitat_ax_browser_sessions_state","habitat_ax_browser_actions_session","habitat_ax_browser_actions_decision","habitat_ax_browser_captures_session","habitat_ax_consults_client","habitat_ax_consults_status","habitat_ax_session_checkpoints_session","habitat_ax_session_decisions_session","habitat_ax_session_facts_session","habitat_ax_supervisor_incidents_status","habitat_ax_supervisor_incidents_severity","habitat_ax_chatgpt_submissions_mission","habitat_ax_acceptance_claims_mission","habitat_ax_tick_run_capabilities_updated","habitat_ax_task_deliveries_due","habitat_ax_task_deliveries_mission","habitat_ax_run_checkpoints_thread","habitat_ax_wake_admissions_agent","habitat_ax_wake_admissions_task","habitat_ax_wake_admissions_one_claim","habitat_ax_tick_runs_lane_started","habitat_ax_tick_runs_lane_outcome_started","habitat_ax_provider_executions_provider_state","habitat_ax_provider_executions_task","habitat_ax_artifact_objects_created","habitat_ax_artifact_manifests_created","habitat_ax_artifact_verifications_state","habitat_ax_scheduler_overrun_ack_ack_key","habitat_ax_scheduler_overrun_ack_previous_run","habitat_ax_scheduler_overrun_ack_expires","habitat_ax_scheduler_overrun_ack_claims_token","habitat_ax_scheduler_overrun_ack_claims_previous_run","habitat_ax_scheduler_overrun_ack_claims_claimed_at","habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at","habitat_ax_scheduler_findings_recorded","habitat_ax_owner_device_rotation_device"]);
export const STAGING_PREMIGRATION_EXCLUDED_TABLES = Object.freeze(["habitat_ax_chatgpt_submissions","habitat_ax_acceptance_claims","habitat_ax_tick_run_capabilities","habitat_ax_task_deliveries","habitat_ax_tick_runs","habitat_ax_scheduler_overrun_ack_nonces","habitat_ax_scheduler_overrun_ack_claims","habitat_ax_scheduler_overrun_ack_confirmations","habitat_ax_scheduler_findings","habitat_ax_scheduler_evidence_status","habitat_ax_owner_device_rotation_nonces"]);
export const STAGING_PREMIGRATION_EXCLUDED_INDEXES = Object.freeze(["habitat_ax_chatgpt_submissions_mission","habitat_ax_acceptance_claims_mission","habitat_ax_tick_run_capabilities_updated","habitat_ax_task_deliveries_due","habitat_ax_task_deliveries_mission","habitat_ax_tick_runs_lane_started","habitat_ax_tick_runs_lane_outcome_started","habitat_ax_scheduler_overrun_ack_ack_key","habitat_ax_scheduler_overrun_ack_previous_run","habitat_ax_scheduler_overrun_ack_expires","habitat_ax_scheduler_overrun_ack_claims_token","habitat_ax_scheduler_overrun_ack_claims_previous_run","habitat_ax_scheduler_overrun_ack_claims_claimed_at","habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at","habitat_ax_scheduler_findings_recorded","habitat_ax_owner_device_rotation_device"]);
export const STAGING_REQUIRED_PREMIGRATION_TABLES = Object.freeze(STAGING_EXPECTED_TABLES.filter(name => !STAGING_PREMIGRATION_EXCLUDED_TABLES.includes(name)));
export const STAGING_REQUIRED_PREMIGRATION_INDEXES = Object.freeze(STAGING_EXPECTED_INDEXES.filter(name => !STAGING_PREMIGRATION_EXCLUDED_INDEXES.includes(name)));
export const STAGING_MIGRATION_CREATES = Object.freeze({
  "0022_ax_opportunities.sql": {
    "tables": [
      "habitat_ax_opportunities",
      "habitat_ax_opportunity_events"
    ],
    "indexes": [
      "habitat_ax_opportunities_status",
      "habitat_ax_opportunities_kind",
      "habitat_ax_opportunity_events_opportunity"
    ]
  },
  "0023_ax_work_orders.sql": {
    "tables": [
      "habitat_ax_work_orders",
      "habitat_ax_work_order_events"
    ],
    "indexes": [
      "habitat_ax_work_orders_status",
      "habitat_ax_work_orders_worker",
      "habitat_ax_work_order_events_order"
    ]
  },
  "0024_chatgpt_submissions.sql": {
    "tables": [
      "habitat_ax_chatgpt_submissions"
    ],
    "indexes": [
      "habitat_ax_chatgpt_submissions_mission"
    ]
  },
  "0034_ax_acceptance_claims.sql": {
    "tables": [
      "habitat_ax_acceptance_claims"
    ],
    "indexes": [
      "habitat_ax_acceptance_claims_mission"
    ]
  },
  "0035_ax_tick_run_capabilities.sql": {
    "tables": [
      "habitat_ax_tick_run_capabilities"
    ],
    "indexes": [
      "habitat_ax_tick_run_capabilities_updated"
    ]
  },
  "0025_ax_task_deliveries.sql": {
    "tables": [
      "habitat_ax_task_deliveries"
    ],
    "indexes": [
      "habitat_ax_task_deliveries_due",
      "habitat_ax_task_deliveries_mission"
    ]
  },
  "0026_ax_run_checkpoints.sql": {
    "tables": [
      "habitat_ax_run_checkpoints"
    ],
    "indexes": [
      "habitat_ax_run_checkpoints_thread"
    ]
  },
  "0027_ax_wake_admissions.sql": {
    "tables": [
      "habitat_ax_wake_admissions"
    ],
    "indexes": [
      "habitat_ax_wake_admissions_agent",
      "habitat_ax_wake_admissions_task",
      "habitat_ax_wake_admissions_one_claim"
    ]
  },
  "0028_ax_tick_runs.sql": {
    "tables": [
      "habitat_ax_tick_runs"
    ],
    "indexes": [
      "habitat_ax_tick_runs_lane_started",
      "habitat_ax_tick_runs_lane_outcome_started"
    ]
  },
  "0030_ax_mission_graph.sql": {
    "tables": [
      "habitat_ax_mission_graphs",
      "habitat_ax_mission_graph_tasks"
    ],
    "indexes": [
      "habitat_ax_mission_graph_tasks_state"
    ]
  },
  "0031_ax_provider_executions.sql": {
    "tables": [
      "habitat_ax_provider_executions"
    ],
    "indexes": [
      "habitat_ax_provider_executions_provider_state",
      "habitat_ax_provider_executions_task"
    ]
  },
  "0032_ax_artifacts.sql": {
    "tables": [
      "habitat_ax_artifact_objects",
      "habitat_ax_artifact_chunks",
      "habitat_ax_artifact_manifests",
      "habitat_ax_artifact_verifications"
    ],
    "indexes": [
      "habitat_ax_artifact_objects_created",
      "habitat_ax_artifact_manifests_created",
      "habitat_ax_artifact_verifications_state"
    ]
  },
  "0033_ax_scheduler_fencing.sql": {
    "tables": [
      "habitat_ax_scheduler_locks"
    ],
    "indexes": []
  },
  "0036_ax_scheduler_overrun_ack_nonces.sql": {
    "tables": [
      "habitat_ax_scheduler_overrun_ack_nonces"
    ],
    "indexes": [
      "habitat_ax_scheduler_overrun_ack_ack_key",
      "habitat_ax_scheduler_overrun_ack_previous_run",
      "habitat_ax_scheduler_overrun_ack_expires"
    ]
  },
  "0037_ax_scheduler_overrun_ack_claims.sql": {
    "tables": [
      "habitat_ax_scheduler_overrun_ack_claims"
    ],
    "indexes": [
      "habitat_ax_scheduler_overrun_ack_claims_token",
      "habitat_ax_scheduler_overrun_ack_claims_previous_run",
      "habitat_ax_scheduler_overrun_ack_claims_claimed_at"
    ]
  },
  "0038_ax_scheduler_overrun_ack_confirmations.sql": {
    "tables": [
      "habitat_ax_scheduler_overrun_ack_confirmations"
    ],
    "indexes": [
      "habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at"
    ]
  },
  "0039_ax_scheduler_findings.sql": {
    "tables": [
      "habitat_ax_scheduler_findings",
      "habitat_ax_scheduler_evidence_status"
    ],
    "indexes": [
      "habitat_ax_scheduler_findings_recorded"
    ]
  },
  "0040_ax_owner_device_rotation.sql": {
    "tables": [
      "habitat_ax_owner_device_rotation_nonces"
    ],
    "indexes": [
      "habitat_ax_owner_device_rotation_device"
    ]
  }
});
export const STAGING_MIGRATION_REQUIRES = Object.freeze({
  "0035_ax_tick_run_capabilities.sql": {
    "tables": [
      "habitat_ax_tick_runs"
    ],
    "indexes": []
  },
  "0037_ax_scheduler_overrun_ack_claims.sql": {
    "tables": [
      "habitat_ax_scheduler_overrun_ack_nonces"
    ],
    "indexes": []
  },
  "0038_ax_scheduler_overrun_ack_confirmations.sql": {
    "tables": [
      "habitat_ax_scheduler_overrun_ack_nonces",
      "habitat_ax_scheduler_overrun_ack_claims"
    ],
    "indexes": []
  }
});
export const STAGING_EXACT_SCOPES = Object.freeze({
  "0034": [
    "0034_ax_acceptance_claims.sql",
    "0035_ax_tick_run_capabilities.sql",
    "0036_ax_scheduler_overrun_ack_nonces.sql"
  ],
  "0035": [
    "0035_ax_tick_run_capabilities.sql",
    "0036_ax_scheduler_overrun_ack_nonces.sql"
  ],
  "0036": [
    "0036_ax_scheduler_overrun_ack_nonces.sql"
  ],
  "0037": [
    "0037_ax_scheduler_overrun_ack_claims.sql"
  ],
  "0038": [
    "0038_ax_scheduler_overrun_ack_confirmations.sql"
  ],
  "0039": [
    "0039_ax_scheduler_findings.sql"
  ],
  "0040": [
    "0040_ax_owner_device_rotation.sql"
  ]
});

// Read-only staging audit expectations.
export const AUDIT_CRITICAL_TABLES = Object.freeze(["habitat_ax_control_flags","habitat_ax_scheduler","habitat_ax_supervisor_state","habitat_ax_workforce_leases","habitat_ax_workforce_executions","habitat_ax_workforce_workers","habitat_ax_task_deliveries","habitat_ax_missions"]);
export const AUDIT_OPTIONAL_TABLES = Object.freeze(["habitat_ax_tick_runs","habitat_ax_tick_run_authorization","habitat_ax_artifact_objects","habitat_ax_artifact_chunks","habitat_ax_artifact_manifests","habitat_ax_artifact_verifications","habitat_ax_provider_executions","habitat_ax_operational_events","habitat_ax_recovery_decisions","habitat_ax_worker_assignments","habitat_ax_objectives","habitat_ax_scheduler_findings","habitat_ax_scheduler_evidence_status","habitat_ax_owner_device_rotation_nonces"]);

// Audit optional probes that a harness reads only when present; no numbered migration creates
// them yet, so their absence is reported as optional_table_missing and never as a failure.
export const AUDIT_OPTIONAL_PROBE_TABLES = Object.freeze(["habitat_ax_tick_run_authorization"]);

// Local migration check expectations.
export const MIGRATION_CHECK_TABLES = Object.freeze(["habitat_command_tasks","habitat_ax_memory","habitat_ax_notifications","habitat_ax_objectives","habitat_ax_incidents","habitat_ax_security_events","habitat_ax_scheduler","habitat_ax_messages","habitat_ax_cost_ledger","habitat_ax_capabilities","habitat_ax_access_requests","habitat_ax_suppliers","habitat_ax_supplier_offers","habitat_ax_channel_rules","habitat_ax_revenue_events","habitat_ax_payouts","habitat_ax_treasury_accounts","habitat_ax_approval_nonces","habitat_ax_workforce_workers","habitat_ax_workforce_leases","habitat_ax_workforce_executions","habitat_ax_workforce_recovery","habitat_ax_workforce_credentials","habitat_ax_workforce_auth_nonces","habitat_ax_workforce_operations","habitat_ax_workforce_reassignments","habitat_ax_browser_sessions","habitat_ax_browser_actions","habitat_ax_browser_captures","habitat_ax_acceptance_claims","habitat_ax_tick_run_capabilities","habitat_ax_consults","habitat_ax_work_sessions","habitat_ax_session_checkpoints","habitat_ax_session_decisions","habitat_ax_session_facts","habitat_ax_supervisor_incidents","habitat_ax_control_flags","habitat_ax_provider_executions","habitat_ax_artifact_objects","habitat_ax_artifact_chunks","habitat_ax_artifact_manifests","habitat_ax_artifact_verifications","habitat_ax_scheduler_overrun_ack_nonces","habitat_ax_scheduler_overrun_ack_claims","habitat_ax_scheduler_overrun_ack_confirmations","habitat_ax_scheduler_findings","habitat_ax_scheduler_evidence_status","habitat_ax_owner_device_rotation_nonces"]);
export const MIGRATION_CHECK_INDEXES = Object.freeze(["habitat_ax_objectives_status","habitat_ax_incidents_fingerprint","habitat_ax_security_events_seq","habitat_ax_security_events_category","habitat_ax_messages_correlation","habitat_ax_messages_status_updated","habitat_ax_cost_ledger_updated_at","habitat_ax_approval_nonces_mission","habitat_ax_approval_nonces_approval","habitat_ax_approval_nonces_expiry","habitat_ax_workforce_leases_active_task","habitat_ax_workforce_leases_worker","habitat_ax_workforce_leases_expiry","habitat_ax_workforce_leases_mission","habitat_ax_workforce_executions_task","habitat_ax_workforce_executions_state","habitat_ax_workforce_workers_state","habitat_ax_workforce_recovery_mission","habitat_ax_workforce_recovery_kind","habitat_ax_workforce_credentials_worker","habitat_ax_workforce_credentials_expiry","habitat_ax_workforce_auth_nonces_expiry","habitat_ax_workforce_operations_state","habitat_ax_workforce_operations_reference","habitat_ax_workforce_reassignments_mission","habitat_ax_capabilities_kind","habitat_ax_capabilities_state","habitat_ax_access_requests_status","habitat_ax_access_requests_fingerprint","habitat_ax_suppliers_layer","habitat_ax_channel_rules_channel","habitat_ax_revenue_events_state","habitat_ax_payouts_state","habitat_ax_browser_sessions_client","habitat_ax_browser_sessions_state","habitat_ax_browser_actions_session","habitat_ax_browser_actions_decision","habitat_ax_browser_captures_session","habitat_ax_provider_executions_provider_state","habitat_ax_provider_executions_task","habitat_ax_artifact_objects_created","habitat_ax_artifact_manifests_created","habitat_ax_artifact_verifications_state","habitat_ax_tick_run_capabilities_updated","habitat_ax_scheduler_overrun_ack_ack_key","habitat_ax_scheduler_overrun_ack_previous_run","habitat_ax_scheduler_overrun_ack_expires","habitat_ax_scheduler_overrun_ack_claims_token","habitat_ax_scheduler_overrun_ack_claims_previous_run","habitat_ax_scheduler_overrun_ack_claims_claimed_at","habitat_ax_scheduler_overrun_ack_confirmations_confirmed_at","habitat_ax_scheduler_findings_recorded","habitat_ax_owner_device_rotation_device"]);
