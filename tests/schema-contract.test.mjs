import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as contract from "../scripts/schema-contract.mjs";
import {
  EXPECTED_TABLES,
  EXPECTED_INDEXES,
  REQUIRED_PREMIGRATION_TABLES,
  REQUIRED_PREMIGRATION_INDEXES,
  MIGRATION_CREATES,
  EXACT_SCOPES
} from "../scripts/staging-migrate.mjs";
import { CRITICAL_TABLES, OPTIONAL_TABLES } from "../scripts/staging-readonly-audit.mjs";
import { P1_TABLES as ROLLBACK_P1_TABLES, SCHEDULER_FINDING_TABLES, SCHEDULER_FINDING_INDEXES } from "../scripts/migration-rollback-check.mjs";
import { P1_TABLES as VERIFY_P1_TABLES } from "../scripts/d1-staging-verify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(ROOT, "migrations");

async function parseMigrationDirectory() {
  const names = (await readdir(MIGRATIONS)).filter(name => name.endsWith(".sql")).sort();
  const parsed = {};
  for (const name of names) {
    const sql = await readFile(path.join(MIGRATIONS, name), "utf8");
    const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)/gi)].map(match => match[1]);
    const indexes = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)/gi)].map(match => match[1]);
    parsed[name] = { tables: [...new Set(tables)], indexes: [...new Set(indexes)] };
  }
  return parsed;
}

test("schema contract matches every migration SQL file exactly", async () => {
  const parsed = await parseMigrationDirectory();
  assert.deepEqual(Object.keys(contract.MIGRATION_OBJECTS).sort(), Object.keys(parsed).sort());
  for (const name of Object.keys(parsed)) {
    assert.deepEqual([...contract.MIGRATION_OBJECTS[name].tables].sort(), [...parsed[name].tables].sort(), name + " tables");
    assert.deepEqual([...contract.MIGRATION_OBJECTS[name].indexes].sort(), [...parsed[name].indexes].sort(), name + " indexes");
  }
  const allTables = Object.values(parsed).flatMap(item => item.tables);
  const allIndexes = Object.values(parsed).flatMap(item => item.indexes);
  assert.equal(new Set(allTables).size, allTables.length, "no table is created by two migrations");
  assert.equal(new Set(allIndexes).size, allIndexes.length, "no index is created by two migrations");
});

test("0039 defines the findings table and the durable evidence status table only additively", async () => {
  const sql = await readFile(path.join(MIGRATIONS, "0039_ax_scheduler_findings.sql"), "utf8");
  assert.deepEqual(contract.MIGRATION_OBJECTS["0039_ax_scheduler_findings.sql"].tables, [
    "habitat_ax_scheduler_findings",
    "habitat_ax_scheduler_evidence_status"
  ]);
  assert.deepEqual(contract.MIGRATION_OBJECTS["0039_ax_scheduler_findings.sql"].indexes, ["habitat_ax_scheduler_findings_recorded"]);
  const statements = sql.replace(/--.*$/gm, "");
  assert.doesNotMatch(statements, /\b(ALTER|DROP|DELETE|UPDATE)\b/i, "0039 must not mutate existing objects or rows");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS habitat_ax_scheduler_evidence_status/);
  assert.match(sql, /CHECK \(state IN \('ok', 'failed'\)\)/);
});

test("every verification harness reads the same centralized expectations", () => {
  assert.equal(EXPECTED_TABLES, contract.STAGING_EXPECTED_TABLES);
  assert.equal(EXPECTED_INDEXES, contract.STAGING_EXPECTED_INDEXES);
  assert.equal(REQUIRED_PREMIGRATION_TABLES, contract.STAGING_REQUIRED_PREMIGRATION_TABLES);
  assert.equal(REQUIRED_PREMIGRATION_INDEXES, contract.STAGING_REQUIRED_PREMIGRATION_INDEXES);
  assert.equal(MIGRATION_CREATES, contract.STAGING_MIGRATION_CREATES);
  assert.equal(EXACT_SCOPES, contract.STAGING_EXACT_SCOPES);
  assert.equal(CRITICAL_TABLES, contract.AUDIT_CRITICAL_TABLES);
  assert.equal(OPTIONAL_TABLES, contract.AUDIT_OPTIONAL_TABLES);
  assert.equal(ROLLBACK_P1_TABLES, contract.P1_TABLES);
  assert.equal(VERIFY_P1_TABLES, contract.P1_TABLES);
  for (const name of [
    "staging-migrate.mjs",
    "d1-staging-verify.mjs",
    "migration-check.mjs",
    "migration-rollback-check.mjs",
    "staging-readonly-audit.mjs"
  ]) {
    // Source check lives in its own test below; this asserts the shared objects are identical.
    assert.ok(contract.MIGRATION_OBJECTS, name);
  }
});

