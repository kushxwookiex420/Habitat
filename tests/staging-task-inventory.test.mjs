import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_PAGE_SIZE,
  MAX_PAGES,
  MAX_REQUEST_COUNT,
  PINNED_TASK_ID,
  REQUEST_TIMEOUT_MS,
  STAGING_BASE_URL,
  STATUS_TIMEOUT_MS,
  SUPPORTED_TASK_STATES,
  compareSnapshots,
  concurrencyFacts,
  describeStatus,
  exitCodeFor,
  markdownCell,
  renderMarkdown,
  resolveTaskId,
  runInventory,
  validateLimits,
  validateTarget,
  worstCaseBudgetSeconds
} from "../scripts/staging-task-inventory.mjs";

/** A value that must never appear in a report. */
const TOKEN = "axg_secret_value_that_must_never_be_reported_0123456789";
const COMMIT = "b1972d9d366043bb9a1b177bfe91d326ad7e37b0";

/** Realistic /system/status body: command-task ledger plus missions.counts.byStatus. */
const STATUS = {
  ok: true,
  commit: COMMIT,
  components: {
    environment: { name: "staging", marked: true, databaseGuardActive: true },
    tasks: { total: 1, queued: 0, claimed: 0, running: 0, failed: 0, completed: 1, blocked: 0, other: 0 },
    missions: {
      state: "running",
      counts: { total: 11, byStatus: { completed: 9, blocked: 1, failed: 1 } }
    }
  }
};

function task(id, state = "completed", overrides = {}) {
  return {
    delivery_id: id,
    kind: "ci.status",
    state,
    attempts: 1,
    lease_owner: null,
    lease_expires_at: null,
    issue_number: 149,
    created_at: "2026-12-12T20:00:00Z",
    updated_at: "2026-12-12T20:01:00Z",
    ...overrides
  };
}

function targetTask(id, overrides = {}) {
  return {
    ...task(id, "blocked"),
    directive: "/habitat-task ci.status 2b032217",
    mission_id: "msn_18f69f41d544628896237746",
    last_error: null,
    ...overrides
  };
}

/** The gateway answers with text(); the fake must support the same surface. */
function jsonResponse(status, payload) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  return { status, text: async () => raw, json: async () => JSON.parse(raw) };
}

/**
 * Deterministic transport. `list` receives (offset, snapshotIndex) and returns a page description.
 * No request leaves the process.
 */
function makeFetch({ status = {}, target = {}, list = null } = {}) {
  const calls = [];
  let snapshotIndex = 0;
  let lastOffset = -1;
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const headers = options.headers || {};
    calls.push({
      method: options.method,
      path: parsed.pathname,
      search: parsed.search,
      redirect: options.redirect,
      authorization: headers.authorization || null,
      body: options.body,
      url
    });

    if (parsed.pathname === "/system/status") {
      if (status.error) throw status.error;
      if (status.raw !== undefined) return { status: status.code ?? status.status ?? 200, text: async () => status.raw };
      return jsonResponse(status.code ?? status.status ?? 200, status.body ?? STATUS);
    }
    if (parsed.pathname.startsWith("/ax/v1/tasks/")) {
      const id = decodeURIComponent(parsed.pathname.slice("/ax/v1/tasks/".length));
      if (target.error) throw target.error;
      const code = target.code ?? target.status ?? 200;
      if (target.raw !== undefined) return { status: code, text: async () => target.raw };
      const body = target.body !== undefined
        ? target.body
        : { ok: true, task: targetTask(target.id ?? id, target.overrides || {}) };
      return jsonResponse(code, body);
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      const offset = Number(parsed.searchParams.get("offset") || 0);
      if (offset <= lastOffset) snapshotIndex += 1;
      lastOffset = offset;
      const page = list
        ? list(offset, snapshotIndex)
        : { status: 200, body: { ok: true, tasks: [] } };
      if (page.error) throw page.error;
      if (page.raw !== undefined) return { status: page.status ?? 200, text: async () => page.raw };
      return jsonResponse(page.status ?? 200, page.body ?? { ok: true, tasks: [] });
    }
    return jsonResponse(404, { ok: false, code: "not_found" });
  };
  return { fetchImpl, calls };
}

