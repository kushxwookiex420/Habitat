#!/usr/bin/env node
/**
 * Read-only staging task inventory (Mission 083).
 *
 * Purpose: answer "what is in the staging delivery queue right now, and what is the state of one
 * exact task" without claiming, starting, completing or recovering anything.
 *
 * Every request this script sends is a GET:
 *   1. GET /system/status                       (anonymous; deployed commit and status components)
 *   2. GET /ax/v1/tasks/<exact id>              (the one target task)
 *   3. GET /ax/v1/tasks?limit=100&offset=N …    (complete delivery inventory, snapshot A)
 *   4. the same inventory again                 (snapshot B, for a consistency check)
 *
 * Rules this file follows:
 *   - The only credential is HABITAT_STAGING_TASKS_TOKEN. No other token is read.
 *   - The destination is a constant. A caller cannot widen it.
 *   - A value that is not a 200 with a parseable JSON object is a stop, never a pass.
 *   - A task state must be a member of the exported TASK_STATES set. A missing, empty or unknown
 *     state stops the run for both inventory rows and the exact task read.
 *   - A full page at the page bound is a stop, because termination is then unproven.
 *   - The token is never printed, logged or written to the report.
 *   - "consistent" means two snapshots matched. It is not a completeness proof and it is not an
 *     isolation proof: two scheduled workers can change the queue while the reads run.
 *   - `components.tasks` in /system/status is the COMMAND-task ledger, not this delivery queue. This
 *     script never compares the two totals.
 *
 * Usage:
 *   HABITAT_STAGING_TASKS_TOKEN=… node scripts/staging-task-inventory.mjs \
 *     [--task-id tsk_…] [--out report.json] [--markdown report.md]
 *
 * Exit codes: 0 consistent, 1 inconsistent, 2 blocked.
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { TASK_STATES, TERMINAL_STATES } from "../ax-task-deliveries.mjs";

/** The only destination this script will call. */
export const STAGING_BASE_URL = "https://habitat-staging-e3ie.onrender.com";
/** The task this inventory was authorized for. Used only when no --task-id is supplied. */
export const PINNED_TASK_ID = "tsk_54cdfeb5-3bba-4f9a-ac52-0f971578c810";
export const TASK_ID_PATTERN = /^tsk_[A-Za-z0-9-]{8,64}$/;
export const PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 100;
export const MAX_PAGES = 20;
/** The status route can need more time than a task page; staging has answered in about 53 s cold. */
export const STATUS_TIMEOUT_MS = 90_000;
export const REQUEST_TIMEOUT_MS = 30_000;
/** 1 status + 1 target + two full inventories. 42 requests at the default bounds. */
export const MAX_REQUEST_COUNT = 2 + 2 * MAX_PAGES;
/** Actual supported delivery states, imported so this list cannot drift from the ledger module. */
export const SUPPORTED_TASK_STATES = Object.freeze(TASK_STATES.map((state) => String(state).toLowerCase()));
export const TERMINAL_TASK_STATES = Object.freeze(TERMINAL_STATES.map((state) => String(state).toLowerCase()));

const INVENTORY_ROW_FIELDS = Object.freeze([
  "delivery_id", "kind", "state", "attempts", "lease_owner", "lease_expires_at",
  "issue_number", "created_at", "updated_at"
]);
const TARGET_ROW_FIELDS = Object.freeze([...INVENTORY_ROW_FIELDS, "mission_id"]);
const SNAPSHOT_FIELDS = Object.freeze(["state", "attempts", "lease_owner", "lease_expires_at"]);

/** A stop condition: the run failed closed and made no claim. */
export class InventoryStop extends Error {
  constructor(code, detail = null) {
    super(code);
    this.name = "InventoryStop";
    this.code = code;
    this.detail = detail;
  }
}

