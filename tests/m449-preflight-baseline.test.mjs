import test from "node:test";
import assert from "node:assert/strict";
import {
  ACK_COLUMNS,
  ACK_INDEXES,
  ACK_TABLE,
  BASELINE_POST,
  BASELINE_PRE,
  PREFLIGHT_SQL,
  evaluate0036Preflight,
  runStaging0036Preflight
} from "../scripts/staging-preflight-0036.mjs";

const ACCOUNT = "e43f2644d05e76ecbcf537d67480d607";
const STAGING = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
const PRODUCTION = "3a906029-bc64-4e2a-b648-163e34a2d502";
const TOKEN = "m449-fake-d1-token-not-a-credential";

// Observed live staging Habitat objects from the verified M447 read-only preflight.
// Every entry is traced to a migration or runtime declaration in the M449 source trace.
const M449_BASELINE_TABLES = [
  "habitat_ax_acceptance_claims", "habitat_ax_access_requests", "habitat_ax_approval_nonces",
  "habitat_ax_artifact_chunks", "habitat_ax_artifact_manifests", "habitat_ax_artifact_objects",
  "habitat_ax_artifact_verifications", "habitat_ax_browser_actions", "habitat_ax_browser_captures",
  "habitat_ax_browser_sessions", "habitat_ax_capabilities", "habitat_ax_channel_rules",
  "habitat_ax_chatgpt_submissions", "habitat_ax_consults", "habitat_ax_control_events",
  "habitat_ax_control_flags", "habitat_ax_cost_ledger", "habitat_ax_execution_control",
  "habitat_ax_gateway_audit", "habitat_ax_gateway_clients", "habitat_ax_gateway_nonces",
  "habitat_ax_gateway_rate_limits", "habitat_ax_heartbeat_deliveries", "habitat_ax_heartbeat_events",
  "habitat_ax_heartbeat_state", "habitat_ax_incidents", "habitat_ax_mcp_deliveries",
  "habitat_ax_mcp_delivery_leases", "habitat_ax_mcp_events", "habitat_ax_mcp_subscriptions",
  "habitat_ax_mcp_verifications", "habitat_ax_memory", "habitat_ax_memory_revisions",
  "habitat_ax_messages", "habitat_ax_mission_events", "habitat_ax_mission_graph_tasks",
  "habitat_ax_mission_graphs", "habitat_ax_missions", "habitat_ax_notifications",
  "habitat_ax_objectives", "habitat_ax_operational_events", "habitat_ax_opportunities",
  "habitat_ax_opportunity_events", "habitat_ax_payouts", "habitat_ax_provider_executions",
  "habitat_ax_recovery_decisions", "habitat_ax_revenue_events", "habitat_ax_run_checkpoints",
  "habitat_ax_scheduler", "habitat_ax_scheduler_locks", "habitat_ax_scheduler_state",
  "habitat_ax_security_events", "habitat_ax_session_checkpoints", "habitat_ax_session_decisions",
  "habitat_ax_session_facts", "habitat_ax_supervisor_cycles", "habitat_ax_supervisor_incidents",
  "habitat_ax_supervisor_state", "habitat_ax_supplier_offers", "habitat_ax_suppliers",
  "habitat_ax_task_deliveries", "habitat_ax_tick_run_capabilities", "habitat_ax_tick_runs",
  "habitat_ax_treasury_accounts", "habitat_ax_wake_admissions", "habitat_ax_work_order_events",
  "habitat_ax_work_orders", "habitat_ax_work_sessions", "habitat_ax_worker_adapters",
  "habitat_ax_worker_assignments", "habitat_ax_worker_audit", "habitat_ax_worker_results",
  "habitat_ax_workers", "habitat_ax_workforce_auth_nonces", "habitat_ax_workforce_credentials",
  "habitat_ax_workforce_executions", "habitat_ax_workforce_leases", "habitat_ax_workforce_operations",
  "habitat_ax_workforce_reassignments", "habitat_ax_workforce_recovery", "habitat_ax_workforce_workers",
  "habitat_command_tasks", "habitat_content_jobs", "habitat_device_commands",
  "habitat_device_pairings", "habitat_device_screenshots", "habitat_dispatch_leases",
  "habitat_nexus_workers", "habitat_paired_devices", "habitat_secret_vault",
  "habitat_tasks"
];