async function runWith(options = {}, runOverrides = {}) {
  const stack = makeFetch(options);
  const report = await runInventory({
    env: { HABITAT_STAGING_TASKS_TOKEN: TOKEN },
    fetchImpl: stack.fetchImpl,
    taskId: PINNED_TASK_ID,
    ...runOverrides
  });
  return { report, stack };
}

function hundred(prefix) {
  return Array.from({ length: 100 }, (_, index) => task(prefix + "_" + index));
}

// ---------------------------------------------------------------------------------------------
// Target and credential validation
// ---------------------------------------------------------------------------------------------

test("a missing token is blocked before any request", async () => {
  const stack = makeFetch();
  const report = await runInventory({ env: {}, fetchImpl: stack.fetchImpl, taskId: PINNED_TASK_ID });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "tasks_token_missing");
  assert.equal(stack.calls.length, 0);
});

test("an invalid target task id is blocked before any request", async () => {
  const stack = makeFetch();
  for (const bad of ["../../etc/passwd", "tsk_", "task-1", "tsk_a/b", "tsk_" + "a".repeat(80)]) {
    const report = await runInventory({ env: { HABITAT_STAGING_TASKS_TOKEN: TOKEN }, fetchImpl: stack.fetchImpl, taskId: bad });
    assert.equal(report.result, "blocked", bad);
    assert.equal(report.code, "task_id_invalid", bad);
  }
  assert.equal(stack.calls.length, 0);
});

test("an empty task id uses the pinned mission task and records the source", () => {
  const resolved = resolveTaskId("");
  assert.equal(resolved.ok, true);
  assert.equal(resolved.taskId, PINNED_TASK_ID);
  assert.equal(resolved.source, "pinned_default");
});

test("a wrong host is refused, including a look-alike and plain http", () => {
  for (const base of [
    "https://habitat-1-szzd.onrender.com",
    "https://habitat-staging-e3ie.onrender.com.evil.example",
    "http://habitat-staging-e3ie.onrender.com",
    "https://habitat-staging-e3ie.onrender.com/other-path"
  ]) {
    assert.equal(validateTarget({ base, token: TOKEN }).code, "host_not_staging", base);
  }
  const accepted = validateTarget({ base: STAGING_BASE_URL + "/", token: TOKEN });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.base, STAGING_BASE_URL);
});

test("a wrong host override sends no request", async () => {
  const stack = makeFetch();
  const report = await runInventory({
    env: { HABITAT_STAGING_TASKS_TOKEN: TOKEN },
    fetchImpl: stack.fetchImpl,
    base: "https://example.com",
    taskId: PINNED_TASK_ID
  });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "host_not_staging");
  assert.equal(stack.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------
// Transport shape
// ---------------------------------------------------------------------------------------------

test("every request asks for no redirect follow and uses GET only", async () => {
  const { report, stack } = await runWith({});
  assert.equal(report.result, "consistent");
  assert.ok(stack.calls.length > 0);
  for (const call of stack.calls) {
    assert.equal(call.method, "GET", call.path);
    assert.equal(call.redirect, "error", call.path);
    assert.equal(call.body, undefined, call.path);
    assert.equal(String(call.url).includes("/claim"), false, call.path);
  }
});

test("a transport redirect refusal fails closed", async () => {
  const redirectError = new TypeError("unexpected redirect");
  const { report } = await runWith({ target: { error: redirectError } });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "request_failed");
  assert.equal(report.detail.step, "target_task");
});

test("401 and 403 are blocked with the status recorded", async () => {
  const unauthorized = await runWith({ target: { status: 401, body: { ok: false, code: "unauthorized" } } });
  assert.equal(unauthorized.report.result, "blocked");
  assert.equal(unauthorized.report.code, "tasks_token_rejected");
  assert.equal(unauthorized.report.requests.at(-1).status, 401);

  const forbidden = await runWith({ target: { status: 403, body: { ok: false, code: "gateway_scope_required" } } });
  assert.equal(forbidden.report.result, "blocked");
  assert.equal(forbidden.report.code, "tasks_token_scope_missing");
  assert.equal(forbidden.report.requests.at(-1).status, 403);
});

test("a 404 target read is reported as task_not_found", async () => {
  const { report } = await runWith({ target: { status: 404, body: { ok: false, code: "task_not_found" } } });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "task_not_found");
  assert.equal(report.detail.httpStatus, 404);
  assert.equal(report.detail.taskId, PINNED_TASK_ID);
  assert.equal(report.requests.at(-1).status, 404);
});

