/**
 * Registration for the read-only Nexus adapters.
 *
 * This module only builds the adapter map. It does not mount Nexus, start a worker, register a
 * route, read environment variables or perform any I/O. `device-command-bridge.mjs` calls it when
 * Nexus is enabled.
 *
 * Compatibility: `registerNexusRuntime({ adapters })` expects a plain object mapping adapter name
 * to `async (task) => ({ ok, summary, evidence?, error?, blockers? })`. createReadOnlyAdapters()
 * returns exactly that shape, so the returned map can be passed through unchanged.
 */

import { createReadOnlyAdapters } from "./nexus-adapters.mjs";
import { createRepoHealthAdapter, REPO_HEALTH_ADAPTER, REPO_HEALTH_CHECKS, REPO_HEALTH_INPUT_FIELDS } from "./ax-workload-readonly.mjs";
import { createUiAuditAdapter, UI_AUDIT_ADAPTER, UI_AUDIT_CHECKS, UI_AUDIT_INPUT_FIELDS } from "./ax-workload-ui-audit.mjs";
import { CONTAINED_ARTIFACT_ADAPTER, createContainedArtifactAdapter } from "./ax-artifact-adapter.mjs";

/**
 * Candidate mount set. `repo.test` is deliberately excluded until Ax accepts the namespace
 * isolation evidence; it stays available in nexus-adapters.mjs but is never registered here.
 */
export const READ_ONLY_ADAPTER_NAMES = Object.freeze([
  "repo.inspect",
  "task.inspect",
  "runtime.health",
  // The first useful workload: a deterministic, evidence-producing repository health report. It
  // reads a fixed set of files inside the repository and performs no external action.
  REPO_HEALTH_ADAPTER,
  // The second useful workload: an in-process audit of the real control-center page. It renders once
  // and inspects bytes; no browser, no network, no external action.
  UI_AUDIT_ADAPTER
]);
export const DISABLED_ADAPTER_NAMES = Object.freeze(["repo.test"]);

/**
 * Repository-relative prefixes the read-only adapters may read. Exported so the mounted runtime and
 * the one-shot tick use one allowlist instead of two copies that could drift.
 */
export const READ_ONLY_ADAPTER_PREFIXES = Object.freeze([
  "src",
  "tests",
  "docs",
  "scripts",
  "app/src",
  "*.mjs",
  "README.md",
  "package.json"
]);

/** Machine-readable contract for review and for the registration documentation. */
export const READ_ONLY_ADAPTER_SPECS = Object.freeze({
  "repo.inspect": Object.freeze({
    permissions: ["read:repo-files"],
    input: { path: "string — repository-relative, must resolve under an allowed prefix" },
    timeoutMs: "bounded by defaultTimeoutMs (default 120000, overridable at mount)",
    evidence: "repo.file:<path>#bytes=<start>-<end>@sha256:<hex> or repo.dir:<path>/@entries=<n>@sha256:<hex>"
  }),
  "repo.test": Object.freeze({
    enabled: false,
    note: "Not part of the candidate mount. Requires the Linux namespace sandbox and explicit approval.",
    permissions: ["exec:allowlisted"],
    input: { test: "string ≤ 80 chars — key of the host-provided allowlist" },
    timeoutMs: "per allowlist entry; defaultTimeoutMs when omitted (default 120000)",
    evidence: "test:<name>:exit=<code>:duration=<ms>:stdout_sha256:<hex>:stderr_sha256:<hex>@command=<cmd> <args>"
  }),
  "task.inspect": Object.freeze({
    permissions: ["read:tasks"],
    input: { taskId: "string; must equal the executing task id when supplied" },
    timeoutMs: "bounded by defaultTimeoutMs (default 120000, overridable at mount)",
    evidence: "task:<id>:status=<s>:attempts=<n>:owner=<id|none>:fence=<present|none>:lease=<iso|none>:history=<n>@observed=<iso>"
  }),
  "runtime.health": Object.freeze({
    permissions: ["read:health"],
    input: {},
    timeoutMs: "bounded by defaultTimeoutMs (default 120000, overridable at mount)",
    evidence: "runtime:workers=<n>:live=<n>:stale=<n>:stopped=<n>:working=<n>@observed=<iso>"
  }),
  [REPO_HEALTH_ADAPTER]: Object.freeze({
    permissions: ["read:repo-files"],
    input: {
      checks: "optional subset of " + REPO_HEALTH_CHECKS.join(","),
      maxEntries: "optional integer 1..200 (evidence ceiling)"
    },
    timeoutMs: "10s per check; the worker's adapter deadline still bounds the whole run",
    evidence: "check:ok:<name> | check:missing:<name>:<file> | check:unreadable:<name>:<code> | check:timeout:<name>",
    inputFields: REPO_HEALTH_INPUT_FIELDS,
    externalActions: "none; no network, no shell, no writes"
  }),
  [UI_AUDIT_ADAPTER]: Object.freeze({
    permissions: ["read:rendered-ui"],
    input: { maxFindings: "optional integer 1..20 (finding list ceiling)" },
    timeoutMs: "one in-process render; the worker's adapter deadline still bounds the whole run",
    evidence: "ui:pass:<check> | ui:fail:<check>",
    inputFields: UI_AUDIT_INPUT_FIELDS,
    checks: UI_AUDIT_CHECKS,
    externalActions: "none; no browser, no network, no shell, no writes"
  })
});