function text(value) {
  return String(value ?? "").trim();
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function errorName(error) {
  return String(error?.name || "Error").slice(0, 40);
}

/**
 * Validate the target and the credential before any request. The base is fixed; an override that
 * differs from the constant is a refusal, not a new target.
 */
export function validateTarget({ base = STAGING_BASE_URL, token = "" } = {}) {
  const normalized = text(base).replace(/\/+$/, "");
  if (normalized !== STAGING_BASE_URL) {
    return { ok: false, code: "host_not_staging", detail: { expected: STAGING_BASE_URL } };
  }
  if (!text(token)) {
    return { ok: false, code: "tasks_token_missing", detail: { variable: "HABITAT_STAGING_TASKS_TOKEN" } };
  }
  return { ok: true, base: normalized, token: text(token) };
}

/** Resolve the exact task id. The pinned default is used only when the caller supplies none. */
export function resolveTaskId(value = "") {
  const supplied = text(value);
  if (!supplied) {
    return { ok: true, taskId: PINNED_TASK_ID, source: "pinned_default" };
  }
  if (!TASK_ID_PATTERN.test(supplied)) {
    return { ok: false, code: "task_id_invalid", detail: { pattern: TASK_ID_PATTERN.source } };
  }
  return { ok: true, taskId: supplied, source: "input" };
}

/**
 * Validate the pagination bounds. These are exported parameters, so validation lives here and not
 * only in the CLI. A rejected value is a block, never an empty "consistent" result.
 */
export function validateLimits({ pageSize = PAGE_SIZE, maxPages = MAX_PAGES } = {}) {
  const problems = [];
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    problems.push({ field: "pageSize", expected: "integer 1.." + MAX_PAGE_SIZE });
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) {
    problems.push({ field: "maxPages", expected: "integer 1.." + MAX_PAGES });
  }
  if (problems.length) {
    return {
      ok: false,
      code: "limits_invalid",
      detail: {
        problems,
        received: { pageSize: typeof pageSize === "number" ? pageSize : String(pageSize), maxPages: typeof maxPages === "number" ? maxPages : String(maxPages) }
      }
    };
  }
  return { ok: true, pageSize, maxPages };
}

/** Worst-case seconds for a complete run, used to prove the workflow timeout is large enough. */
export function worstCaseBudgetSeconds({
  maxPages = MAX_PAGES,
  statusTimeoutMs = STATUS_TIMEOUT_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS
} = {}) {
  const requests = 2 + 2 * maxPages;
  return Math.ceil((statusTimeoutMs + (requests - 1) * requestTimeoutMs) / 1000);
}

/** Exit code is a pure function of the result so it can be tested without spawning a process. */
export function exitCodeFor(result) {
  if (result === "consistent") return 0;
  if (result === "inconsistent") return 1;
  return 2;
}

/** One bounded GET. No body, no redirect following, no other method. */
async function requestJson(ctx, step, path, { auth = true, timeoutMs = ctx.requestTimeoutMs } = {}) {
  const at = new Date().toISOString();
  const started = Date.now();
  const headers = { accept: "application/json", "cache-control": "no-store" };
  if (auth) headers.authorization = "Bearer " + ctx.token;
  let response;
  try {
    response = await ctx.fetchImpl(ctx.base + path, {
      method: "GET",
      headers,
      redirect: "error",
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined
    });
  } catch (error) {
    ctx.requests.push({ step, path, at, ms: Date.now() - started, status: 0 });
    throw new InventoryStop("request_failed", { step, error: errorName(error) });
  }
  const status = Number(response?.status) || 0;
  ctx.requests.push({ step, path, at, ms: Date.now() - started, status });
  if (status === 401) throw new InventoryStop("tasks_token_rejected", { step, httpStatus: 401 });
  if (status === 403) throw new InventoryStop("tasks_token_scope_missing", { step, httpStatus: 403 });
  if (status !== 200) throw new InventoryStop("http_status_not_ok", { step, httpStatus: status });

  let raw;
  try {
    raw = await response.text();
  } catch {
    throw new InventoryStop("response_unreadable", { step });
  }
  let json;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    throw new InventoryStop("response_not_json", { step });
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new InventoryStop("response_shape_invalid", { step });
  }
  return json;
}

/** Normalize a state to the lowercase form the ledger uses. Null means unsupported. */
export function normalizeTaskState(value) {
  const normalized = text(value).toLowerCase();
  return SUPPORTED_TASK_STATES.includes(normalized) ? normalized : null;
}

/** Keep an invalid state readable in an error without copying an unbounded value. */
function stateValueForDetail(value) {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, 40);
}