test("non-JSON and non-object JSON bodies are blocked", async () => {
  const html = await runWith({ list: () => ({ status: 200, raw: "<html>not json</html>" }) });
  assert.equal(html.report.code, "response_not_json");

  const array = await runWith({ list: () => ({ status: 200, raw: "[]" }) });
  assert.equal(array.report.result, "blocked");
  assert.equal(array.report.code, "response_shape_invalid");

  const string = await runWith({ list: () => ({ status: 200, raw: "\"a string\"" }) });
  assert.equal(string.report.code, "response_shape_invalid");

  const empty = await runWith({ list: () => ({ status: 200, raw: "" }) });
  assert.equal(empty.report.code, "response_shape_invalid");
});

test("unexpected list and row shapes are blocked", async () => {
  const shape = await runWith({ list: () => ({ status: 200, body: { ok: true, tasks: { not: "an array" } } }) });
  assert.equal(shape.report.code, "inventory_shape_invalid");

  const row = await runWith({ list: () => ({ status: 200, body: { ok: true, tasks: [{ kind: "ci.status" }] } }) });
  assert.equal(row.report.code, "task_row_shape_invalid");
});

test("a target row for a different id is blocked", async () => {
  const { report } = await runWith({ target: { id: "tsk_some_other_task" } });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "target_task_mismatch");
  assert.equal(report.detail.returned, "tsk_some_other_task");
});

test("a target read that is missing the task object is blocked", async () => {
  const { report } = await runWith({ target: { body: { ok: true } } });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "target_task_shape_invalid");
});

test("missing, empty and unsupported inventory states are blocked", async () => {
  const invalidRows = [
    { delivery_id: "tsk_state_missing_1", kind: "ci.status", attempts: 1 },
    task("tsk_state_null_1", null),
    task("tsk_state_empty_1", ""),
    task("tsk_state_space_1", "   "),
    task("tsk_state_unknown_1", "paused")
  ];
  for (const row of invalidRows) {
    const { report } = await runWith({
      list: () => ({ status: 200, body: { ok: true, tasks: [row] } })
    });
    assert.equal(report.result, "blocked", row.delivery_id);
    assert.equal(report.code, "task_state_invalid", row.delivery_id);
    assert.equal(report.detail.id, row.delivery_id);
    assert.equal(report.nonTerminal, null, row.delivery_id);
  }
});

test("every state in the real exported set is accepted and normalized", async () => {
  const rows = SUPPORTED_TASK_STATES.map((state, index) => task("tsk_supported_" + index, state));
  const { report } = await runWith({
    list: () => ({ status: 200, body: { ok: true, tasks: rows } })
  });
  assert.equal(report.result, "consistent");
  assert.equal(report.inventory.countFirst, SUPPORTED_TASK_STATES.length);
  assert.deepEqual(report.inventory.byStateFirst, Object.fromEntries(SUPPORTED_TASK_STATES.map((state) => [state, 1])));
  assert.equal(report.nonTerminal.some((row) => ["completed", "failed", "timed_out"].includes(row.state)), false);
});

test("a target task with an invalid state is blocked", async () => {
  for (const state of [null, "", "   ", "paused"]) {
    const { report } = await runWith({ target: { overrides: { state } } });
    assert.equal(report.result, "blocked", JSON.stringify(state));
    assert.equal(report.code, "task_state_invalid", JSON.stringify(state));
    assert.equal(report.detail.step, "target_task");
    assert.equal(report.targetTask, null);
  }

  const missing = await runWith({ target: { overrides: { state: undefined } } });
  assert.equal(missing.report.result, "blocked");
  assert.equal(missing.report.code, "task_state_invalid");
});

// ---------------------------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------------------------

test("an empty queue is consistent with a short-page termination", async () => {
  const { report, stack } = await runWith({});
  assert.equal(report.result, "consistent");
  assert.equal(report.inventory.countFirst, 0);
  assert.equal(report.inventory.countSecond, 0);
  assert.equal(report.limits.termination, "short_page");
  assert.deepEqual(report.nonTerminal, []);
  assert.equal(report.snapshots.sameIdSet, true);
  assert.equal(stack.calls.filter((call) => call.path === "/ax/v1/tasks").length, 2);
});