function assertOptions(options) {
  const missing = [];
  if (typeof options.rootDir !== "string" || !options.rootDir.trim()) missing.push("rootDir");
  if (!options.taskRepository || typeof options.taskRepository.get !== "function") missing.push("taskRepository.get");
  if (typeof options.d1Query !== "function") missing.push("d1Query");
  if (!options.allowedPrefixes || !Array.isArray(options.allowedPrefixes) || options.allowedPrefixes.length === 0) missing.push("allowedPrefixes");

  if (missing.length) {
    throw new Error("Nexus read-only adapter registration is incomplete: " + missing.join(", "));
  }
}

/**
 * Build the adapter map handed to registerNexusRuntime.
 *
 * @param {object} options
 * @param {string} options.rootDir            absolute repository root; symlinks resolve outside it are refused
 * @param {string[]} options.allowedPrefixes  allowlisted path prefixes, e.g. ["src", "tests", "package.json"]
 * @param {{get: Function}} options.taskRepository  the existing habitat_command_tasks repository
 * @param {Function} options.d1Query          query(sql, params) -> D1 HTTP result rows
 * @param {number} [options.maxFileBytes]     hard read limit; files above it are refused, never truncated
 *                                            (default and ceiling: 65536 bytes)
 */
export function buildReadOnlyNexusAdapters(options = {}) {
  assertOptions(options);
  const adapters = createReadOnlyAdapters({
    rootDir: options.rootDir,
    allowedPrefixes: options.allowedPrefixes,
    repository: options.taskRepository,
    query: options.d1Query,
    // No test adapter is registered: repo.test is excluded from the candidate mount.
    allowedTests: {},
    maxFileBytes: options.maxFileBytes
  });
  // The workload adapter builds its own map from the same root and the same prefix allowlist, so it
  // cannot read anything the other read-only adapters could not read.
  const workloadAdapters = createRepoHealthAdapter({
    rootDir: options.rootDir,
    allowedPrefixes: options.allowedPrefixes
  });
  // The UI audit renders the real page in-process; it needs no filesystem access and no browser.
  const uiAuditAdapters = createUiAuditAdapter({ version: options.uiVersion || "unknown" });
  const all = { ...adapters, ...workloadAdapters, ...uiAuditAdapters };
  const registered = READ_ONLY_ADAPTER_NAMES.map(name => [name, all[name]]);
  // The one adapter that produces an output, and only when a contained directory was configured.
  // Without it a task can still run, but it can only ever return evidence strings.
  if (options.artifactsDir) {
    Object.assign(all, createContainedArtifactAdapter({ artifactsDir: options.artifactsDir }));
    registered.push([CONTAINED_ARTIFACT_ADAPTER, all[CONTAINED_ARTIFACT_ADAPTER]]);
  }
  const missing = registered.filter(([, adapter]) => typeof adapter !== "function").map(([name]) => name);
  if (missing.length) {
    throw new Error("Read-only adapter registration is incomplete: " + missing.join(", "));
  }
  return Object.freeze(Object.fromEntries(registered));
}