test("all harness object lists resolve to contract migrations and include 0039 status", () => {
  const tables = new Set(contract.ALL_MIGRATION_TABLES);
  const indexes = new Set(contract.ALL_MIGRATION_INDEXES);
  for (const name of contract.STAGING_EXPECTED_TABLES) assert.ok(tables.has(name), "staging table " + name);
  for (const name of contract.STAGING_EXPECTED_INDEXES) assert.ok(indexes.has(name), "staging index " + name);
  for (const name of contract.AUDIT_CRITICAL_TABLES) assert.ok(tables.has(name), "audit critical table " + name);
  const probes = new Set(contract.AUDIT_OPTIONAL_PROBE_TABLES);
  for (const name of contract.AUDIT_OPTIONAL_TABLES) {
    assert.ok(tables.has(name) || probes.has(name), "audit optional table " + name);
  }
  for (const name of contract.AUDIT_OPTIONAL_PROBE_TABLES) {
    assert.ok(contract.AUDIT_OPTIONAL_TABLES.includes(name), "probe is part of audit optional list");
    assert.equal(tables.has(name), false, "probe is documented as not migrated yet: " + name);
  }
  for (const name of contract.MIGRATION_CHECK_TABLES) assert.ok(tables.has(name), "migration check table " + name);
  for (const name of contract.MIGRATION_CHECK_INDEXES) assert.ok(indexes.has(name), "migration check index " + name);
  for (const [group, name] of Object.entries(contract.ROLLBACK_GROUPS || {})) assert.ok(tables.has(name), "rollback " + group);
  assert.ok(contract.STAGING_EXPECTED_TABLES.includes("habitat_ax_scheduler_evidence_status"));
  assert.ok(contract.MIGRATION_CHECK_TABLES.includes("habitat_ax_scheduler_evidence_status"));
  assert.ok(contract.AUDIT_OPTIONAL_TABLES.includes("habitat_ax_scheduler_evidence_status"));
  assert.ok(SCHEDULER_FINDING_TABLES.includes("habitat_ax_scheduler_evidence_status"));
  assert.ok(SCHEDULER_FINDING_TABLES.includes("habitat_ax_scheduler_findings"));
  assert.deepEqual(SCHEDULER_FINDING_INDEXES, ["habitat_ax_scheduler_findings_recorded"]);
  assert.ok(contract.STAGING_EXACT_SCOPES["0039"].includes("0039_ax_scheduler_findings.sql"));
});

test("rollback groups cover every migration-created object they claim and never invent objects", () => {
  const tables = new Set(contract.ALL_MIGRATION_TABLES);
  const indexes = new Set(contract.ALL_MIGRATION_INDEXES);
  let checked = 0;
  for (const [key, value] of Object.entries(contract)) {
    if (!Array.isArray(value)) continue;
    if (/^(AUDIT|STAGING|MIGRATION|ALL)_/.test(key)) continue;
    if (key.endsWith("_TABLES")) {
      for (const name of value) assert.ok(tables.has(name), key + " -> " + name);
      checked += 1;
    } else if (key.endsWith("_INDEXES")) {
      for (const name of value) assert.ok(indexes.has(name), key + " -> " + name);
      checked += 1;
    }
  }
  assert.ok(checked >= 50, "rollback groups checked: " + checked);
  assert.deepEqual([...contract.P1_TABLES].sort(), [...new Set([
    ...contract.MIGRATION_OBJECTS["0008_ax_capability_registry.sql"].tables,
    ...contract.MIGRATION_OBJECTS["0009_ax_fulfillment_treasury.sql"].tables
  ])].sort());
});

test("staging-migrate MIGRATION_CREATES matches the contract for every listed migration", () => {
  for (const [file, created] of Object.entries(contract.STAGING_MIGRATION_CREATES)) {
    const expected = contract.MIGRATION_OBJECTS[file];
    assert.ok(expected, "migration exists: " + file);
    assert.deepEqual([...created.tables].sort(), [...expected.tables].sort(), file + " tables");
    assert.deepEqual([...created.indexes].sort(), [...expected.indexes].sort(), file + " indexes");
  }
});

test("verification harnesses import the central schema contract instead of duplicating lists", async () => {
  for (const name of [
    "staging-migrate.mjs",
    "d1-staging-verify.mjs",
    "migration-check.mjs",
    "migration-rollback-check.mjs",
    "staging-readonly-audit.mjs"
  ]) {
    const source = await readFile(path.join(ROOT, "scripts", name), "utf8");
    assert.match(source, /from "\.\/schema-contract\.mjs"/, name + " must import schema-contract.mjs");
  }
});