test("exactly 100 rows needs a second page before termination", async () => {
  const { report } = await runWith({
    list: (offset) => ({ status: 200, body: { ok: true, tasks: offset === 0 ? hundred("tsk_page_a") : [] } })
  });
  assert.equal(report.result, "consistent");
  assert.equal(report.inventory.countFirst, 100);
  assert.deepEqual(report.inventory.pagesFirst.map((page) => page.count), [100, 0]);
  assert.equal(report.inventory.uniqueFirst, 100);
});

test("101 rows across two pages are counted once each", async () => {
  const { report } = await runWith({
    list: (offset) => ({
      status: 200,
      body: { ok: true, tasks: offset === 0 ? hundred("tsk_page_b") : [task("tsk_page_b_100")] }
    })
  });
  assert.equal(report.result, "consistent");
  assert.equal(report.inventory.countFirst, 101);
  assert.deepEqual(report.inventory.pagesFirst.map((page) => page.count), [100, 1]);
});

test("a full page at the maximum page count is blocked", async () => {
  const stack = makeFetch({
    list: (offset) => ({ status: 200, body: { ok: true, tasks: hundred("tsk_bound_" + offset) } })
  });
  const report = await runInventory({
    env: { HABITAT_STAGING_TASKS_TOKEN: TOKEN },
    fetchImpl: stack.fetchImpl,
    taskId: PINNED_TASK_ID,
    maxPages: 3
  });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "page_bound_reached");
  assert.equal(report.detail.pages, 3);
  assert.equal(stack.calls.filter((call) => call.path === "/ax/v1/tasks").length, 3);
});

test("the default page bound is twenty pages", () => {
  assert.equal(MAX_PAGES, 20);
  assert.equal(MAX_PAGE_SIZE, 100);
  assert.equal(MAX_REQUEST_COUNT, 42);
});

test("a duplicate id inside one page is blocked", async () => {
  const { report } = await runWith({
    list: () => ({ status: 200, body: { ok: true, tasks: [task("tsk_dup_1"), task("tsk_dup_1", "running")] } })
  });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "duplicate_task_id");
  assert.equal(report.detail.id, "tsk_dup_1");
});

test("a duplicate id across pages is blocked", async () => {
  const { report } = await runWith({
    list: (offset) => ({
      status: 200,
      body: {
        ok: true,
        tasks: offset === 0 ? hundred("tsk_dup_page") : [task("tsk_dup_page_0"), task("tsk_dup_page_100")]
      }
    })
  });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "duplicate_task_id");
  assert.equal(report.detail.id, "tsk_dup_page_0");
  assert.equal(report.detail.offset, 100);
});

// ---------------------------------------------------------------------------------------------
// Snapshot comparison and target membership
// ---------------------------------------------------------------------------------------------

test("an id-set difference makes the inventory inconsistent", async () => {
  const first = [task("tsk_set_1"), task("tsk_set_2")];
  const second = [task("tsk_set_1")];
  const { report } = await runWith({
    list: (offset, snapshotIndex) => ({ status: 200, body: { ok: true, tasks: snapshotIndex === 0 ? first : second } })
  });
  assert.equal(report.result, "inconsistent");
  assert.equal(report.code, "snapshots_differ");
  assert.equal(report.snapshots.sameIdSet, false);
  assert.deepEqual(report.snapshots.onlyInFirst, ["tsk_set_2"]);
});

test("a state change between snapshots makes the inventory inconsistent", async () => {
  const { report } = await runWith({
    list: (offset, snapshotIndex) => ({
      status: 200,
      body: { ok: true, tasks: [snapshotIndex === 0 ? task("tsk_state_1", "running") : task("tsk_state_1", "completed")] }
    })
  });
  assert.equal(report.result, "inconsistent");
  assert.equal(report.snapshots.sameIdSet, true);
  assert.equal(report.snapshots.sameStates, false);
  assert.deepEqual(report.snapshots.stateChanges[0].changed, ["state"]);
});

test("the target disappearing between snapshots is inconsistent", async () => {
  const other = task("tsk_other_1");
  const { report } = await runWith({
    list: (offset, snapshotIndex) => ({
      status: 200,
      body: {
        ok: true,
        tasks: snapshotIndex === 0 ? [other, task(PINNED_TASK_ID, "blocked")] : [other]
      }
    })
  });
  assert.equal(report.result, "inconsistent");
  assert.equal(report.code, "target_membership_changed");
  assert.equal(report.targetMembership.first, true);
  assert.equal(report.targetMembership.second, false);
  assert.equal(report.targetMembership.changed, true);
});

