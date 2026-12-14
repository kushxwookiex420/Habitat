/**
 * Mission 128 — constructor-contract coverage for the recovery service.
 *
 * Mission 127 found that the existing parity comparison covers the service body and the storage
 * body, but not the service constructor prologue. That prologue is where production decides which
 * dependencies it builds itself and which inputs it refuses. It is the boundary that stops a
 * caller from installing a storage, a CI verifier, an owner verifier, a nonce store or a clock.
 *
 * This file covers:
 *   1. the production contract: accepted inputs, rejected inputs, trusted clock, own composition;
 *   2. the test adapter contract: required storage, required CI verifier, caller clock, no owner
 *      verification, no process composition, no default storage path;
 *   3. the production/test separation between the two, stated as explicit assertions;
 *   4. mutation controls that run the same checks against disposable copies, so removing or
 *      weakening a protected guard fails here.
 *
 * The constructor prologue is no longer duplicated code. Production composes; the adapter injects.
 * There is therefore no byte-for-byte prologue parity to assert, and this file does not pretend
 * there is. The duplicated implementations that do remain are covered by
 * `ax-task-recovery-helper-parity.test.mjs` (helpers), M124-PARITY-01 (service body) and
 * M111-PARITY-01 (storage body).
 *
 * Mission 128 does not change production behavior. `ax-task-recovery.mjs` is unmodified.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as production from "../ax-task-recovery.mjs";
import * as adapter from "./support/recovery-service.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PRODUCTION = readFileSync(join(ROOT, "ax-task-recovery.mjs"), "utf8");
const FIXTURE = readFileSync(join(ROOT, "tests/support/recovery-service.mjs"), "utf8");

const CONSTRUCTOR_START = "export function createTaskRecoveryService(";
const CONSTRUCTOR_END = "  const iso = (ms) => new Date(ms).toISOString();";

function prologueOf(source, label) {
  const start = source.indexOf(CONSTRUCTOR_START);
  assert.notEqual(start, -1, label + " constructor is missing");
  const end = source.indexOf(CONSTRUCTOR_END, start);
  assert.notEqual(end, -1, label + " constructor prologue end is missing");
  return source.slice(start, end);
}

/**
 * Check the two constructor prologues. Each failure carries a stable code so the mutation
 * controls below can assert the exact reason instead of "something failed".
 */
