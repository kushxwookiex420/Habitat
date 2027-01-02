import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  P1_TABLES,
  SUPERVISOR_TABLES,
  SUPERVISOR_INDEXES,
  PROVIDER_EXECUTION_TABLES,
  PROVIDER_EXECUTION_INDEXES,
  ARTIFACT_TABLES,
  ARTIFACT_INDEXES,
  SCHEDULER_LOCK_TABLES,
  WORKFORCE_TABLES,
  WORKFORCE_INDEXES,
  WORKFORCE_V1_TABLES,
  WORKFORCE_V1_INDEXES,
  WORKFORCE_IDENTITY_TABLES,
  WORKFORCE_IDENTITY_INDEXES,
  APPROVAL_NONCE_TABLES,
  APPROVAL_NONCE_INDEXES,
  MCP_TABLES,
  MCP_INDEXES,
  RATE_LIMIT_TABLES,
  HEARTBEAT_TABLES,
  HEARTBEAT_INDEXES,
  GATEWAY_TABLES,
  GATEWAY_INDEXES,
  MISSION_TABLES,
  MISSION_INDEXES,
  BROWSER_TABLES,
  BROWSER_INDEXES,
  COCKPIT_TABLES,
  COCKPIT_INDEXES,
  OPPORTUNITY_TABLES,
  OPPORTUNITY_INDEXES,
  WORK_ORDER_TABLES,
  WORK_ORDER_INDEXES,
  CHECKPOINT_TABLES,
  CHECKPOINT_INDEXES,
  TICK_RUN_TABLES,
  TICK_RUN_INDEXES,
  MISSION_GRAPH_TABLES,
  MISSION_GRAPH_INDEXES,
  ADMISSION_TABLES,
  ADMISSION_INDEXES,
  CHATGPT_TABLES,
  CHATGPT_INDEXES,
  ACCEPTANCE_CLAIM_TABLES,
  ACCEPTANCE_CLAIM_INDEXES,
  TASK_DELIVERY_TABLES,
  TASK_DELIVERY_INDEXES,
  CAPABILITY_EVIDENCE_TABLES,
  CAPABILITY_EVIDENCE_INDEXES,
  SCHEDULER_ACK_TABLES,
  SCHEDULER_ACK_INDEXES,
  SCHEDULER_ACK_CLAIM_TABLES,
  SCHEDULER_ACK_CLAIM_INDEXES,
  SCHEDULER_ACK_CONFIRMATION_TABLES,
  SCHEDULER_ACK_CONFIRMATION_INDEXES,
  SCHEDULER_FINDING_TABLES,
  SCHEDULER_FINDING_INDEXES,
  OWNER_DEVICE_ROTATION_TABLES,
  OWNER_DEVICE_ROTATION_INDEXES
} from "./schema-contract.mjs";

export {
  P1_TABLES,
  SUPERVISOR_TABLES,
  SUPERVISOR_INDEXES,
  PROVIDER_EXECUTION_TABLES,
  PROVIDER_EXECUTION_INDEXES,
  ARTIFACT_TABLES,
  ARTIFACT_INDEXES,
  SCHEDULER_LOCK_TABLES,
  WORKFORCE_TABLES,
  WORKFORCE_INDEXES,
  WORKFORCE_V1_TABLES,
  WORKFORCE_V1_INDEXES,
  WORKFORCE_IDENTITY_TABLES,
  WORKFORCE_IDENTITY_INDEXES,
  APPROVAL_NONCE_TABLES,
  APPROVAL_NONCE_INDEXES,
  MCP_TABLES,
  MCP_INDEXES,
  RATE_LIMIT_TABLES,
  HEARTBEAT_TABLES,
  HEARTBEAT_INDEXES,
  GATEWAY_TABLES,
  GATEWAY_INDEXES,
  MISSION_TABLES,
  MISSION_INDEXES,
  BROWSER_TABLES,
  BROWSER_INDEXES,
  COCKPIT_TABLES,
  COCKPIT_INDEXES,
  OPPORTUNITY_TABLES,
  OPPORTUNITY_INDEXES,
  WORK_ORDER_TABLES,
  WORK_ORDER_INDEXES,
  CHECKPOINT_TABLES,
  CHECKPOINT_INDEXES,
  TICK_RUN_TABLES,
  TICK_RUN_INDEXES,
  MISSION_GRAPH_TABLES,
  MISSION_GRAPH_INDEXES,
  ADMISSION_TABLES,
  ADMISSION_INDEXES,
  CHATGPT_TABLES,
  CHATGPT_INDEXES,
  ACCEPTANCE_CLAIM_TABLES,
  ACCEPTANCE_CLAIM_INDEXES,
  TASK_DELIVERY_TABLES,
  TASK_DELIVERY_INDEXES,
  CAPABILITY_EVIDENCE_TABLES,
  CAPABILITY_EVIDENCE_INDEXES,
  SCHEDULER_ACK_TABLES,
  SCHEDULER_ACK_INDEXES,
  SCHEDULER_ACK_CLAIM_TABLES,
  SCHEDULER_ACK_CLAIM_INDEXES,
  SCHEDULER_ACK_CONFIRMATION_TABLES,
  SCHEDULER_ACK_CONFIRMATION_INDEXES,
  SCHEDULER_FINDING_TABLES,
  SCHEDULER_FINDING_INDEXES,
  OWNER_DEVICE_ROTATION_TABLES,
  OWNER_DEVICE_ROTATION_INDEXES
};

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