test("a target absent from both snapshots is reported without failing the read", async () => {
  const { report } = await runWith({
    list: () => ({ status: 200, body: { ok: true, tasks: [task("tsk_other_1")] } })
  });
  assert.equal(report.result, "consistent");
  assert.equal(report.targetMembership.first, false);
  assert.equal(report.targetMembership.second, false);
  assert.equal(report.targetMembership.changed, false);
  assert.equal(report.targetTask.delivery_id, PINNED_TASK_ID);
});

test("compareSnapshots is pure and reports counts", () => {
  const first = { rows: [task("tsk_pure_1"), task("tsk_pure_2")] };
  const second = { rows: [task("tsk_pure_1"), task("tsk_pure_2")] };
  const equal = compareSnapshots(first, second);
  assert.equal(equal.sameIdSet, true);
  assert.equal(equal.sameStates, true);
  assert.equal(equal.countFirst, 2);

  const changed = compareSnapshots(first, { rows: [task("tsk_pure_1", "blocked"), task("tsk_pure_2")] });
  assert.equal(changed.sameIdSet, true);
  assert.equal(changed.sameStates, false);
});

// ---------------------------------------------------------------------------------------------
// Mission id separation (F4)
// ---------------------------------------------------------------------------------------------

test("inventory rows report mission id as unavailable, and the exact task reports it", async () => {
  const rows = [
    task("tsk_live_running", "running", { lease_owner: "worker-1", attempts: 2, mission_id: "msn_from_list_should_be_ignored" }),
    task("tsk_live_blocked", "blocked", { attempts: 1 })
  ];
  const { report } = await runWith({ list: () => ({ status: 200, body: { ok: true, tasks: rows } }) });
  assert.equal(report.result, "consistent");
  assert.equal(report.inventory.missionIdAvailable, false);
  assert.match(report.inventory.missionIdNote, /does not select mission_id/);
  for (const row of report.nonTerminal) {
    assert.equal(row.mission_id, null);
    assert.equal(row.mission_id_available, false);
  }
  assert.deepEqual(report.nonTerminal.map((row) => row.delivery_id), ["tsk_live_running", "tsk_live_blocked"]);
  assert.equal(report.targetTask.mission_id, "msn_18f69f41d544628896237746");
  assert.equal(report.targetTask.mission_id_available, true);
});

test("the rendered summary says the list route does not return a mission id", async () => {
  const { report } = await runWith({ list: () => ({ status: 200, body: { ok: true, tasks: [task("tsk_md_1", "running")] } }) });
  const markdown = renderMarkdown(report);
  assert.match(markdown, /not returned by the list route/);
  assert.equal(markdown.includes("msn_from_list_should_be_ignored"), false);
});

// ---------------------------------------------------------------------------------------------
// Limits (F3)
// ---------------------------------------------------------------------------------------------

test("invalid page bounds are blocked before any request", async () => {
  const cases = [
    { pageSize: 0 }, { pageSize: null }, { pageSize: -1 }, { pageSize: 1.5 },
    { pageSize: NaN }, { pageSize: 101 }, { pageSize: "100" },
    { maxPages: 0 }, { maxPages: null }, { maxPages: -1 }, { maxPages: 1.5 },
    { maxPages: NaN }, { maxPages: 21 }, { maxPages: "20" }
  ];
  for (const bounds of cases) {
    const stack = makeFetch();
    const report = await runInventory({
      env: { HABITAT_STAGING_TASKS_TOKEN: TOKEN },
      fetchImpl: stack.fetchImpl,
      taskId: PINNED_TASK_ID,
      ...bounds
    });
    assert.equal(report.result, "blocked", JSON.stringify(bounds));
    assert.equal(report.code, "limits_invalid", JSON.stringify(bounds));
    assert.equal(stack.calls.length, 0, JSON.stringify(bounds));
    assert.notEqual(report.result, "consistent");
  }
});

test("valid page bounds are accepted at the boundaries", () => {
  assert.equal(validateLimits({ pageSize: 1, maxPages: 1 }).ok, true);
  assert.equal(validateLimits({ pageSize: 100, maxPages: 20 }).ok, true);
  assert.equal(validateLimits({ pageSize: 1.0, maxPages: 20 }).ok, true);
  assert.equal(validateLimits({ pageSize: 100.5, maxPages: 20 }).code, "limits_invalid");
  assert.equal(validateLimits({ pageSize: 100, maxPages: 20.5 }).code, "limits_invalid");
});

