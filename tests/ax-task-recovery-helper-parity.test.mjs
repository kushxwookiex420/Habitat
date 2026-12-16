/**
 * Mission 126 added this guard. Mission 128 corrected two claims in it and removed the dead
 * duplicate it had pinned.
 *
 * `ax-recovery-fixture-parity.test.mjs` compares the storage body and the service body, but not the
 * duplicated module-level helpers that both copies of the recovery module declare (for example
 * `priorEvidenceFrom` and `validatePersistedRecoveryEvidence`). A production-only change to
 * `priorEvidenceFrom` passed both that suite and the full test suite.
 *
 * This file compares every duplicated top-level function declaration. Two narrowly defined seams
 * are allowed, and each is asserted: the production clock read `systemDateNow()` and the production
 * date parse `systemDateParse(`. The fixture uses `Date.now()` and `Date.parse` instead, because
 * production refuses a caller-supplied clock.
 *
 * Mission 127 found that Mission 126 had described a third storage factory copy in
 * `tests/support/recovery-service.mjs` as reachable. It was not: the adapter throws when `storage`
 * is omitted, so the branch that built the copy was dead. Mission 128 removed that copy and the
 * dead branch. The adapter now declares no storage factory, and M128-FIXTURE-01 proves the
 * required-storage contract and the absence of a default path.
 *
 * `tests/support/recovery-storage.mjs` is the one live storage mirror. M111-PARITY-01 compares its
 * body to production byte for byte outside the clock seam.
 *
 * The service constructors are not compared body to body. Production composes the storage, owner
 * verifier, CI verifier and clock from trusted process configuration and rejects every
 * caller-supplied dependency; the test adapter accepts a storage, a CI verifier and a clock from
 * the caller. `ax-recovery-constructor-contract.test.mjs` covers both contracts directly, with
 * mutation controls.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PRODUCTION_PATH = join(ROOT, "ax-task-recovery.mjs");
const FIXTURE_PATH = join(ROOT, "tests/support/recovery-service.mjs");
const LIVE_STORAGE_PATH = join(ROOT, "tests/support/recovery-storage.mjs");
const PRODUCTION = readFileSync(PRODUCTION_PATH, "utf8");
const FIXTURE = readFileSync(FIXTURE_PATH, "utf8");
const LIVE_STORAGE = readFileSync(LIVE_STORAGE_PATH, "utf8");

const digest = (value) => createHash("sha256").update(value, "utf8").digest("hex");

/** The only permitted helper seam: production clock read and production date parse. */
const SEAMS = [
  { label: "clock read", production: "systemDateNow()", fixture: "Date.now()" },
  { label: "date parse", production: "systemDateParse(", fixture: "Date.parse(" }
];

/**
 * Constructors, excluded from the helper-by-helper comparison because their inputs are not the
 * same. Production builds its dependencies; the adapter receives them. Their contracts are covered
 * by `ax-recovery-constructor-contract.test.mjs`, and the live storage body is covered by
 * M111-PARITY-01 in `ax-recovery-fixture-parity.test.mjs`.
 */
const CONSTRUCTORS = ["createTaskRecoveryService", "createD1TaskRecoveryStorage"];

/**
 * The one declaration production has and the adapter does not. It is not a gap in the guard: the
 * adapter has no storage factory at all, and the storage the tests import is the mirror that
 * M111-PARITY-01 compares to production. This list is asserted, so a new unmatched declaration
 * fails the test instead of hiding in the delta.
 */
const KNOWN_DECLARATION_DELTA = ["createD1TaskRecoveryStorage"];

/** Helpers whose drift could change authorization or evidence decisions. All are compared. */
const REQUIRED_HELPERS = [
  "priorEvidenceFrom",
  "validatePersistedRecoveryEvidence",
  "validateAppliedRow",
  "strictSnapshot",
  "validateApprovalIdentity",
  "validateCanonicalApproval",
  "checkPreconditions",
  "verifyRecoveryAttestation",
  "recoveryTimestampMs",
  "approvalExpiryMs",
  "approvalExpired",
  "archiveEvidenceDigest",
  "buildArchiveTombstone",
  "validateArchiveTombstone",
  "recoveryMarker",
  "refuse",
  "parseMission"
];