/**
 * Reduce one delivery-list row. The list route does not select `mission_id`, so it is excluded here
 * and reported as unavailable rather than as a null value with an unknown meaning.
 */
export function summarizeInventoryRow(row) {
  const summary = {};
  for (const field of INVENTORY_ROW_FIELDS) {
    const value = row?.[field];
    summary[field] = value === undefined ? null : value;
  }
  summary.mission_id = null;
  summary.mission_id_available = false;
  return summary;
}

/** Reduce the exact task read, which does return mission_id from the deliveries table. */
export function summarizeTargetTask(row) {
  const summary = {};
  for (const field of TARGET_ROW_FIELDS) {
    const value = row?.[field];
    summary[field] = value === undefined ? null : value;
  }
  summary.mission_id_available = true;
  return summary;
}

/** Read the exact target task and prove the row identity matches the requested id. */
export async function readTargetTask(ctx, taskId) {
  let json;
  try {
    json = await requestJson(ctx, "target_task", "/ax/v1/tasks/" + encodeURIComponent(taskId));
  } catch (error) {
    if (error instanceof InventoryStop && error.code === "http_status_not_ok" && error.detail?.httpStatus === 404) {
      throw new InventoryStop("task_not_found", { step: "target_task", httpStatus: 404, taskId });
    }
    throw error;
  }
  const task = json.task && typeof json.task === "object" ? json.task : (typeof json.delivery_id === "string" ? json : null);
  if (!task) throw new InventoryStop("target_task_shape_invalid", { step: "target_task" });
  const returned = text(task.delivery_id || task.taskId || task.id);
  if (returned !== taskId) {
    throw new InventoryStop("target_task_mismatch", { requested: taskId, returned });
  }
  const state = normalizeTaskState(task.state);
  if (!state) {
    throw new InventoryStop("task_state_invalid", {
      step: "target_task", id: taskId, state: stateValueForDetail(task.state)
    });
  }
  return summarizeTargetTask({ ...task, delivery_id: returned, state });
}

/**
 * Read every page. A short page is the only termination signal the endpoint offers. A full page at
 * the page bound, a duplicate id, an unrecognized state or an unusable row stops the run.
 */
export async function readInventory(ctx, label) {
  const rows = [];
  const pages = [];
  const seen = new Set();
  let termination = null;
  for (let page = 0; page < ctx.maxPages; page += 1) {
    const offset = page * ctx.pageSize;
    const path = "/ax/v1/tasks?limit=" + ctx.pageSize + "&offset=" + offset;
    const json = await requestJson(ctx, label + "_page_" + page, path);
    if (!Array.isArray(json.tasks)) {
      throw new InventoryStop("inventory_shape_invalid", { step: label, offset });
    }
    pages.push({ offset, count: json.tasks.length });
    for (const row of json.tasks) {
      const id = text(row?.delivery_id);
      if (!id) throw new InventoryStop("task_row_shape_invalid", { step: label, offset });
      if (seen.has(id)) throw new InventoryStop("duplicate_task_id", { step: label, offset, id });
      const state = normalizeTaskState(row?.state);
      if (!state) {
        throw new InventoryStop("task_state_invalid", {
          step: label, offset, id, state: stateValueForDetail(row?.state)
        });
      }
      seen.add(id);
      rows.push({ ...summarizeInventoryRow({ ...row, state }), delivery_id: id });
    }
    if (json.tasks.length < ctx.pageSize) {
      termination = "short_page";
      break;
    }
    if (page === ctx.maxPages - 1) {
      throw new InventoryStop("page_bound_reached", { step: label, pages: ctx.maxPages, pageSize: ctx.pageSize });
    }
  }
  return { label, rows, pages, ids: rows.map((row) => row.delivery_id), termination };
}

