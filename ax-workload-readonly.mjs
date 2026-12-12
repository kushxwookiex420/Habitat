/**
 * The first genuinely useful, non-consequential Habitat workload.
 *
 * It produces a deterministic repository health report by reading a fixed set of files inside the
 * repository. It performs no network request, runs no command, writes nothing, spends nothing and
 * has no external actions. The adapter is registered as `workload.repo_health` and is therefore
 * subject to the same read-only adapter policy as `repo.inspect`.
 *
 * Design rules:
 *  - Input is validated against a closed schema. An unknown field is refused, not ignored, so a task
 *    cannot smuggle a path or an option in.
 *  - Every path the adapter reads is a fixed constant from an internal allowlist, resolved with
 *    realpath and re-checked against the shared prefix allowlist. A task cannot choose a path at all.
 *  - Findings are evidence and decisions, never blockers: a report that finds something wrong is a
 *    successful report. Blockers are reserved for invalid input and an unreadable root.
 *  - Evidence contains no timestamps and no absolute paths, so the same repository produces the same
 *    evidence.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const REPO_HEALTH_ADAPTER = "workload.repo_health";
export const REPO_HEALTH_WORKLOAD_KIND = "workflow_tracking";
export const REPO_HEALTH_DEFAULT_IDEMPOTENCY_KEY = "workload.repo_health:v1";
export const REPO_HEALTH_MAX_EVIDENCE = 24;

export const DEFAULT_PREFIXES = Object.freeze([
  "src",
  "tests",
  "docs",
  "scripts",
  "app/src",
  "*.mjs",
  "README.md",
  "package.json"
]);

/** The closed input schema. `checks` selects a subset; nothing else is accepted. */
export const REPO_HEALTH_INPUT_FIELDS = Object.freeze(["checks", "maxEntries"]);

export const REPO_HEALTH_CHECKS = Object.freeze([
  "package_scripts",
  "required_docs",
  "control_modules",
  "recovery_modules",
  "tick_entrypoint"
]);

const MAX_FILE_BYTES = 64 * 1024;
const MAX_ENTRIES_CEILING = 200;
const CHECK_TIMEOUT_MS = 10_000;

const CHECK_SPECS = Object.freeze({
  package_scripts: Object.freeze({
    kind: "json_requires",
    file: "package.json",
    requires: Object.freeze([
      ["scripts", "check"],
      ["scripts", "test"],
      ["scripts", "migrations:check"],
      ["scripts", "migrations:rollback"],
      ["scripts", "tick"]
    ])
  }),
  required_docs: Object.freeze({
    kind: "files",
    files: Object.freeze([
      "docs/OPERATIONS_ARCHITECTURE.md",
      "docs/OPERATIONS_RUNBOOK.md",
      "docs/COCKPIT_GUIDE.md"
    ])
  }),
  control_modules: Object.freeze({
    kind: "files",
    files: Object.freeze([
      "ax-execution-controls.mjs",
      "ax-bounded-scheduler.mjs",
      "ax-control-routes.mjs"
    ])
  }),
  recovery_modules: Object.freeze({
    kind: "files",
    files: Object.freeze([
      "ax-tick-run-repository.mjs",
      "ax-checkpoint-d1.mjs"
    ])
  }),
  tick_entrypoint: Object.freeze({
    kind: "files",
    files: Object.freeze(["scripts/nexus-tick.mjs"])
  })
});