/**
 * 0029 is the supervisor's group. It is included in rollbackStatements() because the pre-0008
 * comparison must account for every object a later migration created: an object left behind is
 * reported as `extra`, which is exactly how this group was caught.
 */


/**
 * 0031 is the provider execution ledger. It is the newest group, so its rollback runs before the
 * pre-0008 comparison, which must otherwise report the table and its indexes as `extra`.
 */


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


/**
 * 0033 is the scheduler's additive ownership table. It is not part of P1, so it is removed before the
 * pre-0008 comparison and must come back when the later migrations are replayed.
 */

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


export function workforceIdentityRollbackStatements() {
  return [
    ...WORKFORCE_IDENTITY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...WORKFORCE_IDENTITY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}



export function approvalNonceRollbackStatements() {
  return [
    ...APPROVAL_NONCE_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...APPROVAL_NONCE_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}



export function mcpRollbackStatements() {
  return [
    ...MCP_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MCP_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}


export function rateLimitRollbackStatements() {
  return RATE_LIMIT_TABLES.map(name => "DROP TABLE IF EXISTS " + name);
}



export function heartbeatRollbackStatements() {
  return [
    ...HEARTBEAT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...HEARTBEAT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}



export function gatewayRollbackStatements() {
  return [
    ...GATEWAY_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...GATEWAY_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}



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


/**
 * 0023 adds engineering work orders. Rolling it back discards the assignment and verification history with the
 * orders, so the same export-first rule applies as for every other group.
 */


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
export function checkpointRollbackStatements() {
  return [
    ...CHECKPOINT_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...CHECKPOINT_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0028 durable tick runs: additive, diagnostics only. */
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
export function missionGraphRollbackStatements() {
  return [
    ...MISSION_GRAPH_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...MISSION_GRAPH_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0027 durable wake admissions: additive, and the partial unique claim index drops with it. */
export function admissionRollbackStatements() {
  return [
    ...ADMISSION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...ADMISSION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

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
export function capabilityEvidenceRollbackStatements() {
  return [
    ...CAPABILITY_EVIDENCE_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...CAPABILITY_EVIDENCE_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0036 scheduler overrun acknowledgement nonce registry: additive, no FK to tick runs. */
export function schedulerAckRollbackStatements() {
  return [
    ...SCHEDULER_ACK_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...SCHEDULER_ACK_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0037 scheduler overrun acknowledgement claims: additive, removed before the 0036 nonce table. */
export function schedulerAckClaimRollbackStatements() {
  return [
    ...SCHEDULER_ACK_CLAIM_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...SCHEDULER_ACK_CLAIM_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0038 scheduler overrun acknowledgement confirmation gate: additive, removed before 0037/0036. */
export function schedulerAckConfirmationRollbackStatements() {
  return [
    ...SCHEDULER_ACK_CONFIRMATION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...SCHEDULER_ACK_CONFIRMATION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0039 scheduler finding evidence: additive, dropped before the pre-0008 comparison. */
export function schedulerFindingRollbackStatements() {
  return [
    ...SCHEDULER_FINDING_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...SCHEDULER_FINDING_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
  ];
}

/** 0040 owner device rotation nonce/audit table: additive, dropped before the pre-0008 comparison. */
export function ownerDeviceRotationRollbackStatements() {
  return [
    ...OWNER_DEVICE_ROTATION_INDEXES.map(name => "DROP INDEX IF EXISTS " + name),
    ...OWNER_DEVICE_ROTATION_TABLES.map(name => "DROP TABLE IF EXISTS " + name)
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
    check("0036 creates the acknowledgement nonce table and its indexes",
      SCHEDULER_ACK_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0037 creates the acknowledgement claims table and its indexes",
      SCHEDULER_ACK_CLAIM_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_CLAIM_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0038 creates the acknowledgement confirmation table and its index",
      SCHEDULER_ACK_CONFIRMATION_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_CONFIRMATION_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0039 creates the scheduler finding evidence table and its index",
      SCHEDULER_FINDING_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_FINDING_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("0040 creates the owner device rotation nonce table and its index",
      OWNER_DEVICE_ROTATION_TABLES.every(name => tables(db).includes(name)) &&
      OWNER_DEVICE_ROTATION_INDEXES.every(name => objects(db).includes("index:" + name)));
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
    // 0038 confirmations reference 0036 nonce rows logically, and 0037 claims are gated by 0038
    // confirmations, so confirmation rolls back first, then claims, then nonces; all are additive
    // and independent of tick-run retention, so rolling them back leaves the run ledger intact.
    // 0039 finding evidence is additive and independent of the scheduler record and tick ledger.
    for (const statement of ownerDeviceRotationRollbackStatements()) db.exec(statement);
    check("0040 rollback removes the owner device rotation nonce table and its index",
      OWNER_DEVICE_ROTATION_TABLES.every(name => !tables(db).includes(name)) &&
      OWNER_DEVICE_ROTATION_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    for (const statement of schedulerFindingRollbackStatements()) db.exec(statement);
    check("0039 rollback removes the scheduler finding evidence table and its index",
      SCHEDULER_FINDING_TABLES.every(name => !tables(db).includes(name)) &&
      SCHEDULER_FINDING_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0039 rollback leaves the acknowledgement tables and tick ledger intact",
      SCHEDULER_ACK_TABLES.every(name => tables(db).includes(name)) &&
      TICK_RUN_TABLES.every(name => tables(db).includes(name)));
    for (const statement of schedulerAckConfirmationRollbackStatements()) db.exec(statement);
    check("0038 rollback removes the acknowledgement confirmation table and its index",
      SCHEDULER_ACK_CONFIRMATION_TABLES.every(name => !tables(db).includes(name)) &&
      SCHEDULER_ACK_CONFIRMATION_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0038 rollback leaves the acknowledgement claims and nonce tables intact",
      SCHEDULER_ACK_CLAIM_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_TABLES.every(name => tables(db).includes(name)));
    for (const statement of schedulerAckClaimRollbackStatements()) db.exec(statement);
    check("0037 rollback removes the acknowledgement claims table and its indexes",
      SCHEDULER_ACK_CLAIM_TABLES.every(name => !tables(db).includes(name)) &&
      SCHEDULER_ACK_CLAIM_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0037 rollback leaves the acknowledgement nonce table intact", SCHEDULER_ACK_TABLES.every(name => tables(db).includes(name)));
    // 0036 is additive and independent of tick-run retention: its rollback leaves the run ledger.
    for (const statement of schedulerAckRollbackStatements()) db.exec(statement);
    check("0036 rollback removes the acknowledgement nonce table and its indexes",
      SCHEDULER_ACK_TABLES.every(name => !tables(db).includes(name)) &&
      SCHEDULER_ACK_INDEXES.every(name => objects(db).every(item => item !== "index:" + name)));
    check("0036 rollback leaves the tick-run ledger intact", TICK_RUN_TABLES.every(name => tables(db).includes(name)));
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
    check("acknowledgement nonce table can be recreated after rollback",
      SCHEDULER_ACK_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("acknowledgement claims table can be recreated after rollback",
      SCHEDULER_ACK_CLAIM_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_CLAIM_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("acknowledgement confirmation table can be recreated after rollback",
      SCHEDULER_ACK_CONFIRMATION_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_ACK_CONFIRMATION_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("scheduler finding evidence table can be recreated after rollback",
      SCHEDULER_FINDING_TABLES.every(name => tables(db).includes(name)) &&
      SCHEDULER_FINDING_INDEXES.every(name => objects(db).includes("index:" + name)));
    check("owner device rotation nonce table can be recreated after rollback",
      OWNER_DEVICE_ROTATION_TABLES.every(name => tables(db).includes(name)) &&
      OWNER_DEVICE_ROTATION_INDEXES.every(name => objects(db).includes("index:" + name)));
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
    droppedMissionGraphTables: MISSION_GRAPH_TABLES.length,
    droppedGatewayTables: GATEWAY_TABLES.length,
    droppedHeartbeatTables: HEARTBEAT_TABLES.length,
    droppedRateLimitTables: RATE_LIMIT_TABLES.length,
    droppedMcpTables: MCP_TABLES.length,
    dataLoss: "P1 rows are discarded by rollback; export them first. Pre-0008 tables and rows are not touched.",
    environment: "node:sqlite in-memory (D1-compatible SQL only; not D1 itself)"
  };
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runRollbackChecks();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