/** Compare two snapshots by task id and by the state fields this report claims are stable. */
export function compareSnapshots(first, second) {
  const mapA = new Map(first.rows.map((row) => [row.delivery_id, row]));
  const mapB = new Map(second.rows.map((row) => [row.delivery_id, row]));
  const idsA = [...mapA.keys()].sort();
  const idsB = [...mapB.keys()].sort();
  const sameIdSet = idsA.length === idsB.length && idsA.every((id, index) => id === idsB[index]);
  const onlyInFirst = idsA.filter((id) => !mapB.has(id));
  const onlyInSecond = idsB.filter((id) => !mapA.has(id));
  const stateChanges = [];
  for (const id of idsA) {
    if (!mapB.has(id)) continue;
    const a = mapA.get(id);
    const b = mapB.get(id);
    const changed = SNAPSHOT_FIELDS.filter((field) => text(a[field]) !== text(b[field]));
    if (changed.length) {
      stateChanges.push({
        id,
        changed,
        first: Object.fromEntries(changed.map((field) => [field, a[field] ?? null])),
        second: Object.fromEntries(changed.map((field) => [field, b[field] ?? null]))
      });
    }
  }
  return {
    sameIdSet,
    sameStates: stateChanges.length === 0,
    countFirst: idsA.length,
    countSecond: idsB.length,
    onlyInFirst,
    onlyInSecond,
    stateChanges
  };
}

export function countByState(rows) {
  const counts = {};
  for (const row of rows) {
    const state = text(row.state) || "unknown";
    counts[state] = (counts[state] || 0) + 1;
  }
  return counts;
}

export function nonTerminalTasks(rows) {
  return rows.filter((row) => !TERMINAL_TASK_STATES.includes(text(row.state).toLowerCase()));
}

/**
 * Describe the /system/status components. `components.tasks` counts the COMMAND-task ledger
 * (habitat_command_tasks), while this inventory counts delivery rows (habitat_ax_task_deliveries).
 * They are different tables, so no match or contradiction is computed or claimed.
 */
export function describeStatus(statusJson, deliveryCount) {
  const components = statusJson?.components && typeof statusJson.components === "object" ? statusJson.components : {};
  const commandTasks = components.tasks && typeof components.tasks === "object" ? components.tasks : null;
  const missions = components.missions && typeof components.missions === "object" ? components.missions : null;
  const missionCounts = missions?.counts && typeof missions.counts === "object" ? missions.counts : null;
  const missionByStatus = missionCounts?.byStatus && typeof missionCounts.byStatus === "object" ? missionCounts.byStatus : null;
  return {
    commandTaskLedger: "habitat_command_tasks",
    deliveryInventoryLedger: "habitat_ax_task_deliveries",
    crossLedgerComparison: "not_applicable",
    crossLedgerNote: "components.tasks counts command tasks, not delivery rows. This report does not compare the two ledgers and does not treat one as evidence about the other.",
    commandTasksReadable: Boolean(commandTasks),
    commandTasksTotal: commandTasks ? (numberOrNull(commandTasks.total) ?? numberOrNull(commandTasks.count)) : null,
    commandTasksByState: commandTasks,
    deliveryInventoryCount: deliveryCount,
    missionsReadable: Boolean(missionCounts),
    missionsTotal: missionCounts ? numberOrNull(missionCounts.total) : null,
    missionsByStatus: missionByStatus,
    missionsBlocked: missionByStatus ? numberOrNull(missionByStatus.blocked) : null
  };
}

/** What the scheduled workers can do to this queue, read from their committed definitions. */
export function concurrencyFacts() {
  return {
    scheduledWorkers: [
      {
        workflow: ".github/workflows/habitat-task-worker.yml",
        trigger: "schedule */15 * * * *",
        mayMutateQueue: true
      },
      {
        workflow: ".github/workflows/habitat-agent-worker.yml",
        trigger: "schedule */15 * * * *, only when HABITAT_PROVIDER_EXECUTION_ENABLED is 'true'",
        mayMutateQueue: true
      }
    ],
    mutationRoutes: [
      "POST /ax/v1/tasks/claim-next",
      "POST /ax/v1/tasks/:id/claim-expected",
      "POST /ax/v1/tasks/:id/claim",
      "POST /ax/v1/tasks/:id/renew",
      "POST /ax/v1/tasks/:id/start",
      "POST /ax/v1/tasks/:id/progress",
      "POST /ax/v1/tasks/:id/complete"
    ],
    mayMutateQueue: true,
    preventsWorkerActivity: false,
    note: "Two scheduled workers can claim and change tasks while this inventory runs. The inventory does not lock, pause or prevent them. Identical snapshots are consistency evidence only; they do not prove the queue was frozen and do not prove isolation."
  };
}