const M449_BASELINE_INDEXES = [
  "habitat_ax_acceptance_claims_mission", "habitat_ax_access_requests_fingerprint", "habitat_ax_access_requests_kind",
  "habitat_ax_access_requests_status", "habitat_ax_approval_nonces_approval", "habitat_ax_approval_nonces_expiry",
  "habitat_ax_approval_nonces_mission", "habitat_ax_artifact_manifests_created", "habitat_ax_artifact_objects_created",
  "habitat_ax_artifact_verifications_state", "habitat_ax_browser_actions_decision", "habitat_ax_browser_actions_session",
  "habitat_ax_browser_captures_session", "habitat_ax_browser_sessions_client", "habitat_ax_browser_sessions_state",
  "habitat_ax_capabilities_kind", "habitat_ax_capabilities_state", "habitat_ax_channel_rules_channel",
  "habitat_ax_chatgpt_submissions_mission", "habitat_ax_consults_client", "habitat_ax_consults_status",
  "habitat_ax_control_events_created", "habitat_ax_cost_ledger_updated_at", "habitat_ax_gateway_clients_token",
  "habitat_ax_heartbeat_events_dedupe", "habitat_ax_heartbeat_events_pending", "habitat_ax_incidents_created_at",
  "habitat_ax_incidents_fingerprint", "habitat_ax_mcp_deliveries_due", "habitat_ax_mcp_deliveries_identity",
  "habitat_ax_mcp_delivery_leases_expiry", "habitat_ax_mcp_events_event_id", "habitat_ax_mcp_events_name_seq",
  "habitat_ax_mcp_subscriptions_identity", "habitat_ax_memory_project_key", "habitat_ax_messages_correlation",
  "habitat_ax_messages_origin_created", "habitat_ax_messages_status_updated", "habitat_ax_mission_events_mission",
  "habitat_ax_mission_graph_tasks_state", "habitat_ax_missions_status", "habitat_ax_notifications_dedupe",
  "habitat_ax_objectives_status", "habitat_ax_objectives_updated_at", "habitat_ax_operational_events_at",
  "habitat_ax_operational_events_kind", "habitat_ax_operational_events_task", "habitat_ax_opportunities_kind",
  "habitat_ax_opportunities_status", "habitat_ax_opportunity_events_opportunity", "habitat_ax_payouts_state",
  "habitat_ax_provider_executions_provider_state", "habitat_ax_provider_executions_task", "habitat_ax_recovery_decisions_task",
  "habitat_ax_revenue_events_currency", "habitat_ax_revenue_events_state", "habitat_ax_run_checkpoints_thread",
  "habitat_ax_security_events_category", "habitat_ax_security_events_created_at", "habitat_ax_security_events_seq",
  "habitat_ax_session_checkpoints_session", "habitat_ax_session_decisions_session", "habitat_ax_session_facts_session",
  "habitat_ax_supervisor_cycles_started", "habitat_ax_supervisor_incidents_severity", "habitat_ax_supervisor_incidents_status",
  "habitat_ax_supplier_offers_supplier", "habitat_ax_suppliers_layer", "habitat_ax_suppliers_order_model",
  "habitat_ax_task_deliveries_due", "habitat_ax_task_deliveries_mission", "habitat_ax_tick_run_capabilities_updated",
  "habitat_ax_tick_runs_lane_outcome_started", "habitat_ax_tick_runs_lane_started", "habitat_ax_treasury_accounts_kind",
  "habitat_ax_wake_admissions_agent", "habitat_ax_wake_admissions_one_claim", "habitat_ax_wake_admissions_task",
  "habitat_ax_work_order_events_order", "habitat_ax_work_orders_status", "habitat_ax_work_orders_worker",
  "habitat_ax_worker_assignments_active_task", "habitat_ax_worker_assignments_agent", "habitat_ax_worker_audit_action",
  "habitat_ax_worker_results_task", "habitat_ax_workers_specialty", "habitat_ax_workforce_auth_nonces_expiry",
  "habitat_ax_workforce_credentials_expiry", "habitat_ax_workforce_credentials_worker", "habitat_ax_workforce_executions_state",
  "habitat_ax_workforce_executions_task", "habitat_ax_workforce_leases_active_task", "habitat_ax_workforce_leases_expiry",
  "habitat_ax_workforce_leases_mission", "habitat_ax_workforce_leases_worker", "habitat_ax_workforce_operations_reference",
  "habitat_ax_workforce_operations_state", "habitat_ax_workforce_reassignments_mission", "habitat_ax_workforce_recovery_kind",
  "habitat_ax_workforce_recovery_mission", "habitat_ax_workforce_workers_state", "habitat_command_tasks_status_updated_at",
  "habitat_command_tasks_updated_at", "habitat_content_jobs_updated_at", "habitat_device_commands_queue",
  "habitat_device_pairings_expiry", "habitat_device_screenshots_device", "habitat_dispatch_leases_expiry",
  "habitat_tasks_status_updated_at"
];

function baselineObjects() {
  return [
    ...M449_BASELINE_TABLES.map(name => ({ type: "table", name })),
    ...M449_BASELINE_INDEXES.map(name => ({ type: "index", name }))
  ];
}