function constructorReport(productionSource, fixtureSource) {
  const productionPrologue = prologueOf(productionSource, "production");
  const fixturePrologue = prologueOf(fixtureSource, "fixture");
  const failures = [];
  const fail = (code, detail) => failures.push({ code, detail });
  const require = (source, text, code, detail) => {
    if (!source.includes(text)) fail(code, detail);
  };
  const forbid = (source, text, code, detail) => {
    if (source.includes(text)) fail(code, detail);
  };

  // ── Production: one options object, six own-property guards, trusted clock ────────────────────
  require(productionPrologue, "if (!options || typeof options !== \"object\") throw new Error(\"task recovery needs an options object\");",
    "production-options-guard", "production no longer rejects a non-object options value");
  require(productionPrologue, "Object.prototype.hasOwnProperty.call(options, \"storage\")",
    "production-storage-guard", "production no longer rejects an own `storage` option");
  require(productionPrologue, "task recovery does not accept caller-provided storage",
    "production-storage-guard", "the caller-provided-storage message changed");
  require(productionPrologue, "Object.prototype.hasOwnProperty.call(options, \"ciVerifier\")",
    "production-ci-guard", "production no longer rejects an own `ciVerifier` option");
  require(productionPrologue, "task recovery does not accept a caller-provided CI verifier",
    "production-ci-guard", "the caller-provided CI verifier message changed");
  require(productionPrologue, "Object.prototype.hasOwnProperty.call(options, \"ownerVerifier\")",
    "production-authorization-guard", "production no longer rejects an own `ownerVerifier` option");
  require(productionPrologue, "Object.prototype.hasOwnProperty.call(options, \"nonceStore\")",
    "production-authorization-guard", "production no longer rejects an own `nonceStore` option");
  require(productionPrologue, "task recovery does not accept caller-provided authorization components",
    "production-authorization-guard", "the caller-provided authorization message changed");
  require(productionPrologue, "Object.prototype.hasOwnProperty.call(options, \"now\")",
    "production-clock-guard", "production no longer rejects an own `now` option");
  require(productionPrologue, "Object.prototype.hasOwnProperty.call(options, \"approvalTtlMs\")",
    "production-clock-guard", "production no longer rejects an own `approvalTtlMs` option");
  require(productionPrologue, "task recovery does not accept caller-provided time",
    "production-clock-guard", "the caller-provided time message changed");
  require(productionPrologue, "const { query } = options;",
    "production-query-guard", "production no longer reads only `query` from the options object");
  require(productionPrologue, "if (typeof query !== \"function\") throw new Error(\"task recovery needs a query function\");",
    "production-query-guard", "production no longer rejects a non-function query");
  require(productionPrologue, "const now = trustedNow;",
    "production-trusted-clock", "production no longer binds the trusted clock");
  forbid(productionPrologue, "options.now", "production-trusted-clock", "production reads a clock from the caller");
  forbid(productionPrologue, "options.approvalTtlMs", "production-trusted-clock", "production reads an approval lifetime from the caller");

  // ── Production: it builds storage, owner verifier, CI verifier and nonce store itself ─────────
  require(productionPrologue, "const storage = createD1TaskRecoveryStorage({ query });",
    "production-storage-composition", "production no longer builds its own storage from `query` alone");
  require(productionPrologue, "const ownerVerifier = ownerVerifierFromEnv({ now });",
    "production-owner-composition", "production no longer builds the owner verifier from its own clock");
  require(productionPrologue, "const ciVerifier = createGithubCiVerifier({",
    "production-ci-composition", "production no longer builds the CI verifier");
  require(productionPrologue, "process.env.HABITAT_GITHUB_REPO",
    "production-ci-composition", "production no longer reads the repository from process configuration");
  require(productionPrologue, "INSERT INTO habitat_ax_gateway_nonces (client_id, nonce, expires_at) VALUES (?, ?, ?)",
    "production-nonce-store", "production lost its durable nonce insertion");
  require(productionPrologue, "nonce_replayed",
    "production-nonce-store", "production lost its nonce replay mapping");

  // ── The adapter: one path, injected dependencies, no owner verification ────────────────────────
  require(fixturePrologue, "if (!storage) throw new Error(\"test recovery adapter requires storage\");",
    "fixture-storage-required", "the adapter no longer requires a caller-supplied storage");
  require(fixturePrologue, "if (typeof ciVerifier !== \"function\") throw new Error(\"test recovery adapter requires a CI verifier\");",
    "fixture-ci-required", "the adapter no longer requires a CI verifier function");
  const guard = fixturePrologue.indexOf("if (!storage) throw new Error(\"test recovery adapter requires storage\");");
  const singlePath = fixturePrologue.indexOf("const production = false;");
  if (singlePath === -1) fail("fixture-single-path", "the adapter lost its documented single-path flag");
  else if (guard === -1 || guard > singlePath) fail("fixture-single-path", "the storage guard no longer comes first");
  if (fixturePrologue.split("const production = false;").length - 1 !== 1) {
    fail("fixture-single-path", "the adapter single-path flag changed shape");
  }
  if (fixturePrologue.includes("const production = !storage")) {
    fail("fixture-single-path", "the adapter claims a reachable production path again");
  }
  forbid(fixturePrologue, "createD1TaskRecoveryStorage", "fixture-no-storage-factory",
    "the adapter builds or names a storage factory");
  forbid(fixturePrologue, "process.env", "fixture-no-composition", "the adapter reads process configuration");
  forbid(fixturePrologue, "ownerVerifierFromEnv(", "fixture-no-composition", "the adapter builds an owner verifier");
  forbid(fixturePrologue, "createGithubCiVerifier(", "fixture-no-composition", "the adapter builds a CI verifier");
  forbid(fixturePrologue, "hasOwnProperty", "fixture-no-own-property-rejection",
    "the adapter rejects an option by own-property check, which only production does");
  require(fixturePrologue, "if (!production) return { ok: true, keyId: undefined, nonce: undefined };",
    "fixture-no-owner-verification", "the adapter no longer skips owner verification");

  return { ok: failures.length === 0, failures, productionPrologue, fixturePrologue };
}

function mutatedFixture(mutate) {
  return mutate(FIXTURE);
}

