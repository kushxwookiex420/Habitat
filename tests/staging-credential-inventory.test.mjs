import test from "node:test";
import assert from "node:assert/strict";
import {
  PRODUCTION_DATABASE_ID,
  STAGING_BASE_URL,
  STAGING_DATABASE_ID,
  runVerification,
  renderMarkdown,
  buildInventoryReport,
  parseArgs
} from "../scripts/staging-credential-inventory.mjs";

const COMMIT = "3b6ef4015b9e160315fa692ea0aae04a2ded4659";
const SECRET_TASKS = "tasks_secret_value_that_must_never_appear";
const SECRET_COMMAND = "command_secret_value_that_must_never_appear";
const SECRET_D1 = "d1_secret_value_that_must_never_appear";
const SECRET_SCHEDULER = "scheduler_secret_value_that_must_never_appear";

function baseEnv(overrides = {}) {
  return {
    HABITAT_BASE_URL: STAGING_BASE_URL,
    HABITAT_EXPECTED_STAGING_COMMIT: COMMIT,
    HABITAT_STAGING_D1_DATABASE_ID: STAGING_DATABASE_ID,
    HABITAT_D1_DATABASE_ID: STAGING_DATABASE_ID,
    CLOUDFLARE_ACCOUNT_ID: "e43f2644d05e76ecbcf537d67480d607",
    HABITAT_STAGING_TASKS_TOKEN: SECRET_TASKS,
    HABITAT_AX_COMMAND_TOKEN: SECRET_COMMAND,
    AX_SCHEDULER_TOKEN: SECRET_SCHEDULER,
    HABITAT_D1_API_TOKEN: SECRET_D1,
    ...overrides
  };
}

/** Deterministic transport. `overrides` can replace one route with a different status/payload. */
function makeFetch(overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const headers = options.headers || {};
    const authorization = String(headers.authorization || "");
    const schedulerHeader = String(headers["x-scheduler-token"] || "");
    calls.push({ path: parsed.pathname, host: parsed.host, authorization: Boolean(authorization), scheduler: Boolean(schedulerHeader) });

    const respond = (status, payload) => ({ status, json: async () => payload });

    if (parsed.host === "api.cloudflare.com") {
      if (overrides.d1) return overrides.d1(respond, options);
      return respond(200, { success: true, result: [{ results: [{ tick_runs: 18 }], success: true }] });
    }
    if (overrides.all) {
      const replaced = overrides.all(parsed.pathname, authorization, schedulerHeader);
      if (replaced) return respond(replaced.status, replaced.payload);
    }
    if (parsed.pathname === "/system/status") {
      return respond(200, {
        ok: true,
        commit: COMMIT,
        components: { environment: { name: "staging", marked: true, databaseGuardActive: true } }
      });
    }
    if (parsed.pathname === "/ax/v1/tasks") {
      if (!authorization) return respond(401, { ok: false, code: "unauthorized" });
      if (authorization.includes("axg_invalid_")) return respond(401, { ok: false, code: "invalid_token" });
      return respond(200, { ok: true, tasks: [] });
    }
    if (parsed.pathname === "/ax/command/tasks") {
      return authorization ? respond(200, { ok: true, tasks: [] }) : respond(401, { ok: false });
    }
    if (parsed.pathname === "/ax/command/scheduler/status") {
      // The route accepts the Ax bearer credential or the scheduler token; nothing is executed.
      if (authorization) return respond(200, { ok: true, state: "disabled" });
      if (schedulerHeader === "scheduler-secret") return respond(200, { ok: true, state: "disabled" });
      if (schedulerHeader) return respond(401, { ok: false, code: "invalid_token" });
      return respond(401, { ok: false });
    }
    return respond(404, { ok: false });
  };
  return { fetchImpl, calls };
}

function checkById(report, id) {
  return report.checks.find(entry => entry.id === id);
}

test("a dry run performs no network call and reports presence only", async () => {
  let calls = 0;
  const report = await runVerification({
    env: {},
    fetchImpl: async () => {
      calls += 1;
      throw new Error("network must not be used in a dry run");
    },
    dryRun: true
  });
  assert.equal(calls, 0);
  assert.equal(report.dryRun, true);
  assert.equal(report.ok, true, "a dry run asserts nothing about a credential, so it cannot fail");
  assert.equal(report.configurationComplete, false);
  assert.equal(report.dryRunSummary.present.length, 0);
  assert.ok(report.dryRunSummary.missing.includes("HABITAT_STAGING_TASKS_TOKEN"));
  assert.equal(report.http.systemStatus, undefined);
});

test("the inventory is derived from the source and marks presence without a value", () => {
  const inventory = buildInventoryReport(baseEnv());
  const tasks = inventory.find(entry => entry.name === "HABITAT_STAGING_TASKS_TOKEN");
  assert.equal(tasks.present, true);
  assert.equal(tasks.length, SECRET_TASKS.length);
  assert.ok(tasks.consumers.includes("scripts/ax-gateway-client.mjs"));
  assert.equal(JSON.stringify(inventory).includes(SECRET_TASKS), false);
});

test("a production database id in the runtime variable is refused", async () => {
  const { fetchImpl } = makeFetch();
  const report = await runVerification({ env: baseEnv({ HABITAT_D1_DATABASE_ID: PRODUCTION_DATABASE_ID }), fetchImpl });
  assert.equal(report.ok, false);
  const runtime = checkById(report, "runtime_database_not_production");
  assert.equal(runtime.result, "FAIL");
  assert.equal(runtime.code, "production_database_target");
  assert.ok(report.findings.some(finding => finding.code === "production_database_variable"));
});