function closingBrace(source, open) {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Every top-level (column zero) function declaration, with its exact source text. */
function declarations(source) {
  const found = [];
  const pattern = /^(export )?(async )?function ([A-Za-z0-9_$]+)\s*\(/gm;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const start = match.index;
    const name = match[3];
    const paren = source.indexOf(") {", start + match[0].length - 1);
    assert.notEqual(paren, -1, "unterminated parameter list for " + name);
    const open = paren + 2;
    const close = closingBrace(source, open);
    assert.notEqual(close, -1, "unterminated body for " + name);
    found.push({ name, start, body: source.slice(start, close + 1) });
    pattern.lastIndex = close + 1;
  }
  return found;
}

function applySeams(body) {
  let output = body;
  for (const seam of SEAMS) output = output.split(seam.production).join(seam.fixture);
  return output;
}

function byName(list) {
  const map = new Map();
  const duplicates = [];
  for (const item of list) {
    if (map.has(item.name)) duplicates.push(item.name);
    map.set(item.name, item);
  }
  return { map, duplicates };
}

function helpersOnly(map) {
  return new Map([...map].filter(([name]) => !CONSTRUCTORS.includes(name)));
}

/**
 * Compare the duplicated helper layer. Returns a report instead of throwing so the mutation
 * controls below can assert the exact failure reason.
 */
function helperReport(productionSource, fixtureSource) {
  const productionAll = byName(declarations(productionSource));
  const fixtureAll = byName(declarations(fixtureSource));
  const production = helpersOnly(productionAll.map);
  const fixture = helpersOnly(fixtureAll.map);
  const failures = [];

  for (const name of productionAll.duplicates) failures.push("production declares helper " + name + " more than once");
  for (const name of fixtureAll.duplicates) failures.push("fixture declares helper " + name + " more than once");
  for (const name of production.keys()) {
    if (!fixture.has(name)) failures.push("fixture is missing helper " + name);
  }
  for (const name of fixture.keys()) {
    if (!production.has(name)) failures.push("fixture declares helper " + name + " that production does not declare");
  }
  for (const seam of SEAMS) {
    const uses = productionSource.split(seam.production).length - 1;
    if (uses < 1) failures.push("declared " + seam.label + " seam no longer applies in production");
  }

  const compared = [];
  for (const [name, item] of production) {
    const other = fixture.get(name);
    if (!other) continue;
    compared.push(name);
    const normalized = applySeams(item.body);
    if (normalized.includes("systemDate")) {
      failures.push("helper " + name + " still names a production clock primitive after the declared seams");
    } else if (normalized !== other.body) {
      failures.push("helper " + name + " differs from the fixture outside the declared clock seams");
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    compared: compared.sort(),
    productionNames: [...production.keys()].sort(),
    fixtureNames: [...fixture.keys()].sort(),
    production,
    fixture,
    productionAll,
    fixtureAll
  };
}

function compareFiles(productionPath, fixturePath) {
  return helperReport(readFileSync(productionPath, "utf8"), readFileSync(fixturePath, "utf8"));
}

function blockBetween(source, startText, endText) {
  const start = source.indexOf(startText);
  assert.notEqual(start, -1, startText + " is missing");
  const end = source.indexOf(endText, start);
  assert.notEqual(end, -1, endText + " is missing");
  return source.slice(start, end);
}

const TEMP_PREFIX = "m128-parity-" + process.pid + "-";

/** Write mutated copies to a temporary directory, compare them, then delete the directory. */
function mutationReport({ mutateProduction = null, mutateFixture = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  try {
    const productionText = mutateProduction ? mutateProduction(PRODUCTION) : PRODUCTION;
    const fixtureText = mutateFixture ? mutateFixture(FIXTURE) : FIXTURE;
    if (mutateProduction) assert.notEqual(productionText, PRODUCTION, "the production mutation did not apply");
    if (mutateFixture) assert.notEqual(fixtureText, FIXTURE, "the fixture mutation did not apply");
    const productionPath = join(dir, "ax-task-recovery.mjs");
    const fixturePath = join(dir, "recovery-service.mjs");
    writeFileSync(productionPath, productionText);
    writeFileSync(fixturePath, fixtureText);
    return { report: compareFiles(productionPath, fixturePath), dir };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function replaceExact(source, from, to, label) {
  assert.ok(source.includes(from), label + " anchor is missing");
  return source.split(from).join(to);
}

const PRIOR_EVIDENCE_PRESERVATION =
  "  return {\n" +
  "    priorEvidenceText: text,\n" +
  "    priorEvidenceSha256: text === null ? null : createHash(\"sha256\").update(text, \"utf8\").digest(\"hex\"),\n" +
  "    priorEvidenceBytes: text === null ? null : UTF8.encode(text).length\n" +
  "  };";
const PRIOR_EVIDENCE_LOST = "  return { priorEvidenceText: null, priorEvidenceSha256: null, priorEvidenceBytes: null };";

const OWNER_BINDING =
  "  const ledgerOwner = String(row.approved_key_id || \"\");\n" +
  "  if (!ledgerOwner || String(marker.approvedBy || \"\") !== ledgerOwner) {\n" +
  "    return refuse(\"recovery_evidence_owner_mismatch\");\n" +
  "  }";
const OWNER_BINDING_LOST = "  // owner binding removed by the mutation control\n";

const RUN_ID_CONSISTENCY =
  "  const runIds = Array.isArray(marker.runIds) ? marker.runIds.map((id) => String(id)) : null;\n" +
  "  if (!runIds) return refuse(\"recovery_evidence_inconsistent\");\n" +
  "  const strictIds = strict.runs.map((run) => String(run.id));\n" +
  "  if (runIds.length !== strictIds.length || new Set(runIds).size !== runIds.length || strictIds.some((id) => !runIds.includes(id))) {\n" +
  "    return refuse(\"recovery_evidence_inconsistent\");\n" +
  "  }";
const RUN_ID_CONSISTENCY_LOST = "  // run-id consistency removed by the mutation control\n";

const WORKFLOW_ALLOWLIST =
  "    if (!RECOVERY_ALLOWED_WORKFLOWS.includes(path)) return refuse(\"ci_workflow_not_allowed\");";
const WORKFLOW_ALLOWLIST_LOST = "    // workflow allowlist removed by the mutation control\n";

test("M126-F1-01 both copies declare the same helper inventory exactly once", () => {
  const report = helperReport(PRODUCTION, FIXTURE);
  assert.deepEqual(report.failures, [], report.failures.join("\n"));
  assert.deepEqual(report.fixtureNames, report.productionNames);
  assert.ok(report.productionNames.length >= 22, "the duplicated helper inventory unexpectedly shrank");
  assert.ok(report.compared.length >= 22, "the compared helper inventory unexpectedly shrank");
  for (const name of REQUIRED_HELPERS) {
    assert.ok(report.production.has(name), name + " is missing from production");
    assert.ok(report.fixture.has(name), name + " is missing from the fixture");
    assert.ok(report.compared.includes(name), name + " was not compared");
  }
  for (const name of CONSTRUCTORS) {
    assert.ok(report.productionAll.map.has(name), name + " is missing from production");
  }
  assert.ok(report.fixtureAll.map.has("createTaskRecoveryService"), "the adapter constructor is missing");
});

test("M126-F1-02 every duplicated helper body matches outside the declared clock seams", () => {
  const report = helperReport(PRODUCTION, FIXTURE);
  assert.deepEqual(report.failures, [], report.failures.join("\n"));
  // Prove the seam normalization is doing the work: without it, at least one helper body differs.
  const expired = report.production.get("approvalExpired").body;
  assert.notEqual(applySeams(expired), expired, "the clock seam did not change approvalExpired");
  assert.ok(expired.includes("systemDateNow()"), "approvalExpired no longer reads the production clock");
  const proof = report.production.get("validatePersistedRecoveryEvidence").body;
  assert.ok(proof.includes("recovery_evidence_owner_mismatch"), "the owner binding is missing from production");
  assert.ok(proof.includes("recovery_evidence_inconsistent"), "the run-id consistency check is missing from production");
  assert.ok(report.fixture.get("priorEvidenceFrom").body.includes("priorEvidenceSha256"));
});

test("M126-F1-03 production imports its composition modules and the adapter imports neither", () => {
  // Production composes the owner verifier and the CI verifier itself. The adapter receives both
  // from the caller, so it must not import either module and must not read process configuration.
  const productionImports = [
    "from \"./ax-owner-attestation.mjs\"",
    "from \"./ax-ci-verifier.mjs\""
  ];
  for (const path of productionImports) {
    assert.equal(PRODUCTION.split(path).length - 1, 1, path + " is not imported exactly once by production");
    assert.equal(FIXTURE.includes(path), false, "the adapter still imports " + path);
    assert.equal(FIXTURE.includes(path.replace("\"./", "\"../../")), false,
      "the adapter still imports " + path.replace("\"./", "\"../../"));
  }
  assert.equal(FIXTURE.includes("process.env"), false, "the adapter reads process configuration");
  const cryptoImport = "import { createHash, randomBytes } from \"node:crypto\";";
  assert.equal(PRODUCTION.split(cryptoImport).length - 1, 1, "production crypto import changed");
  assert.equal(FIXTURE.split(cryptoImport).length - 1, 1, "fixture crypto import changed");

  const productionConstants = blockBetween(PRODUCTION, "export const RECOVERY_TASK_ID", "const UTF8 = new TextEncoder();");
  const fixtureConstants = blockBetween(FIXTURE, "export const RECOVERY_TASK_ID", "const UTF8 = new TextEncoder();");
  assert.equal(productionConstants, fixtureConstants, "the shared recovery constants differ");
  assert.ok(productionConstants.includes("RECOVERY_EVIDENCE_MAX_BYTES = 262_144"), "the evidence ceiling is missing");
  assert.ok(productionConstants.includes("RECOVERY_APPROVAL_TTL_MS = 15 * 60_000"), "the approval TTL is missing");
});

test("M126-F1-04 the SQL timestamp helper block matches between production and the live storage mirror", () => {
  // Mission 128 moved this comparison to the mirror that tests actually import. The adapter no
  // longer carries storage SQL, so there is nothing dead to compare there.
  // The live mirror exports its constructor, so its block ends with the keyword `export`. Trailing
  // whitespace and that one keyword are the only allowed difference; the SQL text itself must
  // match exactly.
  const trimBlock = (text) => text.replace(/\s+$/, "").replace(/\s*export$/, "");
  const productionBlock = trimBlock(blockBetween(PRODUCTION, "const CANONICAL_TIMESTAMP_GLOB", "function createD1TaskRecoveryStorage("));
  const liveBlock = trimBlock(blockBetween(LIVE_STORAGE, "const CANONICAL_TIMESTAMP_GLOB", "function createD1TaskRecoveryStorage("));
  assert.equal(liveBlock, productionBlock, "the canonical timestamp SQL helpers differ");
  assert.ok(productionBlock.includes("julianday("), "the SQL instant comparison is missing");
  assert.ok(productionBlock.split("const ").length - 1 >= 4, "the timestamp helper block unexpectedly shrank");
  assert.equal(FIXTURE.includes("CANONICAL_TIMESTAMP_GLOB"), false, "the adapter still carries the storage SQL helpers");
});

test("M128-FIXTURE-01 the adapter declares no storage factory and no default storage path", () => {
  // Mission 127 proved the old third copy was unreachable: the adapter throws when `storage` is
  // omitted, so nothing could reach the branch that built it. Mission 128 removed the copy and the
  // branch. These assertions would fail if either came back.
  assert.equal(FIXTURE.includes("createD1TaskRecoveryStorage"), false,
    "the adapter declares or calls a storage factory");
  const guard = FIXTURE.indexOf("if (!storage) throw new Error(\"test recovery adapter requires storage\");");
  const flag = FIXTURE.indexOf("const production = false;");
  assert.notEqual(guard, -1, "the required-storage guard is missing");
  assert.notEqual(flag, -1, "the documented single-path flag is missing");
  assert.ok(guard < flag, "the storage guard no longer comes before the single-path flag");
  assert.equal(FIXTURE.split("const production = false;").length - 1, 1, "the single-path flag changed shape");
  assert.equal(FIXTURE.split("const production = !storage").length - 1, 0, "the always-true reachability claim is back");
  assert.ok(LIVE_STORAGE.includes("finalizeReconciled"), "the live storage mirror lost reconciliation");
  assert.ok(readFileSync(join(ROOT, "tests/ax-recovery-fixture-parity.test.mjs"), "utf8").includes("M111-PARITY-01"),
    "the live storage parity test is missing");
});

test("M128-FIXTURE-02 production's storage constructor is the only unmatched declaration", () => {
  // Machine-readable statement of the one remaining asymmetry: production declares a storage
  // constructor, and the adapter does not. The live storage mirror is compared to production, so
  // this is a shape difference, not an untested copy. A new unmatched declaration fails here
  // instead of being absorbed by the guard.
  const report = helperReport(PRODUCTION, FIXTURE);
  assert.deepEqual(report.failures, [], report.failures.join("\n"));
  assert.ok(report.productionAll.map.has("createTaskRecoveryService"), "production lost the service constructor");
  assert.ok(report.fixtureAll.map.has("createTaskRecoveryService"), "the adapter lost the service constructor");
  const productionOnly = [...report.productionAll.map.keys()]
    .filter((name) => !report.fixtureAll.map.has(name)).sort();
  const fixtureOnly = [...report.fixtureAll.map.keys()]
    .filter((name) => !report.productionAll.map.has(name)).sort();
  assert.deepEqual(productionOnly, KNOWN_DECLARATION_DELTA, "an unexpected declaration is unmatched");
  assert.deepEqual(fixtureOnly, [], "the adapter declares a function production does not declare");
  // The unmatched name is a constructor, not a helper, so no helper is left uncovered.
  for (const name of KNOWN_DECLARATION_DELTA) {
    assert.ok(CONSTRUCTORS.includes(name), name + " is treated as a helper");
    assert.equal(report.compared.includes(name), false, name + " was compared as a helper");
  }
});

test("M126-F1-06 the guard passes on unmutated temporary copies and cleans up", () => {
  const { report, dir } = mutationReport();
  assert.equal(report.ok, true, report.failures.join("\n"));
  assert.equal(existsSync(dir), false, "the temporary directory was not removed");
  assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX)), [],
    "a temporary parity directory was left behind");
});

test("M126-F1-07 the guard detects a production helper that drops prior-evidence preservation", () => {
  const { report, dir } = mutationReport({
    mutateProduction: (source) => replaceExact(source, PRIOR_EVIDENCE_PRESERVATION, PRIOR_EVIDENCE_LOST, "prior evidence")
  });
  assert.equal(report.ok, false, "the guard missed the prior-evidence mutation");
  assert.ok(report.failures.some((line) => line.includes("priorEvidenceFrom")), report.failures.join("\n"));
  assert.equal(existsSync(dir), false, "the temporary directory was not removed");
});

test("M126-F1-08 the guard detects production evidence validation without the owner binding", () => {
  const { report, dir } = mutationReport({
    mutateProduction: (source) => replaceExact(source, OWNER_BINDING, OWNER_BINDING_LOST, "owner binding")
  });
  assert.equal(report.ok, false, "the guard missed the owner-binding mutation");
  assert.ok(report.failures.some((line) => line.includes("validatePersistedRecoveryEvidence")), report.failures.join("\n"));
  assert.equal(existsSync(dir), false, "the temporary directory was not removed");
});

test("M126-F1-09 the guard detects production evidence validation without run-id consistency", () => {
  const { report, dir } = mutationReport({
    mutateProduction: (source) => replaceExact(source, RUN_ID_CONSISTENCY, RUN_ID_CONSISTENCY_LOST, "run-id consistency")
  });
  assert.equal(report.ok, false, "the guard missed the run-id mutation");
  assert.ok(report.failures.some((line) => line.includes("validatePersistedRecoveryEvidence")), report.failures.join("\n"));
  assert.equal(existsSync(dir), false, "the temporary directory was not removed");
});

test("M126-F1-10 the guard detects a fixture-only evidence validation change", () => {
  const { report, dir } = mutationReport({
    mutateFixture: (source) => replaceExact(source, OWNER_BINDING, OWNER_BINDING_LOST, "fixture owner binding")
  });
  assert.equal(report.ok, false, "the guard missed the fixture owner-binding mutation");
  assert.ok(report.failures.some((line) => line.includes("validatePersistedRecoveryEvidence")), report.failures.join("\n"));
  assert.equal(existsSync(dir), false, "the temporary directory was not removed");
});

test("M126-F1-11 the guard detects a fixture-only CI workflow allowlist change", () => {
  const { report, dir } = mutationReport({
    mutateFixture: (source) => replaceExact(source, WORKFLOW_ALLOWLIST, WORKFLOW_ALLOWLIST_LOST, "fixture workflow allowlist")
  });
  assert.equal(report.ok, false, "the guard missed the fixture allowlist mutation");
  assert.ok(report.failures.some((line) => line.includes("strictSnapshot")), report.failures.join("\n"));
  assert.equal(existsSync(dir), false, "the temporary directory was not removed");
});

test("M126-F1-12 the guard detects a missing helper and a duplicated helper", () => {
  const missing = mutationReport({
    mutateFixture: (source) => {
      const start = source.indexOf("function priorEvidenceFrom(");
      assert.notEqual(start, -1, "priorEvidenceFrom is missing");
      const open = source.indexOf(") {", start) + 2;
      const close = closingBrace(source, open);
      assert.notEqual(close, -1, "priorEvidenceFrom is unterminated");
      return source.slice(0, start) + source.slice(close + 1);
    }
  });
  assert.equal(missing.report.ok, false, "the guard missed a missing helper");
  assert.ok(missing.report.failures.some((line) => line.includes("missing helper priorEvidenceFrom")), missing.report.failures.join("\n"));

  const duplicated = mutationReport({
    mutateFixture: (source) => source + "\n" + "function priorEvidenceFrom(value) {\n  return value;\n}\n"
  });
  assert.equal(duplicated.report.ok, false, "the guard missed a duplicated helper");
  assert.ok(duplicated.report.failures.some((line) => line.includes("priorEvidenceFrom") && line.includes("more than once")),
    duplicated.report.failures.join("\n"));
});