const NOW = Date.parse("2026-12-12T20:15:30.192Z");

function pinnedTask() {
  return {
    delivery_id: adapter.RECOVERY_TASK_ID,
    state: "blocked",
    attempts: 1,
    lease_owner: null,
    lease_expires_at: null,
    mission_id: adapter.RECOVERY_MISSION_ID,
    kind: adapter.RECOVERY_TASK_KIND,
    directive: adapter.RECOVERY_DIRECTIVE,
    last_error: null
  };
}

function pinnedMission() {
  return {
    id: adapter.RECOVERY_MISSION_ID,
    status: "planned",
    record_json: JSON.stringify({ tasks: [{ id: "delivery", external: true, status: "pending" }] })
  };
}

/** A storage stub that records what the adapter injects and writes. */
function recordedStorage() {
  const calls = { reads: 0, inserted: [] };
  const storage = {
    async getTask() { calls.reads += 1; return pinnedTask(); },
    async getMission() { calls.reads += 1; return pinnedMission(); },
    async listActiveDeliveries() { calls.reads += 1; return []; },
    async getRecovery() { calls.reads += 1; return null; },
    async insertApproval(record) { calls.inserted.push(record); return { ok: true }; }
  };
  return { storage, calls };
}

test("M128-CON-01 production accepts one query function and exposes only approve and apply", async () => {
  const service = production.createTaskRecoveryService({ query: async () => [] });
  assert.deepEqual(Object.keys(service).sort(), ["apply", "approve"]);
  assert.equal(service.storage, undefined, "the production service leaks its storage");
  assert.equal(service.now, undefined, "the production service leaks its clock");
  assert.equal(typeof production.createD1TaskRecoveryStorage, "undefined",
    "production exports a storage constructor again");
});

test("M128-CON-02 production rejects every caller-supplied dependency, even when the value is undefined", () => {
  // An own property with an `undefined` value is still an attempt to install a dependency. A
  // truthiness test would miss it, so the guard is an own-property test and this test proves it.
  for (const key of ["storage", "ciVerifier", "ownerVerifier", "nonceStore"]) {
    const options = { query: async () => [] };
    options[key] = undefined;
    assert.throws(() => production.createTaskRecoveryService(options),
      /caller-provided/, "own `" + key + ": undefined` was accepted");
  }
  let queries = 0;
  assert.throws(() => production.createTaskRecoveryService({ query: async () => { queries += 1; }, storage: {} }),
    /does not accept caller-provided storage/);
  assert.equal(queries, 0, "a rejected construction called the query function");
});

test("M128-CON-03 production rejects caller-supplied time without reading the option", () => {
  for (const key of ["now", "approvalTtlMs"]) {
    const options = { query: async () => [] };
    options[key] = undefined;
    assert.throws(() => production.createTaskRecoveryService(options),
      /does not accept caller-provided time/, "own `" + key + ": undefined` was accepted");
  }
  let read = false;
  const options = { query: async () => [] };
  Object.defineProperty(options, "now", {
    enumerable: true,
    get() { read = true; return () => 0; }
  });
  assert.throws(() => production.createTaskRecoveryService(options), /does not accept caller-provided time/);
  assert.equal(read, false, "the constructor evaluated a caller-supplied clock getter");
});

test("M128-CON-04 production fails closed on malformed or unsupported construction input", () => {
  assert.throws(() => production.createTaskRecoveryService(null), /task recovery needs an options object/);
  assert.throws(() => production.createTaskRecoveryService("query"), /task recovery needs an options object/);
  assert.throws(() => production.createTaskRecoveryService(42), /task recovery needs an options object/);
  for (const query of [undefined, null, "query", 7, {}]) {
    assert.throws(() => production.createTaskRecoveryService({ query }), /task recovery needs a query function/,
      "a query of " + String(query) + " was accepted");
  }
  assert.throws(() => production.createTaskRecoveryService(), /task recovery needs a query function/);
});