test("a staging database id that is the production id is refused", async () => {
  const { fetchImpl, calls } = makeFetch();
  const report = await runVerification({
    env: baseEnv({ HABITAT_STAGING_D1_DATABASE_ID: PRODUCTION_DATABASE_ID }),
    fetchImpl
  });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "staging_database_is_not_production").code, "production_database_target");
  // The D1 check must not run against a refused target.
  assert.equal(checkById(report, "d1_select_read").code, "d1_target_unconfirmed");
  assert.equal(calls.some(call => call.host === "api.cloudflare.com"), false);
});

test("a host that is not the exact staging host is refused before any request", async () => {
  const { fetchImpl, calls } = makeFetch();
  const report = await runVerification({ env: baseEnv({ HABITAT_BASE_URL: "https://habitat-staging.example.com" }), fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "staging_host_exact").result, "FAIL");
  // The D1 read goes to Cloudflare, not to the staging host, so only staging-host calls are forbidden.
  assert.equal(calls.some(call => call.host === "habitat-staging-e3ie.onrender.com"), false);
});

test("an anonymous request that is accepted is a failure, not a pass", async () => {
  const { fetchImpl } = makeFetch({
    all: path => (path === "/ax/v1/tasks" ? { status: 200, payload: { ok: true, tasks: [] } } : null)
  });
  const report = await runVerification({ env: baseEnv(), fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "anonymous_request_rejected").code, "anonymous_not_rejected");
});

test("an unknown token that is accepted is a failure", async () => {
  const { fetchImpl } = makeFetch({
    all: (path, authorization) =>
      path === "/ax/v1/tasks" && authorization.includes("axg_invalid_") ? { status: 200, payload: { ok: true } } : null
  });
  const report = await runVerification({ env: baseEnv(), fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "invalid_token_rejected").code, "invalid_token_not_rejected");
});

test("a missing task credential fails the required check", async () => {
  const { fetchImpl } = makeFetch();
  const report = await runVerification({ env: baseEnv({ HABITAT_STAGING_TASKS_TOKEN: "" }), fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "config_HABITAT_STAGING_TASKS_TOKEN").code, "credential_missing");
  assert.equal(checkById(report, "tasks_token_read").code, "credential_missing");
});

test("a D1 query that returns success:false never counts as a read proof", async () => {
  const { fetchImpl } = makeFetch({ d1: respond => respond(200, { success: false, errors: [{ code: 7403 }] }) });
  const report = await runVerification({ env: baseEnv(), fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "d1_select_read").code, "d1_query_failed");
  assert.equal(report.d1.success, false);
});

test("an unreachable staging service is unverified, not a pass", async () => {
  const report = await runVerification({
    env: baseEnv(),
    fetchImpl: async () => {
      throw Object.assign(new Error("boom"), { code: "ECONNREFUSED" });
    }
  });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "staging_identity").result, "FAIL");
  assert.equal(checkById(report, "staging_identity").code, "staging_unreachable");
});

test("a scheduler token refused by an older deployed build is reported, not passed", async () => {
  const { fetchImpl } = makeFetch();
  const report = await runVerification({ env: baseEnv(), fetchImpl });
  const scheduler = checkById(report, "scheduler_token_read");
  assert.equal(scheduler.result, "FAIL");
  assert.equal(scheduler.code, "scheduler_token_refused");
  assert.ok(report.findings.some(finding => finding.code === "scheduler_token_readonly_gap"));
});

test("the full inventory passes when every credential is accepted and the commit matches", async () => {
  const { fetchImpl } = makeFetch();
  const report = await runVerification({ env: baseEnv({ AX_SCHEDULER_TOKEN: "scheduler-secret" }), fetchImpl });
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter(entry => entry.result === "FAIL")));
  assert.equal(report.commit, COMMIT);
  assert.equal(checkById(report, "staging_commit_matches_expected").result, "PASS");
  assert.equal(checkById(report, "tasks_token_read").result, "PASS");
  assert.equal(checkById(report, "command_token_read").result, "PASS");
  assert.equal(checkById(report, "d1_select_read").result, "PASS");
  assert.equal(checkById(report, "scheduler_token_read").result, "PASS", "the scheduler credential has a read-only path");
});

test("a commit mismatch is a failure", async () => {
  const { fetchImpl } = makeFetch({
    all: path =>
      path === "/system/status"
        ? {
            status: 200,
            payload: { commit: "0".repeat(40), components: { environment: { name: "staging", marked: true, databaseGuardActive: true } } }
          }
        : null
  });
  const report = await runVerification({ env: baseEnv(), fetchImpl });
  assert.equal(report.ok, false);
  assert.equal(checkById(report, "staging_commit_matches_expected").code, "commit_mismatch");
});

test("no secret value reaches the JSON or the markdown report", async () => {
  const { fetchImpl } = makeFetch();
  const report = await runVerification({ env: baseEnv(), fetchImpl });
  const rendered = JSON.stringify(report) + renderMarkdown(report);
  for (const secret of [SECRET_TASKS, SECRET_COMMAND, SECRET_D1, SECRET_SCHEDULER]) {
    assert.equal(rendered.includes(secret), false, "a credential value leaked into the report");
  }
  assert.equal(/Bearer [A-Za-z0-9_-]{8,}/.test(rendered), false);
});

test("arguments are parsed strictly", () => {
  assert.deepEqual(parseArgs(["--dry-run", "--out", "x/report"]), { out: "x/report", dryRun: true, quiet: false });
  assert.throws(() => parseArgs(["--sql", "DROP TABLE x"]));
});
