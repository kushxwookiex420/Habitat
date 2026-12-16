import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

async function files() {
  return (await readdir(MIGRATIONS)).filter(name => name.endsWith(".sql")).sort();
}

async function apply(db, names) {
  for (const name of names) db.exec(await readFile(path.join(MIGRATIONS, name), "utf8"));
}

function tables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
}

test("migration order is numeric, unique and includes every readiness migration", async () => {
  const names = await files();
  const prefixes = names.map(name => Number(name.slice(0, 4)));
  assert.deepEqual(prefixes, [...new Set(prefixes)], "duplicate migration prefixes");
  assert.deepEqual(prefixes, [...prefixes].sort((a, b) => a - b), "migrations are not in order");
  for (const prefix of ["0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018", "0019"]) {
    assert.ok(names.some(name => name.startsWith(prefix + "_")), "missing migration " + prefix);
  }
});

test("a fresh database installs every migration with the expected tables and lease shape", async () => {
  const names = await files();
  const db = new DatabaseSync(":memory:");
  await apply(db, names);
  const present = tables(db);
  for (const table of [
    "habitat_ax_workers", "habitat_ax_missions", "habitat_ax_mission_graphs", "habitat_ax_mission_graph_tasks",
    "habitat_ax_gateway_clients", "habitat_ax_gateway_nonces", "habitat_ax_acceptance_claims",
    "habitat_ax_gateway_audit", "habitat_ax_gateway_rate_limits", "habitat_ax_heartbeat_state",
    "habitat_ax_heartbeat_events", "habitat_ax_heartbeat_deliveries", "habitat_ax_mcp_subscriptions",
    "habitat_ax_mcp_verifications", "habitat_ax_mcp_events", "habitat_ax_mcp_deliveries",
    "habitat_ax_mcp_delivery_leases", "habitat_ax_approval_nonces",
    "habitat_ax_workforce_workers", "habitat_ax_workforce_leases",
    "habitat_ax_workforce_executions", "habitat_ax_workforce_recovery",
    "habitat_ax_workforce_credentials", "habitat_ax_workforce_auth_nonces",
    "habitat_ax_workforce_operations", "habitat_ax_workforce_reassignments",
    "habitat_ax_provider_executions",
    "habitat_ax_artifact_objects", "habitat_ax_artifact_chunks", "habitat_ax_artifact_manifests",
    "habitat_ax_artifact_verifications",
    "habitat_ax_task_recoveries",
    "habitat_ax_mission_transitions"
  ]) {
    assert.ok(present.includes(table), "missing table " + table);
  }
  // A nonce is single-use per credential: the composite primary key is the replay boundary, not an index
  // that a future migration could drop unnoticed.
  const nonceKey = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_workforce_auth_nonces'").get();
  assert.match(String(nonceKey.sql), /PRIMARY KEY \(credential_id, nonce\)/i);
  const operationStates = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_workforce_operations'").get();
  assert.match(String(operationStates.sql), /not_executed/);
  const credentialColumns = db.prepare("PRAGMA table_info(habitat_ax_workforce_credentials)").all().map((row) => row.name);
  for (const column of ["secret_key", "status", "grace_until", "rotated_to", "revoked_at"]) {
    assert.ok(credentialColumns.includes(column), "credential table is missing " + column);
  }
  // One live lease per task is the structural guarantee behind "two workers cannot own one task".
  const leaseIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'habitat_ax_workforce_leases'").all();
  const activeTask = leaseIndexes.find((row) => row.name === "habitat_ax_workforce_leases_active_task");
  assert.ok(activeTask, "missing one-active-lease-per-task index");
  assert.match(String(activeTask.sql), /UNIQUE/i);
  assert.match(String(activeTask.sql), /WHERE state = 'active'/i);
  const executionColumns = db.prepare("PRAGMA table_info(habitat_ax_workforce_executions)").all().map((row) => row.name);
  assert.ok(executionColumns.includes("idempotency_key"), "execution ledger is keyed by idempotency key");
  const nonceIndexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'habitat_ax_approval_nonces'").all().map(row => row.name);
  for (const name of ["habitat_ax_approval_nonces_mission", "habitat_ax_approval_nonces_approval", "habitat_ax_approval_nonces_expiry"]) {
    assert.ok(nonceIndexes.includes(name), "missing approval nonce index " + name);
  }
  const leaseColumns = db.prepare("PRAGMA table_info(habitat_ax_mcp_delivery_leases)").all().map(row => row.name);
  assert.deepEqual(leaseColumns.sort(), ["delivery_id", "expires_at", "owner"]);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  db.close();
});