test("M128-CON-05 the adapter requires a caller-supplied storage and has no default path", () => {
  assert.throws(() => adapter.createTaskRecoveryService(), /test recovery adapter requires storage/);
  assert.throws(() => adapter.createTaskRecoveryService({}), /test recovery adapter requires storage/);
  assert.throws(() => adapter.createTaskRecoveryService({ query: async () => [] }),
    /test recovery adapter requires storage/);
  assert.throws(() => adapter.createTaskRecoveryService({ ciVerifier: async () => ({}) }),
    /test recovery adapter requires storage/);
  assert.throws(() => adapter.createTaskRecoveryService({ storage: null, ciVerifier: async () => ({}) }),
    /test recovery adapter requires storage/);
});

test("M128-CON-06 the adapter requires a CI verifier function and rejects anything else", () => {
  for (const ciVerifier of [undefined, null, "verify", 7, {}]) {
    assert.throws(() => adapter.createTaskRecoveryService({ storage: {}, ciVerifier }),
      /test recovery adapter requires a CI verifier/,
      "a CI verifier of " + String(ciVerifier) + " was accepted");
  }
});

test("M128-CON-07 the adapter injects the storage and the caller clock, and verifies no owner", async () => {
  const { storage, calls } = recordedStorage();
  const service = adapter.createTaskRecoveryService({ storage, ciVerifier: async () => ({ ok: true }), now: () => NOW });
  // No attestation and no nonce store: the adapter must not verify an owner.
  const approved = await service.approve({ keyId: "owner-1", nonce: "n1", clientId: "gw-recovery" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(calls.reads, 4, "the adapter did not read the injected storage");
  assert.equal(calls.inserted.length, 1, "the adapter did not write the approval to the injected storage");
  const record = calls.inserted[0];
  assert.equal(record.approved_at, new Date(NOW).toISOString(), "the caller clock was not used");
  assert.equal(record.approval_expires_at, new Date(NOW + adapter.RECOVERY_APPROVAL_TTL_MS).toISOString(),
    "the approval lifetime is wrong");
  assert.equal(record.approved_key_id, "owner-1");
  assert.equal(approved.expiresAt, record.approval_expires_at);

  // A different injected clock moves the same decision, which proves the seam is the caller's.
  const moved = recordedStorage();
  const later = adapter.createTaskRecoveryService({ storage: moved.storage, ciVerifier: async () => ({ ok: true }), now: () => NOW + 60_000 });
  const second = await later.approve({ keyId: "owner-1", nonce: "n2", clientId: "gw-recovery" });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(moved.calls.inserted[0].approved_at, new Date(NOW + 60_000).toISOString(),
    "the second service ignored its caller clock");
});

test("M128-CON-08 production and the adapter have opposite, asserted storage and owner contracts", () => {
  // Production refuses an injected storage; the adapter requires one. Stating the opposition makes
  // an accidental move of the boundary visible: a change that lets production accept storage, or
  // lets the adapter build one, fails here as well as in the mutation controls.
  assert.throws(() => production.createTaskRecoveryService({ query: async () => [], storage: {} }),
    /does not accept caller-provided storage/);
  assert.throws(() => adapter.createTaskRecoveryService({ query: async () => [] }),
    /requires storage/);
  const report = constructorReport(PRODUCTION, FIXTURE);
  assert.deepEqual(report.failures, [], report.failures.map((item) => item.code + ": " + item.detail).join("\n"));
  assert.ok(report.productionPrologue.includes("ownerVerifierFromEnv({ now })"),
    "production does not build the owner verifier");
  assert.equal(report.fixturePrologue.includes("ownerVerifierFromEnv({ now })"), false,
    "the adapter builds the owner verifier");
});

test("M128-CON-09 the constructor checks are live: unmutated copies pass", () => {
  const report = constructorReport(PRODUCTION, FIXTURE);
  assert.equal(report.ok, true, report.failures.map((item) => item.code).join(","));
});

test("M128-CON-10 a weakened production constructor guard fails the check", () => {
  const mutations = [
    {
      code: "production-storage-guard",
      label: "storage guard removed",
      mutate: (source) => source.replace(
        "  if (Object.prototype.hasOwnProperty.call(options, \"storage\")) {\n    throw new Error(\"task recovery does not accept caller-provided storage\");\n  }\n",
        ""
      )
    },
    {
      code: "production-ci-guard",
      label: "CI verifier guard weakened to a truthiness test",
      mutate: (source) => source.replace(
        "Object.prototype.hasOwnProperty.call(options, \"ciVerifier\")",
        "options.ciVerifier"
      )
    },
    {
      code: "production-authorization-guard",
      label: "authorization guard removed",
      mutate: (source) => source.replace(
        "  if (Object.prototype.hasOwnProperty.call(options, \"ownerVerifier\") || Object.prototype.hasOwnProperty.call(options, \"nonceStore\")) {\n",
        "  if (false) {\n"
      )
    },
    {
      code: "production-clock-guard",
      label: "clock guard weakened to a truthiness test",
      mutate: (source) => source.replace(
        "Object.prototype.hasOwnProperty.call(options, \"now\")",
        "options.now"
      )
    },
    {
      code: "production-trusted-clock",
      label: "caller clock accepted when supplied",
      mutate: (source) => source.replace("const now = trustedNow;", "const now = options.now ?? trustedNow;")
    },
    {
      code: "production-storage-composition",
      label: "storage built with a caller clock",
      mutate: (source) => source.replace(
        "const storage = createD1TaskRecoveryStorage({ query });",
        "const storage = createD1TaskRecoveryStorage({ query, now });"
      )
    },
    {
      code: "production-owner-composition",
      label: "owner verifier composition removed",
      mutate: (source) => source.replace("const ownerVerifier = ownerVerifierFromEnv({ now });", "const ownerVerifier = null;")
    },
    {
      code: "production-nonce-store",
      label: "durable nonce insertion removed",
      mutate: (source) => source.replace(
        "INSERT INTO habitat_ax_gateway_nonces (client_id, nonce, expires_at) VALUES (?, ?, ?)",
        "SELECT 1"
      )
    }
  ];
  const dir = mkdtempSync(join(tmpdir(), "m128-constructor-" + process.pid + "-"));
  try {
    for (const mutation of mutations) {
      const text = mutation.mutate(PRODUCTION);
      assert.notEqual(text, PRODUCTION, "the mutation did not apply: " + mutation.label);
      const path = join(dir, "ax-task-recovery.mjs");
      writeFileSync(path, text);
      const report = constructorReport(readFileSync(path, "utf8"), FIXTURE);
      assert.equal(report.ok, false, "the check missed: " + mutation.label);
      assert.ok(report.failures.some((item) => item.code === mutation.code),
        mutation.label + " produced " + report.failures.map((item) => item.code).join(","));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M128-CON-11 a weakened adapter constructor guard fails the check", () => {
  const mutations = [
    {
      code: "fixture-storage-required",
      label: "required-storage guard removed",
      mutate: (source) => source.replace(
        "  if (!storage) throw new Error(\"test recovery adapter requires storage\");\n",
        ""
      )
    },
    {
      code: "fixture-ci-required",
      label: "required-CI-verifier guard removed",
      mutate: (source) => source.replace(
        "  if (typeof ciVerifier !== \"function\") throw new Error(\"test recovery adapter requires a CI verifier\");\n",
        ""
      )
    },
    {
      code: "fixture-single-path",
      label: "single-path flag replaced by a reachability claim",
      mutate: (source) => source.replace("const production = false;", "const production = !storage;")
    },
    {
      code: "fixture-no-storage-factory",
      label: "default storage construction restored",
      mutate: (source) => source.replace(
        "const production = false;",
        "const production = false;\n  if (production) storage = createD1TaskRecoveryStorage({ query, now });"
      )
    },
    {
      code: "fixture-no-composition",
      label: "process configuration read restored",
      mutate: (source) => source.replace(
        "const production = false;",
        "const production = false;\n  if (production) process.env.HABITAT_CI_WORKFLOWS;"
      )
    }
  ];
  const dir = mkdtempSync(join(tmpdir(), "m128-constructor-fixture-" + process.pid + "-"));
  try {
    for (const mutation of mutations) {
      const text = mutatedFixture(mutation.mutate);
      assert.notEqual(text, FIXTURE, "the mutation did not apply: " + mutation.label);
      const path = join(dir, "recovery-service.mjs");
      writeFileSync(path, text);
      const report = constructorReport(PRODUCTION, readFileSync(path, "utf8"));
      assert.equal(report.ok, false, "the check missed: " + mutation.label);
      assert.ok(report.failures.some((item) => item.code === mutation.code),
        mutation.label + " produced " + report.failures.map((item) => item.code).join(","));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