function clean(value, max = 300) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeRel(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function within(prefixes, rel) {
  return prefixes.some(prefix => prefix === "*.mjs"
    ? /^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/.test(rel)
    : rel === prefix || rel.startsWith(prefix + "/"));
}

/**
 * Validate a `workload.repo_health` task input. Unknown fields are refused so a task cannot add an
 * option this adapter did not define.
 */
export function validateRepoHealthInput(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "input_invalid", problems: ["input must be an object"] };
  }
  const unknown = Object.keys(input).filter(key => !REPO_HEALTH_INPUT_FIELDS.includes(key));
  if (unknown.length) {
    return { ok: false, code: "input_unknown_field", problems: unknown.map(key => "unknown field: " + key) };
  }
  const rawChecks = input.checks === undefined ? [...REPO_HEALTH_CHECKS] : input.checks;
  if (!Array.isArray(rawChecks) || rawChecks.length === 0 || rawChecks.length > REPO_HEALTH_CHECKS.length) {
    return { ok: false, code: "input_checks_invalid", problems: ["checks must be a non-empty subset of the known checks"] };
  }
  const checks = [];
  for (const name of rawChecks) {
    if (typeof name !== "string" || !REPO_HEALTH_CHECKS.includes(name)) {
      return { ok: false, code: "input_check_unknown", problems: ["unknown check: " + clean(name, 60)] };
    }
    if (!checks.includes(name)) checks.push(name);
  }
  const maxEntries = input.maxEntries === undefined ? REPO_HEALTH_MAX_EVIDENCE : input.maxEntries;
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ENTRIES_CEILING) {
    return { ok: false, code: "input_max_entries_invalid", problems: ["maxEntries must be an integer between 1 and " + MAX_ENTRIES_CEILING] };
  }
  return { ok: true, code: null, problems: [], checks, maxEntries };
}

