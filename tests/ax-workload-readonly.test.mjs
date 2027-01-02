import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createRepoHealthAdapter,
  repoHealthWorkload,
  repoHealthTask,
  validateRepoHealthInput,
  REPO_HEALTH_ADAPTER,
  REPO_HEALTH_DEFAULT_IDEMPOTENCY_KEY,
  REPO_HEALTH_CHECKS
} from "../ax-workload-readonly.mjs";
import {
  buildReadOnlyNexusAdapters,
  READ_ONLY_ADAPTER_NAMES,
  READ_ONLY_ADAPTER_PREFIXES,
  READ_ONLY_ADAPTER_SPECS
} from "../nexus-adapter-registration.mjs";
import { assertReadOnlyAdapters } from "../nexus-runtime.mjs";
import { validateWorkload, requiresApproval } from "../ax-workloads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const adapter = createRepoHealthAdapter({ rootDir: root })[REPO_HEALTH_ADAPTER];

/**
 * The workload runs against the real repository and is deterministic. It has no network, no shell
 * and no external action; a finding is reported as evidence, never as a blocker.
 */

test("reports the real repository with evidence and no blockers", async () => {
  const result = await adapter({ input: {} }, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.evidence.length, REPO_HEALTH_CHECKS.length);
  assert.ok(result.evidence.every(line => line.startsWith("check:ok:")), JSON.stringify(result.evidence));
  assert.match(result.summary, /5\/5 checks passed/);
});

test("is deterministic: the same repository produces the same evidence", async () => {
  const first = await adapter({ input: {} }, {});
  const second = await adapter({ input: {} }, {});
  assert.deepEqual(first.evidence, second.evidence);
  assert.equal(first.summary, second.summary);
  assert.deepEqual(first.decisions, second.decisions);
});

test("performs no network request", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network must not be used"); };
  try {
    const result = await adapter({ input: {} }, {});
    assert.equal(result.ok, true);
  } finally {
    globalThis.fetch = original;
  }
});

test("refuses unknown input fields, including path-like ones", async () => {
  const unknown = validateRepoHealthInput({ path: "../../etc/passwd" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "input_unknown_field");

  const result = await adapter({ input: { path: "/etc/passwd" } }, {});
  assert.equal(result.ok, false);
  assert.deepEqual(result.blockers, ["input_unknown_field"]);
  assert.match(result.error, /invalid input/);
});

test("refuses an unknown check and an out-of-range evidence ceiling", () => {
  assert.equal(validateRepoHealthInput({ checks: ["not_a_check"] }).code, "input_check_unknown");
  assert.equal(validateRepoHealthInput({ maxEntries: 0 }).code, "input_max_entries_invalid");
  assert.equal(validateRepoHealthInput({ maxEntries: 10_000 }).code, "input_max_entries_invalid");
  assert.equal(validateRepoHealthInput({ checks: [] }).code, "input_checks_invalid");
});

test("confines every read to the prefix allowlist it was mounted with", async () => {
  const narrow = createRepoHealthAdapter({ rootDir: root, allowedPrefixes: ["docs"] })[REPO_HEALTH_ADAPTER];
  const result = await narrow({ input: {} }, {});
  assert.equal(result.ok, true);
  assert.ok(result.evidence.some(line => line === "check:ok:required_docs"), "docs are readable");
  // package.json and root .mjs files are outside this mount's allowlist and are refused, not read.
  assert.ok(result.evidence.some(line => line.startsWith("check:unreadable:package_scripts:path_refused")));
  assert.ok(result.evidence.some(line => line.startsWith("check:missing:control_modules:")));
  assert.ok(result.decisions.every(item => item.startsWith("review:")));
});

test("bounds the evidence it returns", async () => {
  const result = await adapter({ input: { maxEntries: 2 } }, {});
  assert.equal(result.evidence.length, 2);
  assert.match(result.summary, /checks passed/);
});

test("is registered as a read-only adapter and passes the worker policy", () => {
  assert.ok(READ_ONLY_ADAPTER_NAMES.includes(REPO_HEALTH_ADAPTER));
  assert.ok(READ_ONLY_ADAPTER_SPECS[REPO_HEALTH_ADAPTER]);
  const map = buildReadOnlyNexusAdapters({
    rootDir: root,
    allowedPrefixes: READ_ONLY_ADAPTER_PREFIXES,
    taskRepository: { get: async () => null },
    d1Query: async () => [{ results: [] }]
  });
  assert.equal(typeof map[REPO_HEALTH_ADAPTER], "function");
  assert.doesNotThrow(() => assertReadOnlyAdapters(map));
  // Every declared adapter is actually constructed: a name without a function would fail the mount.
  for (const name of READ_ONLY_ADAPTER_NAMES) assert.equal(typeof map[name], "function", name);
});

test("the workload definition validates with the existing workload contract", () => {
  const workload = repoHealthWorkload();
  const validated = validateWorkload(workload);
  assert.equal(validated.ok, true, JSON.stringify(validated.problems));
  assert.equal(validated.workload.riskClass, "read_only");
  assert.deepEqual(validated.workload.externalActions, []);
  assert.equal(requiresApproval(validated.workload), false);
  assert.equal(validated.workload.economics.estimate, true);
  assert.equal(validated.workload.economics.expectedCostMinor, 0);
});

test("the task body matches the command API and its idempotency key is stable", () => {
  const body = repoHealthTask();
  assert.deepEqual(
    Object.keys(body).sort(),
    ["adapter", "idempotencyKey", "input", "objective", "priority", "role"]
  );
  assert.equal(body.adapter, REPO_HEALTH_ADAPTER);
  assert.equal(body.idempotencyKey, REPO_HEALTH_DEFAULT_IDEMPOTENCY_KEY);
  assert.equal(repoHealthTask().idempotencyKey, body.idempotencyKey);
  assert.equal(repoHealthTask({ idempotencyKey: "workload.repo_health:custom" }).idempotencyKey, "workload.repo_health:custom");
});

test("a pre-aborted signal stops before reading anything", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await adapter({ input: {} }, { signal: controller.signal });
  assert.equal(result.ok, false);
  assert.deepEqual(result.blockers, ["aborted"]);
});
