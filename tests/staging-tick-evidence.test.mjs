/**
 * Gate 2R evidence collector tests.
 *
 * Isolated fixtures only: a fake fetch router, a fake staging D1 reader and a temporary directory.
 * No network, no staging, no D1, no tick and no mission. The failure-path tests are the point: a
 * red tick or an unreadable section must still write the bundle and must never read as a pass.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_EVIDENCE_DIR,
  assertSelect,
  collectEvidence,
  createD1Client,
  evaluateEvidence,
  main,
  stagingDatabaseRefusal
} from "../scripts/staging-tick-evidence.mjs";

const STAGING = "https://habitat-staging-e3ie.onrender.com";
const COMMIT = "844bdc111d856b4b670c6f5e646233f58d7d2890";
const TICK_ID = "tick_2a1b3c4d-0000-4000-8000-000000000001";
const MISSION_ID = "msn_gate2r0000000000000000000001";

function stagingStatus(overrides = {}) {
  return {
    ok: true,
    commit: COMMIT,
    version: "0.5.0",
    components: {
      environment: {
        name: "staging",
        marked: true,
        databaseGuardActive: true,
        productionDatabaseRefused: false
      },
      scheduler: { state: "healthy", enabled: true, code: null }
    },
    requiredConfiguration: { missing: [] },
    storage: { secretVaultReady: false },
    ...overrides
  };
}

function schedulerStatus(overrides = {}) {
  return {
    ok: true,
    state: "healthy",
    controlState: "running",
    enabled: true,
    lock: null,
    limits: { maxTasksPerTick: 1, maxTickDurationMs: 180_000, maxTaskDurationMs: 120_000 },
    lastRun: { runId: TICK_ID, outcome: "ok" },
    ...overrides
  };
}

function missionRecord({ status = "completed" } = {}) {
  return {
    missionId: MISSION_ID,
    id: MISSION_ID,
    project: "staging-acceptance",
    objective: "Analyse the repository tests tree",
    status,
    createdAt: "2026-12-10T00:02:00.000Z",
    updatedAt: "2026-12-10T00:03:00.000Z",
    tasks: [
      {
        id: "t1",
        title: "Analyse the repository tests tree",
        status: status === "completed" ? "completed" : "running",
        attempts: 1,
        agentId: "worker-engineering",
        assignmentId: "asg_0101",
        verifierAgentId: "worker-verifier",
        leaseId: "lse_gate2r",
        evidence: ["eng.files=308", "eng.tree_sha256=abc"],
        verificationEvidence: [
          "verifier:recomputed=true",
          "verifier:evidence_match=true",
          "verifier:tests_consistent=true"
        ],
        tests: { ran: 0, passed: 0, failed: 0 },
        error: null
      }
    ]
  };
}

function missionEvents({ extraAssigned = 0, completedAt = "2026-12-10T00:03:00.000Z", includeCompletion = true } = {}) {
  const events = [
    { seq: 1, at: "2026-12-10T00:02:00.000Z", type: "mission.planned", payload: { tasks: 1 } },
    { seq: 2, at: "2026-12-10T00:02:05.000Z", type: "mission.resumed", payload: { status: "planned" } },
    { seq: 3, at: "2026-12-10T00:02:06.000Z", type: "mission.run", payload: { status: "running" } },
    { seq: 4, at: "2026-12-10T00:02:10.000Z", type: "task.assigned", payload: { taskId: "t1", agentId: "worker-engineering", assignmentId: "asg_0101" } }
  ];
  for (let index = 0; index < extraAssigned; index += 1) {
    events.push({ seq: 5 + index, at: "2026-12-10T00:02:11.000Z", type: "task.assigned", payload: { taskId: "t1", agentId: "worker-engineering", assignmentId: "asg_0102" } });
  }
  events.push({ seq: 10, at: "2026-12-10T00:02:50.000Z", type: "task.verified", payload: { taskId: "t1", agentId: "worker-engineering", assignmentId: "asg_0101", verifier: "worker-verifier", tests: { ran: 0, passed: 0, failed: 0 } } });
  if (includeCompletion) events.push({ seq: 11, at: completedAt, type: "mission.completed", payload: { tasks: 1 } });
  return events;
}

function ledgerRow(overrides = {}) {
  return {
    run_id: TICK_ID,
    lane: "nexus_tick",
    owner: "bounded-scheduler",
    started_at: "2026-12-10T00:01:30.000Z",
    finished_at: "2026-12-10T00:03:01.000Z",
    outcome: "ok",
    stage: "complete",
    code: null,
    detail: null,
    tasks_claimed: 1,
    tasks_completed: 1,
    tasks_failed: 0,
    ...overrides
  };
}

function fakeD1({ ledger = [ledgerRow()], state = { id: "global", enabled: 1, interval_ms: 300000, consecutive_failures: 0, lock_owner: null, lock_expires_at: null, updated_at: "2026-12-10T00:03:02.000Z" }, control = { id: "global", state: "running", limits_json: JSON.stringify({ maxTickDurationMs: 180_000, maxTaskDurationMs: 120_000 }), version: 2, updated_at: "2026-12-10T00:00:00.000Z" }, assignments = [{ id: "asg_0101", task_id: MISSION_ID + ".t1", agent_id: "worker-engineering", state: "completed", attempts: 1 }], missions = [{ id: MISSION_ID, project: "staging-acceptance", status: "completed", created_at: "2026-12-10T00:02:00.000Z", updated_at: "2026-12-10T00:03:00.000Z" }] } = {}) {
  return {
    async query(sql) {
      assertSelect(sql);
      if (sql.includes("habitat_ax_tick_runs")) return ledger;
      if (sql.includes("habitat_ax_scheduler_state")) return state ? [state] : [];
      if (sql.includes("habitat_ax_execution_control")) return control ? [control] : [];
      if (sql.includes("habitat_ax_missions")) return missions;
      if (sql.includes("habitat_ax_worker_assignments")) return assignments;
      throw new Error("unexpected query: " + sql);
    }
  };
}

function router({ tick = { ok: true, tickId: TICK_ID, ran: true, bounded: { outcome: "ok" } }, mission = missionRecord(), events = missionEvents(), status = stagingStatus(), scheduler = schedulerStatus(), notifications = { ok: true, notifications: [], externalTransport: false }, missionFailure = null } = {}) {
  const calls = [];
  const fetchJson = async (url, init = {}) => {
    calls.push(String(url));
    if (url.endsWith("/system/status")) return { ok: true, status: 200, json: status };
    if (url.includes("/ax/command/scheduler/status")) return { ok: true, status: 200, json: scheduler };
    if (url.includes("/ax/command/notifications")) return notifications ? { ok: true, status: 200, json: notifications } : { ok: false, status: 503, json: { ok: false, code: "notifications_not_configured" } };
    if (url.includes("/ax/missions/")) {
      if (missionFailure) return missionFailure;
      return { ok: true, status: 200, json: { ok: true, mission, events } };
    }
    return { ok: false, status: 404, json: { ok: false, code: "not_found" } };
  };
  fetchJson.calls = calls;
  return fetchJson;
}

async function fixture({ tickResponse, httpCode = "200", tickError = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gate2r-evidence-"));
  const tickFile = path.join(dir, "tick-response.json");
  const httpFile = path.join(dir, "tick-http.txt");
  const errorFile = path.join(dir, "tick-error.txt");
  await writeFile(tickFile, JSON.stringify(tickResponse ?? { ok: true, tickId: TICK_ID, ran: true, bounded: { outcome: "ok" } }), "utf8");
  await writeFile(httpFile, httpCode, "utf8");
  if (tickError) await writeFile(errorFile, tickError, "utf8");
  return { dir, out: path.join(dir, "evidence"), tickFile, httpFile, errorFile };
}

async function bundleFile(out) {
  return JSON.parse(await readFile(path.join(out, "evidence.json"), "utf8"));
}

test("a clean tick, verified mission and closed ledger are accepted and written", async () => {
  const f = await fixture();
  try {
    const fetchJson = router();
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1(),
      fetchJson
    });
    assert.equal(bundle.verdict.state, "ACCEPTED");
    assert.equal(bundle.verdict.accepted, true);
    assert.equal(bundle.verdict.evidenceComplete, true);
    assert.equal(bundle.reconciliation.ledgerClosedAfterCompletion, true);
    assert.equal(bundle.verdict.tick.tickId, TICK_ID);
    assert.equal(bundle.verdict.ledgerMatches, true);
    const written = await bundleFile(f.out);
    assert.equal(written.verdict.accepted, true);
    assert.equal(written.mission.id, MISSION_ID);
    assert.equal(written.verification.state, "VERIFIED_INDEPENDENT_RESULT");
    assert.ok(!fetchJson.calls.some((url) => url.includes("habitat-1.onrender.com")));
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("a failed tick still writes the bundle and can never read as a pass", async () => {
  const f = await fixture({
    httpCode: "500",
    tickResponse: { ok: false, code: "duration_exceeded", tickId: TICK_ID, ran: true, outcome: "interrupted" }
  });
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1({
        ledger: [ledgerRow({ outcome: "interrupted", stage: "run", code: "duration_exceeded", detail: "duration_exceeded", finished_at: "2026-12-10T00:02:58.000Z" })]
      }),
      fetchJson: router()
    });
    assert.equal(bundle.verdict.state, "FAILED");
    assert.equal(bundle.verdict.accepted, false);
    assert.ok(bundle.verdict.reasons.includes("tick_http_500"));
    assert.ok(bundle.verdict.reasons.includes("tick_duration_exceeded"));
    assert.ok(bundle.verdict.reasons.includes("ledger_interrupted"));
    assert.ok(bundle.verdict.reasons.includes("ledger_closed_before_mission_completed"));
    const written = await bundleFile(f.out);
    assert.equal(written.verdict.accepted, false);
    assert.equal(written.reconciliation.ledgerClosedAfterCompletion, false);
    assert.equal(written.reconciliation.deadlineExceeded, true);
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("a lost tick response is inconclusive, even when the ledger says ok", async () => {
  const f = await fixture({ httpCode: "0", tickError: "curl: (28) Operation timed out" });
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      tickResponseFile: null,
      tickHttpFile: f.httpFile,
      tickErrorFile: f.errorFile,
      outDir: f.out,
      d1: fakeD1(),
      fetchJson: router()
    });
    assert.equal(bundle.verdict.state, "INCONCLUSIVE");
    assert.equal(bundle.verdict.accepted, false);
    assert.ok(bundle.verdict.reasons.includes("tick_request_failed"));
    assert.ok(bundle.verdict.reasons.includes("evidence_incomplete:tick"));
    const written = await bundleFile(f.out);
    assert.equal(written.tick.response, null);
    assert.equal(written.ledger.outcome, "ok");
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("an unreadable mission read still records every other section and fails", async () => {
  const f = await fixture();
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1(),
      fetchJson: router({ missionFailure: { ok: false, status: 500, json: { ok: false, code: "mission_read_failed" } } })
    });
    assert.equal(bundle.verdict.accepted, false);
    assert.equal(bundle.sections.mission.ok, false);
    assert.ok(bundle.verdict.reasons.includes("evidence_incomplete:mission"));
    assert.equal(bundle.sections.ledger.ok, true);
    assert.equal(bundle.sections.schedulerState.ok, true);
    const written = await bundleFile(f.out);
    assert.equal(written.verdict.evidenceComplete, false);
    assert.ok(Array.isArray(written.reconciliation.openRuns));
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("unsettled work and a held lock fail acceptance", async () => {
  const f = await fixture();
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1({
        ledger: [ledgerRow({ outcome: "interrupted", code: "duration_exceeded", detail: "duration_exceeded; unsettled" })],
        state: { id: "global", enabled: 1, interval_ms: 300000, consecutive_failures: 1, lock_owner: "scheduler:live", lock_expires_at: "2026-12-10T00:05:00.000Z", updated_at: "2026-12-10T00:03:02.000Z" }
      }),
      fetchJson: router({ scheduler: schedulerStatus({ lock: "scheduler:live" }) })
    });
    assert.equal(bundle.verdict.accepted, false);
    assert.ok(bundle.verdict.reasons.includes("unsettled_work"));
    assert.ok(bundle.verdict.reasons.includes("scheduler_lock_held"));
    assert.ok(bundle.verdict.reasons.includes("scheduler_state_lock_held"));
    assert.equal(bundle.reconciliation.unsettled, true);
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("assignment rows are matched by durable assignment id when missions share task id t1", async () => {
  const f = await fixture();
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1({
        assignments: [
          { id: "asg_0101", task_id: MISSION_ID + ".t1", agent_id: "worker-engineering", state: "completed", attempts: 1 },
          { id: "asg_other", task_id: "msn_another_mission.t1", agent_id: "worker-engineering", state: "completed", attempts: 1 }
        ]
      }),
      fetchJson: router()
    });
    assert.equal(bundle.verdict.accepted, true);
    assert.equal(bundle.verdict.evidenceComplete, true);
    assert.ok(!bundle.verdict.reasons.some((reason) => reason.startsWith("assignment_rows:t1:")));
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("missing required evidence sections can never be accepted", () => {
  const verdict = evaluateEvidence({
    sections: {},
    tick: { httpStatus: 200, response: { ok: true, tickId: TICK_ID, ran: true, bounded: { outcome: "ok" } } },
    ledger: ledgerRow(),
    mission: missionRecord(),
    missionClass: { state: "VERIFIED_INDEPENDENT_RESULT" },
    events: missionEvents(),
    assignments: [{ id: "asg_0101", task_id: MISSION_ID + ".t1", attempts: 1 }],
    schedulerStatus: schedulerStatus(),
    schedulerState: { lock_owner: null },
    control: { state: "running" },
    staging: stagingStatus(),
    requireMission: true
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.evidenceComplete, false);
  for (const name of ["staging", "scheduler", "tick", "ledger", "schedulerState", "control", "mission", "assignments"]) {
    assert.ok(verdict.reasons.includes("evidence_incomplete:" + name));
  }
});

test("duplicate execution evidence fails acceptance", async () => {
  const f = await fixture();
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      missionId: MISSION_ID,
      requireMission: true,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1({
        assignments: [
          { id: "asg_0101", task_id: MISSION_ID + ".t1", agent_id: "worker-engineering", state: "completed", attempts: 1 },
          { id: "asg_0102", task_id: MISSION_ID + ".t1", agent_id: "worker-engineering", state: "completed", attempts: 1 }
        ]
      }),
      fetchJson: router({ events: missionEvents({ extraAssigned: 1 }) })
    });
    assert.equal(bundle.verdict.accepted, false);
    assert.equal(bundle.verdict.duplicateExecution, true);
    assert.ok(bundle.verdict.reasons.some((reason) => reason.startsWith("assignment_event_count:t1:2")));
    assert.ok(!bundle.verdict.reasons.some((reason) => reason.startsWith("assignment_rows:t1:2")));
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("a maintenance-only tick needs no mission when the dispatch asked for none", async () => {
  const f = await fixture();
  try {
    const bundle = await collectEvidence({
      base: STAGING,
      token: "test-token",
      requireMission: false,
      expectedCommit: COMMIT,
      tickResponseFile: f.tickFile,
      tickHttpFile: f.httpFile,
      outDir: f.out,
      d1: fakeD1(),
      fetchJson: router({ mission: null, events: [] })
    });
    assert.equal(bundle.verdict.accepted, true);
    assert.equal(bundle.verdict.state, "ACCEPTED");
    assert.ok(bundle.verdict.notes.some((note) => note.includes("no mission")));
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("staging D1 access refuses anything but a SELECT and the production database", async () => {
  assert.equal(assertSelect("  SELECT run_id FROM habitat_ax_tick_runs"), "SELECT run_id FROM habitat_ax_tick_runs");
  for (const statement of ["DELETE FROM habitat_ax_tick_runs", "UPDATE habitat_ax_tick_runs SET outcome = 'ok'", "PRAGMA table_info(habitat_ax_missions)", ""]) {
    assert.throws(() => assertSelect(statement), (error) => error.code === "select_only");
  }
  assert.equal(stagingDatabaseRefusal("3a906029-bc64-4e2a-b648-163e34a2d502"), "refuses_production_database");
  assert.equal(stagingDatabaseRefusal("0fdf1ac9-65a3-4e83-8042-f3fa52282068"), null);
  assert.equal(stagingDatabaseRefusal(""), "staging_database_required");
  assert.throws(
    () => createD1Client({ account: "acc", token: "tok", database: "3a906029-bc64-4e2a-b648-163e34a2d502" }),
    (error) => error.code === "refuses_production_database"
  );
  const client = createD1Client({
    account: "acc",
    token: "tok",
    database: "0fdf1ac9-65a3-4e83-8042-f3fa52282068",
    fetchJson: async () => ({ ok: false, status: 403, json: { success: false, errors: [{ message: "denied" }] } })
  });
  await assert.rejects(() => client.query("SELECT 1"), /staging D1 query failed/);
});

test("the command line refuses a production host and a missing credential before any request", async () => {
  let calls = 0;
  const fetchJson = async () => {
    calls += 1;
    return { ok: true, status: 200, json: {} };
  };
  const refusedTarget = await main(
    ["--base", "https://habitat-1.onrender.com", "--out", DEFAULT_EVIDENCE_DIR],
    { HABITAT_AX_COMMAND_TOKEN: "test-token", HABITAT_STAGING_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068" },
    { fetchJson }
  );
  assert.equal(refusedTarget, 3);
  const refusedCredential = await main(
    ["--base", STAGING],
    { HABITAT_STAGING_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068" },
    { fetchJson }
  );
  assert.equal(refusedCredential, 2);
  assert.equal(calls, 0);
});

test("a failing read through the command line still writes the bundle and exits non-zero", async () => {
  const f = await fixture({
    httpCode: "500",
    tickResponse: { ok: false, code: "duration_exceeded", tickId: TICK_ID, ran: true }
  });
  try {
    const code = await main(
      ["--base", STAGING, "--tick-response", f.tickFile, "--tick-http", f.httpFile, "--mission", MISSION_ID, "--require-mission", "--out", f.out],
      {
        HABITAT_AX_COMMAND_TOKEN: "test-token",
        HABITAT_STAGING_D1_DATABASE_ID: "0fdf1ac9-65a3-4e83-8042-f3fa52282068"
      },
      {
        fetchJson: router(),
        d1: fakeD1({ ledger: [ledgerRow({ outcome: "interrupted", code: "duration_exceeded", detail: "duration_exceeded" })] })
      }
    );
    assert.equal(code, 1);
    const written = await bundleFile(f.out);
    assert.equal(written.verdict.accepted, false);
    assert.equal(written.verdict.state, "FAILED");
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("the Gate 2R workflow saves the tick body and collects evidence after a failure", async () => {
  const workflow = await readFile(new URL("../.github/workflows/staging-scheduler-tick.yml", import.meta.url), "utf8");
  // The tick step writes the response before it can fail, so the request body is not lost.
  assert.match(workflow, /-o "\$\{dir\}\/tick-response\.json"/);
  assert.match(workflow, /printf '%s' "\$\{code:-0\}" > "\$\{dir\}\/tick-http-code\.txt"/);
  assert.match(workflow, /\[\s+"\$\{tick_ok\}" = "true" \]/);
  // Evidence, mission verification and upload run even when an earlier step failed.
  assert.match(workflow, /name: Collect Gate 2R evidence \(runs even when the tick failed\)\n\s+if: always\(\)/);
  assert.match(workflow, /name: Read the mission result and its independent verification\n\s+if: always\(\)/);
  assert.match(workflow, /name: Upload the mission evidence\n\s+if: always\(\)/);
  assert.match(workflow, /node scripts\/staging-tick-evidence\.mjs "\$\{args\[@\]\}"/);
  assert.match(workflow, /--require-mission/);
  assert.match(workflow, /--max-time 240/);
  // The collector step must use the exact expected-commit variable it exports; with set -u,
  // a mismatch would abort before evidence collection starts.
  assert.ok(workflow.includes("HABITAT_EXPECTED_STAGING_COMMIT: ${{ vars.HABITAT_EXPECTED_STAGING_COMMIT }}"));
  assert.ok(workflow.includes('--expected-commit "${HABITAT_EXPECTED_STAGING_COMMIT}"'));
});

test("evaluateEvidence keeps the tick verdict separate from the mission verdict", () => {
  const verdict = evaluateEvidence({
    sections: { staging: { ok: true }, scheduler: { ok: true }, tick: { ok: true }, ledger: { ok: true }, schedulerState: { ok: true }, control: { ok: true } },
    tick: { httpStatus: 200, response: { ok: true, tickId: TICK_ID, ran: true, bounded: { outcome: "ok" } } },
    ledger: ledgerRow(),
    mission: missionRecord(),
    missionClass: { state: "DEGRADED", code: "verification_not_independent" },
    events: missionEvents(),
    assignments: [{ id: "asg_0101", task_id: MISSION_ID + ".t1", attempts: 1 }],
    schedulerStatus: schedulerStatus(),
    schedulerState: { lock_owner: null },
    control: { state: "running" },
    staging: stagingStatus(),
    requireMission: true
  });
  assert.equal(verdict.tick.ok, true);
  assert.equal(verdict.state, "FAILED");
  assert.equal(verdict.accepted, false);
  assert.ok(verdict.reasons.includes("mission_not_verified"));
});