function readPath(object, keys) {
  let cursor = object;
  for (const key of keys) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

/**
 * Build the adapter map. Same contract as the other read-only adapters:
 * `async (task, { signal }) => ({ ok, summary, decisions, evidence, blockers })`.
 */
export function createRepoHealthAdapter({
  rootDir,
  allowedPrefixes = DEFAULT_PREFIXES,
  maxEntries = REPO_HEALTH_MAX_EVIDENCE,
  timeoutMs = CHECK_TIMEOUT_MS
} = {}) {
  if (typeof rootDir !== "string" || !rootDir.trim()) {
    throw new Error("The repository health workload needs a rootDir.");
  }
  const root = path.resolve(rootDir);
  const prefixes = (Array.isArray(allowedPrefixes) ? allowedPrefixes : DEFAULT_PREFIXES).map(normalizeRel).filter(Boolean);
  const evidenceCeiling = Math.max(1, Math.min(MAX_ENTRIES_CEILING, Number(maxEntries) || REPO_HEALTH_MAX_EVIDENCE));

  /** Resolve a constant relative path, refusing anything outside root or outside the allowlist. */
  async function safePath(relInput) {
    const rel = normalizeRel(relInput);
    if (!rel || path.isAbsolute(rel) || rel.split("/").includes("..")) return null;
    if (!within(prefixes, rel)) return null;
    let realRoot;
    try {
      realRoot = await realpath(root);
    } catch {
      return null;
    }
    let real;
    try {
      real = await realpath(path.resolve(realRoot, rel));
    } catch {
      return null;
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    const realRel = normalizeRel(path.relative(realRoot, real).split(path.sep).join("/"));
    if (!within(prefixes, realRel)) return null;
    return { rel: realRel, real };
  }

  async function exists(rel) {
    try {
      const resolved = await safePath(rel);
      if (!resolved) return "missing";
      const info = await stat(resolved.real);
      return info.isFile() ? "file" : info.isDirectory() ? "dir" : "other";
    } catch {
      return "missing";
    }
  }

  async function readBoundedJson(rel) {
    const resolved = await safePath(rel);
    if (!resolved) return { ok: false, code: "path_refused" };
    try {
      const info = await stat(resolved.real);
      if (!info.isFile()) return { ok: false, code: "not_a_file" };
      if (info.size > MAX_FILE_BYTES) return { ok: false, code: "too_large" };
      const text = await readFile(resolved.real, "utf8");
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, code: "unreadable" };
    }
  }

  async function runCheck(name) {
    const spec = CHECK_SPECS[name];
    if (!spec) return { ok: false, evidence: "check:unknown:" + name, detail: "unknown check" };
    if (spec.kind === "files") {
      const missing = [];
      for (const file of spec.files) {
        if ((await exists(file)) !== "file") missing.push(file);
      }
      return missing.length
        ? { ok: false, evidence: "check:missing:" + name + ":" + missing[0], detail: missing.join(","), missing }
        : { ok: true, evidence: "check:ok:" + name, detail: null };
    }
    if (spec.kind === "json_requires") {
      const parsed = await readBoundedJson(spec.file);
      if (parsed.ok === false) return { ok: false, evidence: "check:unreadable:" + name + ":" + parsed.code, detail: spec.file };
      const missing = spec.requires
        .filter(([section, key]) => typeof readPath(parsed.value, [section, key]) !== "string")
        .map(([section, key]) => section + "." + key);
      return missing.length
        ? { ok: false, evidence: "check:missing:" + name + ":" + missing[0], detail: missing.join(","), missing }
        : { ok: true, evidence: "check:ok:" + name, detail: null };
    }
    return { ok: false, evidence: "check:unknown:" + name, detail: "unsupported check kind" };
  }

  const adapter = async function repoHealthAdapter(task = {}, context = {}) {
    if (context?.signal?.aborted) {
      return { ok: false, error: "aborted before start", blockers: ["aborted"] };
    }
    const validation = validateRepoHealthInput(task?.input ?? {});
    if (!validation.ok) {
      return { ok: false, error: "invalid input: " + validation.code + " (" + validation.problems.join("; ") + ")", blockers: [validation.code] };
    }
    const selected = validation.checks;
    // The mount ceiling and the task's own ceiling both apply; the tighter one wins.
    const ceiling = Math.min(evidenceCeiling, validation.maxEntries);
    const evidence = [];
    const decisions = [];
    let passed = 0;
    let failed = 0;
    for (const name of selected) {
      if (context?.signal?.aborted) {
        return { ok: false, error: "aborted while reading the repository", blockers: ["aborted"] };
      }
      let result;
      try {
        result = await Promise.race([
          runCheck(name),
          new Promise((_, reject) => setTimeout(() => reject(new Error("check timed out")), timeoutMs))
        ]);
      } catch (error) {
        result = { ok: false, evidence: "check:timeout:" + name, detail: String(error?.message || error) };
      }
      if (evidence.length < ceiling) evidence.push(result.evidence);
      if (result.ok) passed += 1;
      else {
        failed += 1;
        if (decisions.length < 10) decisions.push("review:" + name + (result.detail ? ":" + result.detail : ""));
      }
    }
    const summary = "Repository health: " + passed + "/" + selected.length + " checks passed (read-only report, no external action).";
    return {
      ok: true,
      summary,
      decisions,
      evidence,
      blockers: []
    };
  };

  return Object.freeze({ [REPO_HEALTH_ADAPTER]: adapter });
}

/**
 * A workload definition that validates with the existing workload contract: kind workflow_tracking,
 * read_only, an allowlisted adapter, and estimate-only economics with zero cost.
 */
export function repoHealthWorkload({ idempotencyKey = REPO_HEALTH_DEFAULT_IDEMPOTENCY_KEY, checks = null } = {}) {
  const inputs = { worked: "repository", mode: "read_only" };
  const workload = {
    kind: REPO_HEALTH_WORKLOAD_KIND,
    objective: "Produce a deterministic read-only repository health report with verifiable evidence.",
    inputs,
    adapter: REPO_HEALTH_ADAPTER,
    role: "ax",
    riskClass: "read_only",
    externalActions: [],
    requiredEvidence: ["check:ok:", "check:missing:", "check:unreadable:"],
    notes: "Reads a fixed set of repository files; no network, no shell, no writes, no paid services.",
    missionId: null,
    idempotencyKey,
    economics: {
      estimate: true,
      basis: "estimate",
      currency: "USD",
      expectedRevenueMinor: 0,
      expectedCostMinor: 0,
      marginMinor: 0,
      marginPercent: 0,
      assumptions: ["uses only the existing free staging infrastructure", "no paid API or third-party service"]
    }
  };
  if (Array.isArray(checks) && checks.length) workload.notes = workload.notes + " checks=" + checks.join(",");
  return Object.freeze(workload);
}

/**
 * The exact body `POST /ax/command/tasks` accepts. Deterministic idempotency key means a duplicate
 * submission replays the existing task instead of creating a second one.
 */
export function repoHealthTask({ idempotencyKey = REPO_HEALTH_DEFAULT_IDEMPOTENCY_KEY, priority = 0 } = {}) {
  return {
    objective: "Produce a deterministic read-only repository health report with verifiable evidence.",
    role: "ax",
    adapter: REPO_HEALTH_ADAPTER,
    input: {},
    idempotencyKey,
    priority
  };
}