function baseReport({ taskId, taskIdSource, limits }) {
  return {
    schemaVersion: 2,
    script: "staging-task-inventory",
    target: STAGING_BASE_URL,
    generatedAt: new Date().toISOString(),
    result: null,
    code: null,
    detail: null,
    completenessProven: false,
    isolationProven: false,
    requestedTaskId: taskId,
    requestedTaskIdSource: taskIdSource,
    deployedCommit: null,
    requests: [],
    targetTask: null,
    targetMembership: null,
    inventory: null,
    snapshots: null,
    nonTerminal: null,
    statusComparison: null,
    limits,
    concurrency: concurrencyFacts(),
    resultSemantics: "consistent means two snapshots matched. It is not a completeness proof and not an isolation proof.",
    certainty: "Two identical snapshots are consistency evidence, not proof that no concurrent write occurred."
  };
}

/**
 * Run the whole inventory. Injected dependencies make it testable with no network.
 * Returns a report whose `result` is "consistent", "inconsistent" or "blocked".
 */
export async function runInventory({
  env = process.env,
  fetchImpl = globalThis.fetch,
  taskId = "",
  base = STAGING_BASE_URL,
  token = env?.HABITAT_STAGING_TASKS_TOKEN || "",
  pageSize = PAGE_SIZE,
  maxPages = MAX_PAGES,
  statusTimeoutMs = STATUS_TIMEOUT_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS
} = {}) {
  const resolved = resolveTaskId(taskId);
  const limits = {
    pageSize,
    maxPages,
    statusTimeoutMs,
    requestTimeoutMs,
    maxPageSize: MAX_PAGE_SIZE,
    maxRequestCount: MAX_REQUEST_COUNT,
    termination: null
  };
  const report = baseReport({
    taskId: resolved.ok ? resolved.taskId : text(taskId),
    taskIdSource: resolved.ok ? resolved.source : "invalid",
    limits
  });
  if (!resolved.ok) {
    return { ...report, result: "blocked", code: resolved.code, detail: resolved.detail };
  }
  const target = validateTarget({ base, token });
  if (!target.ok) {
    return { ...report, result: "blocked", code: target.code, detail: target.detail };
  }
  const bounds = validateLimits({ pageSize, maxPages });
  if (!bounds.ok) {
    return { ...report, result: "blocked", code: bounds.code, detail: bounds.detail };
  }
  if (typeof fetchImpl !== "function") {
    return { ...report, result: "blocked", code: "fetch_unavailable", detail: null };
  }

  report.limits = {
    ...limits,
    worstCaseSeconds: worstCaseBudgetSeconds({ maxPages, statusTimeoutMs, requestTimeoutMs })
  };

  const ctx = {
    base: target.base, token: target.token, fetchImpl, statusTimeoutMs, requestTimeoutMs,
    pageSize, maxPages, requests: report.requests
  };
  try {
    const status = await requestJson(ctx, "system_status", "/system/status", { auth: false, timeoutMs: statusTimeoutMs });
    report.deployedCommit = typeof status.commit === "string" ? status.commit : null;
    report.targetTask = await readTargetTask(ctx, resolved.taskId);
    const first = await readInventory(ctx, "inventory_a");
    const second = await readInventory(ctx, "inventory_b");
    const snapshots = compareSnapshots(first, second);
    const inFirst = first.ids.includes(resolved.taskId);
    const inSecond = second.ids.includes(resolved.taskId);
    report.limits = { ...report.limits, termination: first.termination };
    report.inventory = {
      countFirst: first.rows.length,
      countSecond: second.rows.length,
      uniqueFirst: first.ids.length,
      uniqueSecond: second.ids.length,
      pagesFirst: first.pages,
      pagesSecond: second.pages,
      byStateFirst: countByState(first.rows),
      byStateSecond: countByState(second.rows),
      missionIdAvailable: false,
      missionIdNote: "The delivery list route does not select mission_id. Read the exact task for its mission id."
    };
    report.snapshots = snapshots;
    report.targetMembership = {
      first: inFirst,
      second: inSecond,
      changed: inFirst !== inSecond
    };
    report.nonTerminal = nonTerminalTasks(first.rows);
    report.statusComparison = describeStatus(status, first.rows.length);
    if (report.targetMembership.changed) {
      return { ...report, result: "inconsistent", code: "target_membership_changed" };
    }
    if (!snapshots.sameIdSet || !snapshots.sameStates) {
      return { ...report, result: "inconsistent", code: "snapshots_differ" };
    }
    return { ...report, result: "consistent", code: null };
  } catch (error) {
    if (error instanceof InventoryStop) {
      return { ...report, result: "blocked", code: error.code, detail: error.detail };
    }
    return { ...report, result: "blocked", code: "inventory_failed", detail: { error: errorName(error) } };
  }
}