function postObjects() {
  return [
    ...baselineObjects(),
    { type: "table", name: ACK_TABLE },
    ...ACK_INDEXES.map(name => ({ type: "index", name }))
  ];
}

function postColumns() {
  return ACK_COLUMNS.map((name, index) => ({ name, type: index === 8 ? "INTEGER" : "TEXT" }));
}

function baseEnv(extra = {}) {
  return {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HABITAT_D1_API_TOKEN: TOKEN,
    STAGING_D1_DATABASE_ID: STAGING,
    PRODUCTION_D1_DATABASE_ID: PRODUCTION,
    ...extra
  };
}

function fakeD1Fetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || "GET", body });
    const rows = handler({ url, body, callIndex: calls.length });
    return new Response(JSON.stringify({ success: true, result: [{ results: rows }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  return { calls, fetchImpl };
}

test("M449 baseline is pinned to 91 Habitat tables and 109 named indexes", () => {
  assert.deepEqual(BASELINE_PRE, { tables: 91, indexes: 109 });
  assert.deepEqual(BASELINE_POST, { tables: 92, indexes: 112 });
  assert.equal(M449_BASELINE_TABLES.length, 91);
  assert.equal(M449_BASELINE_INDEXES.length, 109);
  assert.equal(M449_BASELINE_TABLES.includes("habitat_secret_vault"), true);
  assert.equal(M449_BASELINE_TABLES.includes(ACK_TABLE), false);

  const pre = evaluate0036Preflight({ mode: "pre", objects: baselineObjects() });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.equal(pre.code, null);
  assert.deepEqual(pre.counts, { tables: 91, indexes: 109, objects: 200 });
  assert.equal(pre.checks.every(check => check.ok), true);
  assert.equal(pre.ack.tablePresent, false);

  const post = evaluate0036Preflight({ mode: "post", objects: postObjects(), columns: postColumns() });
  assert.equal(post.ok, true, JSON.stringify(post));
  assert.deepEqual(post.counts, { tables: 92, indexes: 112, objects: 204 });
  assert.equal(post.checks.every(check => check.ok), true);
  assert.equal(post.ack.tablePresent, true);
  assert.equal(post.ack.indexesPresent, true);
  assert.equal(post.ack.columnsPresent, true);
});

test("M449 preflight rejects unexpected extra or missing tables and indexes", () => {
  const extraTable = evaluate0036Preflight({
    mode: "pre",
    objects: [...baselineObjects(), { type: "table", name: "habitat_unexpected_extra_table" }]
  });
  assert.equal(extraTable.ok, false);
  assert.equal(extraTable.code, "schema_count_mismatch");
  assert.deepEqual(extraTable.counts, { tables: 92, indexes: 109, objects: 201 });

  const missingTable = evaluate0036Preflight({
    mode: "pre",
    objects: baselineObjects().filter(item => item.name !== "habitat_secret_vault")
  });
  assert.equal(missingTable.ok, false);
  assert.equal(missingTable.code, "schema_count_mismatch");
  assert.deepEqual(missingTable.counts, { tables: 90, indexes: 109, objects: 199 });

  const extraIndex = evaluate0036Preflight({
    mode: "pre",
    objects: [...baselineObjects(), { type: "index", name: "habitat_unexpected_extra_index" }]
  });
  assert.equal(extraIndex.ok, false);
  assert.equal(extraIndex.code, "schema_count_mismatch");
  assert.deepEqual(extraIndex.counts, { tables: 91, indexes: 110, objects: 201 });

  const missingIndex = evaluate0036Preflight({
    mode: "pre",
    objects: baselineObjects().filter(item => item.name !== "habitat_tasks_status_updated_at")
  });
  assert.equal(missingIndex.ok, false);
  assert.equal(missingIndex.code, "schema_count_mismatch");
  assert.deepEqual(missingIndex.counts, { tables: 91, indexes: 108, objects: 199 });
});

test("M449 preflight fails closed when migration 0036 objects are missing", () => {
  const preWithAck = [...baselineObjects(), { type: "table", name: ACK_TABLE }];
  assert.equal(evaluate0036Preflight({ mode: "pre", objects: preWithAck }).code, "ack_schema_already_present");

  const postMissingTable = [
    ...postObjects().filter(item => !(item.type === "table" && item.name === ACK_TABLE)),
    { type: "table", name: "habitat_m449_replacement_table" }
  ];
  assert.equal(evaluate0036Preflight({ mode: "post", objects: postMissingTable, columns: postColumns() }).code, "ack_schema_missing");

  const postMissingIndex = [
    ...postObjects().filter(item => !(item.type === "index" && item.name === ACK_INDEXES[0])),
    { type: "index", name: "habitat_m449_replacement_index" }
  ];
  assert.equal(evaluate0036Preflight({ mode: "post", objects: postMissingIndex, columns: postColumns() }).code, "ack_indexes_missing");

  const missingColumn = evaluate0036Preflight({
    mode: "post",
    objects: postObjects(),
    columns: postColumns().slice(1)
  });
  assert.equal(missingColumn.code, "ack_columns_mismatch");
  assert.deepEqual(missingColumn.ack.missingColumns, [ACK_COLUMNS[0]]);

  const extraColumn = evaluate0036Preflight({
    mode: "post",
    objects: postObjects(),
    columns: [...postColumns(), { name: "unexpected_extra", type: "TEXT" }]
  });
  assert.equal(extraColumn.code, "ack_columns_mismatch");
  assert.deepEqual(extraColumn.ack.extraColumns, ["unexpected_extra"]);
});

test("M449 preflight rejects the production database before any network request", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called"); };
  const cases = [
    { env: baseEnv({ STAGING_D1_DATABASE_ID: PRODUCTION }), code: "staging_is_production" },
    { env: baseEnv({ STAGING_D1_DATABASE_ID: PRODUCTION.toUpperCase() }), code: "staging_is_production" },
    { env: baseEnv({ PRODUCTION_D1_DATABASE_ID: "not-a-uuid" }), code: "production_id_unavailable" }
  ];
  for (const item of cases) {
    const report = await runStaging0036Preflight({ env: item.env, fetchImpl, mode: "pre" });
    assert.equal(report.ok, false, item.code);
    assert.equal(report.code, item.code);
    assert.equal(JSON.stringify(report).includes(TOKEN), false);
  }
  assert.equal(calls, 0);
});

test("M449 preflight fails closed on query errors and malformed D1 envelopes", async () => {
  const statusCases = [401, 403, 404, 500];
  for (const status of statusCases) {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "denied" }] }), {
        status,
        headers: { "content-type": "application/json" }
      });
    };
    const report = await runStaging0036Preflight({ env: baseEnv(), fetchImpl, mode: "pre" });
    assert.equal(report.ok, false, "HTTP " + status);
    assert.equal(report.code, "d1_query_unavailable", "HTTP " + status);
    assert.equal(calls, 1);
    for (const value of [TOKEN, ACCOUNT, STAGING, PRODUCTION]) {
      assert.equal(JSON.stringify(report).includes(value), false);
    }
  }

  const malformedEnvelope = async () => new Response(JSON.stringify({ success: true, result: [{ results: { not: "rows" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
  const malformed = await runStaging0036Preflight({ env: baseEnv(), fetchImpl: malformedEnvelope, mode: "pre" });
  assert.equal(malformed.ok, false);
  assert.ok(["d1_query_unavailable", "schema_malformed"].includes(malformed.code), malformed.code);

  const malformedRows = fakeD1Fetch(() => [{ type: "view", name: "unexpected" }]);
  const malformedRowReport = await runStaging0036Preflight({ env: baseEnv(), fetchImpl: malformedRows.fetchImpl, mode: "pre" });
  assert.equal(malformedRowReport.ok, false);
  assert.equal(malformedRowReport.code, "schema_malformed");
  assert.equal(malformedRows.calls.length, 1);
  assert.equal(malformedRows.calls[0].method, "POST");
  assert.equal(malformedRows.calls[0].body.sql, PREFLIGHT_SQL.schema);
  assert.match(malformedRows.calls[0].body.sql, /^SELECT /);

  const networkFailure = await runStaging0036Preflight({
    env: baseEnv(),
    fetchImpl: async () => { throw new Error("synthetic network down"); },
    mode: "pre"
  });
  assert.equal(networkFailure.ok, false);
  assert.equal(networkFailure.code, "d1_query_unavailable");
});

test("M449 preflight fails closed on malformed identity configuration without calling D1", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called"); };
  const cases = [
    { env: baseEnv({ CLOUDFLARE_ACCOUNT_ID: "bad" }), code: "malformed_account_id" },
    { env: baseEnv({ STAGING_D1_DATABASE_ID: "bad" }), code: "malformed_database_id" },
    { env: baseEnv({ PRODUCTION_D1_DATABASE_ID: "" }), code: "production_id_unavailable" },
    { env: baseEnv({ HABITAT_D1_API_TOKEN: "" }), code: "missing_configuration" },
    { env: baseEnv(), mode: "invalid", code: "mode_not_allowed" }
  ];
  for (const item of cases) {
    const report = await runStaging0036Preflight({ env: item.env, fetchImpl, mode: item.mode || "pre" });
    assert.equal(report.ok, false);
    assert.equal(report.code, item.code);
    assert.equal(JSON.stringify(report).includes(TOKEN), false);
  }
  assert.equal(calls, 0);
});