// ---------------------------------------------------------------------------------------------
// Status ledgers and missions (F1, F2)
// ---------------------------------------------------------------------------------------------

test("the command-task ledger is described separately and never compared with the queue", async () => {
  const { report } = await runWith({
    list: () => ({ status: 200, body: { ok: true, tasks: [task("tsk_cmp_1"), task("tsk_cmp_2"), task("tsk_cmp_3")] } })
  });
  const status = report.statusComparison;
  assert.equal(status.commandTaskLedger, "habitat_command_tasks");
  assert.equal(status.deliveryInventoryLedger, "habitat_ax_task_deliveries");
  assert.equal(status.commandTasksTotal, 1);
  assert.equal(status.deliveryInventoryCount, 3);
  assert.equal(status.crossLedgerComparison, "not_applicable");
  assert.match(status.crossLedgerNote, /does not compare/);
  assert.equal("statusMatchesInventory" in status, false);
  assert.equal("statusInternalContradiction" in status, false);
  assert.equal(report.result, "consistent");
});

test("mission counts are read from components.missions.counts.byStatus", async () => {
  const { report } = await runWith({});
  assert.equal(report.statusComparison.missionsTotal, 11);
  assert.equal(report.statusComparison.missionsBlocked, 1);
  assert.equal(report.statusComparison.missionsReadable, true);
  assert.equal(report.statusComparison.commandTasksByState.completed, 1);
});

test("describeStatus returns unavailable counts when the components are absent", () => {
  const description = describeStatus({ ok: true }, 0);
  assert.equal(description.commandTasksTotal, null);
  assert.equal(description.missionsBlocked, null);
  assert.equal(description.crossLedgerComparison, "not_applicable");
});

test("an unreadable system status fails closed before the task read", async () => {
  const { report, stack } = await runWith({ status: { code: 503 } });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "http_status_not_ok");
  assert.equal(report.detail.httpStatus, 503);
  assert.equal(stack.calls.length, 1);
});

// ---------------------------------------------------------------------------------------------
// Semantics, escaping, concurrency, exit codes, budget, workflow controls
// ---------------------------------------------------------------------------------------------

test("the result is named consistent and never claims completeness or isolation", async () => {
  const { report } = await runWith({});
  assert.equal(report.result, "consistent");
  assert.equal(report.completenessProven, false);
  assert.equal(report.isolationProven, false);
  assert.match(report.certainty, /not proof/i);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("verified"), false);
  assert.equal(serialized.includes("unverified"), false);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /does not prove queue completeness/);
});

test("the token appears in the request header but never in the report", async () => {
  const { report, stack } = await runWith({});
  assert.equal(stack.calls.some((call) => call.authorization === "Bearer " + TOKEN), true);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(TOKEN), false);
  assert.equal(serialized.includes("Bearer"), false);
  assert.equal(serialized.includes("authorization"), false);
  const markdown = renderMarkdown(report);
  assert.equal(markdown.includes(TOKEN), false);
  assert.equal(markdown.includes("Bearer"), false);
});

test("markdown cells are escaped so API text cannot break the table", async () => {
  assert.equal(markdownCell("a|b"), "a\\|b");
  assert.equal(markdownCell("line1\nline2"), "line1 line2");
  assert.equal(markdownCell("tick`value"), "tick\\`value");
  assert.equal(markdownCell(null), "not returned");

  const { report } = await runWith({
    list: () => ({
      status: 200,
      body: { ok: true, tasks: [task("tsk_escape_1", "running", { lease_owner: "worker|1\nsecond" })] }
    })
  });
  const markdown = renderMarkdown(report);
  assert.equal(markdown.includes("worker|1"), false);
  assert.equal(markdown.includes("worker\\|1 second"), true);
});