test("uniqueness constraints protect identities, nonces, dedupe keys and deliveries", async () => {
  const db = new DatabaseSync(":memory:");
  await apply(db, await files());
  const insertClient = db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)");
  insertClient.run("gw-a", "A", "hash-1", "status:read", "2026-01-01T00:00:00Z");
  assert.throws(() => insertClient.run("gw-b", "B", "hash-1", "status:read", "2026-01-01T00:00:00Z"), /UNIQUE/);

  const approvalNonce = db.prepare("INSERT INTO habitat_ax_approval_nonces (nonce, key_id, mission_id, approval_id, decision, consumed_at) VALUES (?, 'k1', ?, ?, 'approve', ?)");
  approvalNonce.run("n-approval-1", "msn_a", "apr_a", "2026-01-01T00:00:00Z");
  assert.throws(() => approvalNonce.run("n-approval-1", "msn_b", "apr_b", "2026-01-01T00:00:00Z"), /UNIQUE|PRIMARY/);

  const nonce = db.prepare("INSERT INTO habitat_ax_gateway_nonces (client_id, nonce, expires_at) VALUES (?, ?, ?)");
  nonce.run("gw-a", "n1", "2026-01-01T00:00:00Z");
  assert.throws(() => nonce.run("gw-a", "n1", "2026-01-01T00:00:00Z"), /UNIQUE|PRIMARY/);

  const heartbeat = db.prepare("INSERT INTO habitat_ax_heartbeat_events (id, integration, kind, dedupe_key, priority, payload_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)");
  heartbeat.run("evt_a", "chatgpt", "mission_status", "mission:m1:completed", 5, "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  assert.throws(() => heartbeat.run("evt_b", "chatgpt", "mission_status", "mission:m1:completed", 5, "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"), /UNIQUE/);

  const subscription = db.prepare("INSERT INTO habitat_ax_mcp_subscriptions (id, principal, name, args_json, args_canonical, url, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  subscription.run("sub_a", "gw-a", "mission.completed", "{}", "{}", "https://example.com/cb", "v1:k1:x:y:z", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  assert.throws(() => subscription.run("sub_b", "gw-a", "mission.completed", "{}", "{}", "https://example.com/cb", "v1:k1:x:y:z", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"), /UNIQUE/);

  const delivery = db.prepare("INSERT INTO habitat_ax_mcp_deliveries (id, subscription_id, event_seq, event_id, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)");
  delivery.run("dlv_a", "sub_a", 1, "evt_1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  assert.throws(() => delivery.run("dlv_b", "sub_a", 1, "evt_1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"), /UNIQUE/);

  // 0041: one recovery per delivery, one owner approval per recovery, and a closed status set.
  const recovery = db.prepare(
    "INSERT INTO habitat_ax_task_recoveries (delivery_id, approval_id, mission_id, commit_sha, task_kind, directive, status, approval_statement, approved_key_id, approved_nonce, approved_at, approval_expires_at, created_at, updated_at) " +
    "VALUES (?, ?, 'msn_a', ?, 'ci.status', ?, ?, 'statement', 'key-1', 'nonce-1', ?, ?, ?, ?)"
  );
  const times = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"];
  recovery.run("tsk_1", "apr_1", "a".repeat(40), "/habitat-task ci.status " + "a".repeat(40), "approved", ...times);
  assert.throws(() => recovery.run("tsk_1", "apr_2", "a".repeat(40), "/habitat-task ci.status " + "a".repeat(40), "approved", ...times), /UNIQUE|PRIMARY/);
  assert.throws(() => recovery.run("tsk_2", "apr_1", "a".repeat(40), "/habitat-task ci.status " + "a".repeat(40), "approved", ...times), /UNIQUE/);
  assert.throws(() => recovery.run("tsk_3", "apr_3", "a".repeat(40), "/habitat-task ci.status " + "a".repeat(40), "completed", ...times), /CHECK|CONSTRAINT/);
  assert.deepEqual(db.prepare("SELECT delivery_id, status FROM habitat_ax_task_recoveries").all().map(row => row.delivery_id), ["tsk_1"]);
  db.close();
});

test("migration 0041 carries every column the recovery module writes", async () => {
  const db = new DatabaseSync(":memory:");
  await apply(db, await files());
  const columns = db.prepare("PRAGMA table_info(habitat_ax_task_recoveries)").all().map(row => row.name);
  const source = await readFile(new URL("../ax-task-recovery.mjs", import.meta.url), "utf8");
  void columns;
  // The insert is assembled from concatenated string literals, so strip the quoting and the
  // concatenation before reading the column names.
  const insert = source.match(/INSERT INTO habitat_ax_task_recoveries \(([\s\S]*?)\) VALUES/);
  assert.ok(insert, "the recovery module has no insert into the ledger");
  const written = [...new Set(insert[1].replace(/"\s*\+/g, "").replace(/"/g, "").split(",").map(name => name.trim()).filter(name => /^[a-z_]+$/.test(name)))];
  assert.ok(written.length > 0, "the insert names no columns");
  for (const name of written) {
    assert.ok(columns.includes(name), "migration 0041 is missing the column " + name);
  }
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'habitat_ax_task_recoveries'").get();
  for (const status of ["approved", "pending", "applied", "failed"]) {
    assert.ok(String(table.sql).includes("'" + status + "'"), "the status check is missing " + status);
  }
  assert.match(String(table.sql), /approval_id TEXT NOT NULL UNIQUE/i);
  db.close();
});

test("an upgrade from 0014 preserves existing rows and adds MCP plus lease tables", async () => {
  const names = await files();
  const before = names.filter(name => Number(name.slice(0, 4)) <= 14);
  const after = names.filter(name => Number(name.slice(0, 4)) > 14);
  const db = new DatabaseSync(":memory:");
  await apply(db, before);
  db.prepare("INSERT INTO habitat_ax_gateway_clients (id, label, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)").run("gw-existing", "Existing", "hash-existing", "status:read", "2026-01-01T00:00:00Z");
  db.prepare("INSERT INTO habitat_ax_heartbeat_events (id, integration, kind, dedupe_key, priority, payload_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)").run("evt_existing", "chatgpt", "mission_status", "existing", 5, "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");

  await apply(db, after);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM habitat_ax_gateway_clients WHERE id = 'gw-existing'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM habitat_ax_heartbeat_events WHERE id = 'evt_existing'").get().count, 1);
  const present = tables(db);
  assert.ok(present.includes("habitat_ax_mcp_subscriptions"));
  assert.ok(present.includes("habitat_ax_mcp_delivery_leases"));

  // Re-running the full set must not fail or duplicate objects.
  await apply(db, names);
  assert.equal(tables(db).filter(name => name === "habitat_ax_mcp_delivery_leases").length, 1);
  db.close();
});

test("0032 artifact storage is additive and enforces object, chunk and verification identity", async () => {
  const names = await files();
  const db = new DatabaseSync(":memory:");
  await apply(db, names);
  const present = tables(db);
  for (const table of ["habitat_ax_artifact_objects", "habitat_ax_artifact_chunks", "habitat_ax_artifact_manifests", "habitat_ax_artifact_verifications"]) {
    assert.ok(present.includes(table), "missing artifact table " + table);
  }
  const objectColumns = db.prepare("PRAGMA table_info(habitat_ax_artifact_objects)").all().map(row => row.name);
  for (const column of ["object_key", "sha256", "bytes", "content_type", "chunk_bytes", "created_at"]) {
    assert.ok(objectColumns.includes(column), "artifact object missing " + column);
  }
  const chunkColumns = db.prepare("PRAGMA table_info(habitat_ax_artifact_chunks)").all().map(row => row.name);
  assert.deepEqual(chunkColumns.sort(), ["bytes", "content_b64", "object_key", "seq"]);
  const verificationColumns = db.prepare("PRAGMA table_info(habitat_ax_artifact_verifications)").all().map(row => row.name);
  for (const column of ["task_id", "artifact_id", "state", "verifier_id", "checks_json", "created_at", "updated_at"]) {
    assert.ok(verificationColumns.includes(column), "verification table missing " + column);
  }
  const now = "2026-12-07T00:00:00Z";
  db.prepare("INSERT INTO habitat_ax_artifact_objects (object_key, sha256, bytes, content_type, chunk_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("sha256/aa/" + "a".repeat(64), "a".repeat(64), 5, "text/plain", 4_096, now);
  assert.throws(() => db.prepare("INSERT INTO habitat_ax_artifact_objects (object_key, sha256, bytes, content_type, chunk_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("sha256/aa/" + "a".repeat(64), "b".repeat(64), 5, "text/plain", 4_096, now), /UNIQUE|PRIMARY/);
  const manifestColumns = db.prepare("PRAGMA table_info(habitat_ax_artifact_manifests)").all().map(row => row.name);
  for (const column of ["task_id", "sha256", "object_key", "name", "objective_sha256", "content_type", "bytes", "created_at"]) {
    assert.ok(manifestColumns.includes(column), "manifest table missing " + column);
  }
  db.prepare("INSERT INTO habitat_ax_artifact_manifests (task_id, sha256, object_key, name, objective_sha256, content_type, bytes, created_at) VALUES (?, ?, ?, 'probe.txt', ?, 'text/plain', 5, ?)")
    .run("task_1", "a".repeat(64), "sha256/aa/" + "a".repeat(64), "b".repeat(64), now);
  assert.throws(() => db.prepare("INSERT INTO habitat_ax_artifact_manifests (task_id, sha256, object_key, name, objective_sha256, content_type, bytes, created_at) VALUES (?, ?, ?, 'probe.txt', ?, 'text/plain', 5, ?)")
    .run("task_1", "c".repeat(64), "sha256/cc/" + "c".repeat(64), "d".repeat(64), now), /UNIQUE|PRIMARY/);
  db.prepare("INSERT INTO habitat_ax_artifact_chunks (object_key, seq, content_b64, bytes) VALUES (?, 0, ?, 5)")
    .run("sha256/aa/" + "a".repeat(64), Buffer.from("probe").toString("base64"));
  assert.throws(() => db.prepare("INSERT INTO habitat_ax_artifact_chunks (object_key, seq, content_b64, bytes) VALUES (?, 0, ?, 5)")
    .run("sha256/aa/" + "a".repeat(64), Buffer.from("other").toString("base64")), /UNIQUE|PRIMARY/);
  db.prepare("INSERT INTO habitat_ax_artifact_verifications (task_id, artifact_id, state, verifier_id, checks_json, created_at, updated_at) VALUES (?, ?, 'verified', ?, '[]', ?, ?)")
    .run("task_1", "a".repeat(64), "verifier:test", now, now);
  assert.throws(() => db.prepare("INSERT INTO habitat_ax_artifact_verifications (task_id, artifact_id, state, verifier_id, checks_json, created_at, updated_at) VALUES (?, ?, 'rejected', ?, '[]', ?, ?)")
    .run("task_1", "a".repeat(64), "verifier:test", now, now), /UNIQUE|PRIMARY/);
  db.close();
});