/** Maximum raw characters in one Markdown cell, before escaping. */
export const MAX_CELL_CHARS = 200;

/**
 * Escape a value for a Markdown table cell. The raw value is truncated FIRST, then escaped, so a
 * cut can never leave an odd trailing backslash that would escape the closing table pipe. Pipes,
 * backticks, backslashes, CR/LF and tabs are escaped after the cut.
 */
export function markdownCell(value) {
  if (value === null || value === undefined || value === "") return "not returned";
  return String(value)
    .slice(0, MAX_CELL_CHARS)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`")
    .replace(/[\r\n]+/g, " ")
    .replace(/\t/g, " ");
}

/** Markdown for an Actions summary. Contains no credential and no header value. */
export function renderMarkdown(report) {
  const lines = [];
  lines.push("# Staging task inventory");
  lines.push("");
  lines.push("> **This result is consistency evidence only.** It does not prove queue completeness and it does not prove queue isolation. Two scheduled workers can change the queue during the reads.");
  lines.push("");
  lines.push("- Generated: " + markdownCell(report.generatedAt));
  lines.push("- Target: " + markdownCell(report.target));
  lines.push("- Deployed commit: " + markdownCell(report.deployedCommit || "unreadable"));
  lines.push("- Result: **" + markdownCell(String(report.result || "blocked").toUpperCase()) + "**" + (report.code ? " (`" + markdownCell(report.code) + "`)" : ""));
  lines.push("- Completeness proven: " + (report.completenessProven === true ? "yes" : "no"));
  lines.push("- Isolation proven: " + (report.isolationProven === true ? "yes" : "no"));
  lines.push("- " + markdownCell(report.resultSemantics));
  lines.push("");
  lines.push("## What this result does not prove");
  lines.push("");
  lines.push("- It does not prove that the queue is frozen.");
  lines.push("- It does not prove that no worker claimed or changed a task during the reads.");
  lines.push("- It does not prove completeness when a page boundary moved between requests.");
  lines.push("");
  lines.push("## Requests");
  lines.push("");
  lines.push("| step | path | at | ms | http |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const request of report.requests || []) {
    lines.push("| " + markdownCell(request.step) + " | " + markdownCell(request.path) + " | " + markdownCell(request.at) + " | " + markdownCell(request.ms) + " | " + markdownCell(request.status || "error") + " |");
  }
  if (report.targetTask) {
    lines.push("");
    lines.push("## Target task");
    lines.push("");
    lines.push("| field | value |");
    lines.push("| --- | --- |");
    for (const field of TARGET_ROW_FIELDS) {
      const value = report.targetTask[field];
      lines.push("| " + markdownCell(field) + " | " + markdownCell(value === null && field === "mission_id" ? "null (mission not set on this row)" : value) + " |");
    }
    lines.push("| in first read | " + (report.targetMembership ? (report.targetMembership.first ? "yes" : "no") : "unknown") + " |");
    lines.push("| in second read | " + (report.targetMembership ? (report.targetMembership.second ? "yes" : "no") : "unknown") + " |");
  }
  if (report.inventory) {
    lines.push("");
    lines.push("## Inventory");
    lines.push("");
    lines.push("- Count first read: " + markdownCell(report.inventory.countFirst));
    lines.push("- Count second read: " + markdownCell(report.inventory.countSecond));
    lines.push("- Same id set: " + (report.snapshots?.sameIdSet ? "yes" : "no"));
    lines.push("- Same states: " + (report.snapshots?.sameStates ? "yes" : "no"));
    lines.push("- Termination: " + (report.limits?.termination === "short_page" ? "short page (endpoint signal)" : markdownCell(report.limits?.termination || "unproven")));
    lines.push("- Mission id on inventory rows: " + markdownCell(report.inventory.missionIdNote));
    if (report.snapshots?.onlyInFirst?.length) lines.push("- Only in first read: " + report.snapshots.onlyInFirst.map(markdownCell).join(", "));
    if (report.snapshots?.onlyInSecond?.length) lines.push("- Only in second read: " + report.snapshots.onlyInSecond.map(markdownCell).join(", "));
    lines.push("");
    lines.push("| state | first | second |");
    lines.push("| --- | --- | --- |");
    const states = new Set([...Object.keys(report.inventory.byStateFirst || {}), ...Object.keys(report.inventory.byStateSecond || {})]);
    for (const state of [...states].sort()) {
      lines.push("| " + markdownCell(state) + " | " + markdownCell(report.inventory.byStateFirst[state] || 0) + " | " + markdownCell(report.inventory.byStateSecond[state] || 0) + " |");
    }
  }
  lines.push("");
  lines.push("## Non-terminal tasks");
  lines.push("");
  if (!report.nonTerminal?.length) {
    lines.push("None were returned by the first read.");
  } else {
    lines.push("| id | kind | state | attempts | lease owner | mission id |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const task of report.nonTerminal) {
      lines.push("| " + markdownCell(task.delivery_id) + " | " + markdownCell(task.kind) + " | " + markdownCell(task.state) + " | " + markdownCell(task.attempts) + " | " + markdownCell(task.lease_owner) + " | not returned by the list route |");
    }
  }
  if (report.statusComparison) {
    lines.push("");
    lines.push("## /system/status (command-task ledger, not the delivery queue)");
    lines.push("");
    lines.push("- " + markdownCell(report.statusComparison.crossLedgerNote));
    lines.push("- Command-task total (`" + report.statusComparison.commandTaskLedger + "`): " + markdownCell(report.statusComparison.commandTasksTotal));
    lines.push("- Delivery inventory count (`" + report.statusComparison.deliveryInventoryLedger + "`): " + markdownCell(report.statusComparison.deliveryInventoryCount));
    lines.push("- Cross-ledger comparison: " + markdownCell(report.statusComparison.crossLedgerComparison) + " (different tables; no match or contradiction is claimed)");
    lines.push("- Missions total: " + markdownCell(report.statusComparison.missionsTotal) + " · Missions blocked: " + markdownCell(report.statusComparison.missionsBlocked));
  }
  if (report.limits) {
    lines.push("");
    lines.push("## Budget");
    lines.push("");
    lines.push("- Page size: " + markdownCell(report.limits.pageSize) + " · Max pages: " + markdownCell(report.limits.maxPages));
    lines.push("- Request timeouts: status " + markdownCell(report.limits.statusTimeoutMs) + " ms; task " + markdownCell(report.limits.requestTimeoutMs) + " ms");
    lines.push("- Worst-case request budget: " + markdownCell(report.limits.worstCaseSeconds) + " s");
  }
  lines.push("");
  lines.push("## Limits");
  lines.push("");
  lines.push("- " + markdownCell(report.concurrency.note));
  lines.push("- The endpoint has no total count and no `hasMore` field; a short page is the only termination signal.");
  lines.push("- Ordering is by `created_at` with no tie-breaker, so equal timestamps or concurrent writes can move a row across a page boundary.");
  lines.push("");
  return lines.join("\n");
}

export function parseArgs(argv = []) {
  const args = { taskId: "", out: "", markdown: "", help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--task-id") args.taskId = argv[++index] || "";
    else if (item === "--out") args.out = argv[++index] || "";
    else if (item === "--markdown") args.markdown = argv[++index] || "";
    else if (item === "--help" || item === "-h") args.help = true;
  }
  return args;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: HABITAT_STAGING_TASKS_TOKEN=… node scripts/staging-task-inventory.mjs [--task-id tsk_…] [--out report.json] [--markdown report.md]");
    process.exit(0);
  }
  const report = await runInventory({ taskId: args.taskId });
  if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n", "utf8");
  if (args.markdown) writeFileSync(args.markdown, renderMarkdown(report), "utf8");
  console.log(JSON.stringify(report, null, 2));
  process.exit(exitCodeFor(report.result));
}