test("truncation before escaping cannot leave an odd trailing backslash", () => {
  const pipeAtBoundary = "a".repeat(199) + "|";
  const pipeCell = markdownCell(pipeAtBoundary);
  assert.equal(pipeCell.length, 201);
  assert.equal(pipeCell.endsWith("\\"), false);
  assert.equal(pipeCell.endsWith("\\|"), true);

  const backslashAtBoundary = "a".repeat(199) + "\\";
  const backslashCell = markdownCell(backslashAtBoundary);
  const trailingRun = (backslashCell.match(/\\+$/) || [""])[0].length;
  assert.equal(trailingRun % 2, 0);
  assert.equal(backslashCell.length, 201);

  const newlineAtBoundary = "a".repeat(199) + "\n" + "b";
  const newlineCell = markdownCell(newlineAtBoundary);
  assert.equal(newlineCell.length, 200);
  assert.equal(newlineCell.endsWith("\\"), false);
  assert.equal(newlineCell.endsWith(" "), true);

  const tabValue = markdownCell("a\tb");
  assert.equal(tabValue, "a b");
});

test("the concurrency warning names both workers and every mutation route", () => {
  const facts = concurrencyFacts();
  assert.equal(facts.mayMutateQueue, true);
  assert.equal(facts.preventsWorkerActivity, false);
  assert.equal(facts.scheduledWorkers.length, 2);
  const workflows = facts.scheduledWorkers.map((worker) => worker.workflow);
  assert.deepEqual(workflows, [
    ".github/workflows/habitat-task-worker.yml",
    ".github/workflows/habitat-agent-worker.yml"
  ]);
  for (const route of [
    "/ax/v1/tasks/claim-next", "/ax/v1/tasks/:id/claim-expected", "/ax/v1/tasks/:id/claim",
    "/ax/v1/tasks/:id/renew", "/ax/v1/tasks/:id/start", "/ax/v1/tasks/:id/progress", "/ax/v1/tasks/:id/complete"
  ]) {
    assert.equal(facts.mutationRoutes.some((entry) => entry.endsWith(route)), true, route);
  }
  assert.match(facts.note, /does not lock, pause or prevent/);
});

test("exit codes map to consistent, inconsistent and blocked", () => {
  assert.equal(exitCodeFor("consistent"), 0);
  assert.equal(exitCodeFor("inconsistent"), 1);
  assert.equal(exitCodeFor("blocked"), 2);
  assert.equal(exitCodeFor("something-else"), 2);
});

test("the request budget fits inside the documented workflow timeout", () => {
  assert.equal(STATUS_TIMEOUT_MS, 90_000);
  assert.equal(REQUEST_TIMEOUT_MS, 30_000);
  assert.equal(worstCaseBudgetSeconds(), 1320);
  const workflow = readFileSync(new URL("../.github/workflows/staging-task-inventory.yml", import.meta.url), "utf8");
  assert.match(workflow, /timeout-minutes: 30/);
  assert.match(workflow, /1320 s \(22 min\)/);
  assert.equal(30 * 60 >= worstCaseBudgetSeconds() + 180, true);
});

test("the workflow documents its real controls and partial artifacts", () => {
  const workflow = readFileSync(new URL("../.github/workflows/staging-task-inventory.yml", import.meta.url), "utf8");
  assert.match(workflow, /NO GitHub environment approval gate/);
  assert.match(workflow, /partial report artifact/i);
  assert.match(workflow, /if: github\.actor == github\.repository_owner/);
  assert.match(workflow, /refs\/heads\/main/);
  assert.match(workflow, /ref: main/);
  assert.match(workflow, /workflow definition itself from the ref selected/);
  assert.equal(workflow.indexOf("refs/heads/main") < workflow.indexOf("HABITAT_STAGING_TASKS_TOKEN: ${{ secrets."), true);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /if: always\(\)/);
  assert.equal(workflow.includes("HABITAT_D1_API_TOKEN"), false);
  assert.equal(workflow.includes("HABITAT_STAGING_MISSIONS_TOKEN"), false);
});

test("a blocked mid-run report keeps its partial requests and renders safely", async () => {
  const { report } = await runWith({
    list: (offset) => (offset === 0
      ? { status: 200, body: { ok: true, tasks: hundred("tsk_partial") } }
      : { status: 500, body: { ok: false, code: "gateway_handler_failed" } })
  });
  assert.equal(report.result, "blocked");
  assert.equal(report.code, "http_status_not_ok");
  assert.equal(report.requests.length, 4);
  assert.equal(report.requests.at(-1).status, 500);
  assert.equal(report.inventory, null);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /\*\*BLOCKED\*\*/);
  assert.match(markdown, /does not prove queue completeness/);
  assert.match(markdown, /inventory_a_page_1/);
});
