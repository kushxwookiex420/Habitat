import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { activeAdmissions, admitOnce, sweepAdmissions } from "../ax-admission.mjs";
import { CheckpointConflict, createQueryCheckpoints } from "../ax-checkpoint-d1.mjs";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { summarizeProviderReadiness } from "../activation-readiness.mjs";
import { runTick } from "../scripts/nexus-tick.mjs";
import { enableTestExecutionControls } from "./helpers/enable-test-execution-controls.mjs";
import { enableTestExecutionControls } from "./helpers/enable-test-execution-controls.mjs";

/**
 * The recovery loop as it is actually mounted on the one-shot NEXUS tick, exercised through real
 * code over SQLite behind the D1 HTTP shape: admission sweeping, durable checkpoints at the verified
 * boundary, and resume after an interruption. NOT a live Cloudflare D1 test.
 */

const MIGRATIONS = ["0025_ax_task_deliveries.sql", "0026_ax_run_checkpoints.sql", "0027_ax_wake_admissions.sql"];
const CREDS = {
  CLOUDFLARE_ACCOUNT_ID: "acct-recovery",
  HABITAT_D1_DATABASE_ID: "db-recovery-0001",
  HABITAT_D1_API_TOKEN: "d1_token_recovery_" + "x".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
};
const quiet = { log() {}, warn() {}, error() {} };

function sqlite({ withCheckpoints = true } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of MIGRATIONS) {
    if (!withCheckpoints && file.includes("0026")) continue;
    db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  }
  const rowQuery = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  return { db, rowQuery, fetchImpl };
}

function delivery(db, { id, state, updatedAt = new Date().toISOString() }) {
  db.prepare(
    "INSERT INTO habitat_ax_task_deliveries (delivery_id, source, github_delivery_id, actor_id, issue_number, kind, directive, state, attempts, created_at, updated_at) " +
    "VALUES (?, 'github', ?, '1', 149, 'comment', '/habitat-task queue.inspect', ?, 0, ?, ?)"
  ).run(id, "gh_" + id, state, updatedAt, updatedAt);
}

function queuedTask(id, { adapter = "runtime.health" } = {}) {
  const at = new Date().toISOString();
  return {
    id, objective: "report runtime health", role: "ax", requestedBy: "ax",
    status: "queued", adapter, attempts: 0, createdAt: at, updatedAt: at, history: []
  };
}

/* ------------------------------------------------ wake admissions ------------------------------------------------ */

test("a sweep closes a finished task's admission and claims an executable one", async () => {
  const { db, rowQuery } = sqlite();
  delivery(db, { id: "del_done", state: "completed" });
  delivery(db, { id: "del_running", state: "running" });
  await admitOnce({ query: rowQuery, agentId: "agent-a", admissionKey: "k-done", taskId: "del_done" });
  await admitOnce({ query: rowQuery, agentId: "agent-b", admissionKey: "k-run", taskId: "del_running" });

  const first = await sweepAdmissions({ query: rowQuery });
  assert.equal(first.ok, true);
  assert.equal(first.scanned, 2);
  assert.equal(first.completed, 1);
  assert.equal(first.claimed, 1);
  assert.equal(first.abandoned, 0);

  const closed = db.prepare("SELECT state, attempts FROM habitat_ax_wake_admissions WHERE task_id = 'del_done'").get();
  assert.equal(closed.state, "completed");
  assert.equal(closed.attempts, 1, "the transition is counted, not silent");
  assert.equal((await activeAdmissions({ query: rowQuery, agentId: "agent-a" })), 0, "a finished task frees its agent");
  assert.equal((await activeAdmissions({ query: rowQuery, agentId: "agent-b" })), 1);

  // Idempotent: the second pass finds the claimed row already in its mapped state and rewrites nothing.
  const second = await sweepAdmissions({ query: rowQuery });
  assert.equal(second.completed, 0);
  assert.equal(second.claimed, 0);
  assert.equal(second.skipped, 1);
  assert.equal((await activeAdmissions({ query: rowQuery, agentId: "agent-b" })), 1);
});

test("a re-queued task returns its admission from claimed to admitted", async () => {
  const { db, rowQuery } = sqlite();
  delivery(db, { id: "del_retry", state: "queued" });
  await admitOnce({ query: rowQuery, agentId: "agent-retry", admissionKey: "k-retry", taskId: "del_retry" });
  db.prepare("UPDATE habitat_ax_wake_admissions SET state = 'claimed' WHERE task_id = 'del_retry'").run();

  const report = await sweepAdmissions({ query: rowQuery });
  assert.equal(report.ok, true);
  assert.equal(report.scanned, 1);
  assert.equal(report.skipped, 0);
  const row = db.prepare("SELECT state FROM habitat_ax_wake_admissions WHERE task_id = 'del_retry'").get();
  assert.equal(row.state, "admitted", "the admission must reflect that the task is eligible to be claimed again");
});

test("terminal task states map onto terminal admission states", async () => {
  const { db, rowQuery } = sqlite();
  const cases = [["del_failed", "failed", "failed"], ["del_blocked", "blocked", "blocked"], ["del_cancel", "cancelled", "cancelled"]];
  for (const [id, taskState] of cases) delivery(db, { id, state: taskState });
  for (const [id] of cases) await admitOnce({ query: rowQuery, agentId: "agent-" + id, admissionKey: "k-" + id, taskId: id });

  await sweepAdmissions({ query: rowQuery });
  for (const [id, , expected] of cases) {
    const row = db.prepare("SELECT state FROM habitat_ax_wake_admissions WHERE task_id = ?").get(id);
    assert.equal(row.state, expected, id);
  }
});

test("an admission whose task vanished becomes a durable failure only after the grace window", async () => {
  const { db, rowQuery } = sqlite();
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  await admitOnce({ query: rowQuery, agentId: "agent-orphan", admissionKey: "k-orphan", taskId: "del_missing", now: old });

  const fresh = await sweepAdmissions({
    query: rowQuery,
    abandonedAfterMs: 60_000,
    now: () => new Date(Date.parse(old) + 30_000).toISOString()
  });
  assert.equal(fresh.abandoned, 0, "a recent admission is not declared lost");
  assert.equal(fresh.skipped, 1);
  assert.equal(db.prepare("SELECT state FROM habitat_ax_wake_admissions").get().state, "admitted");

  const later = await sweepAdmissions({
    query: rowQuery,
    abandonedAfterMs: 60_000,
    now: () => new Date(Date.parse(old) + 120_000).toISOString()
  });
  assert.equal(later.abandoned, 1);
  assert.equal(later.abandonReasons.task_missing, 1);
  const row = db.prepare("SELECT state FROM habitat_ax_wake_admissions").get();
  assert.equal(row.state, "failed", "a lost admission is recorded, never deleted");
});

test("a missing admission ledger is reported instead of thrown", async () => {
  const rowQuery = async () => { throw new Error("no such table: habitat_ax_wake_admissions"); };
  const report = await sweepAdmissions({ query: rowQuery });
  assert.equal(report.ok, false);
  assert.equal(report.code, "admission_ledger_unavailable");
});

/* --------------------------------------------------- checkpoints --------------------------------------------------- */

test("the query-backed checkpoint store persists, deduplicates and refuses a foreign owner", async () => {
  const { rowQuery } = sqlite();
  const store = createQueryCheckpoints({ query: rowQuery, now: () => "2026-12-06T00:00:00.000Z" });
  assert.deepEqual(await store.verify(), { ok: true });

  const first = await store.save({ threadId: "task-1", checkpointId: "task-1:verified", owner: "nexus:command-lane", step: "verified", payload: { adapter: "runtime.health" } });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);

  const again = await store.save({ threadId: "task-1", checkpointId: "task-1:verified", owner: "nexus:command-lane", step: "verified" });
  assert.equal(again.duplicate, true, "the same boundary is written once");

  const loaded = await store.load("task-1");
  assert.equal(loaded.step, "verified");
  assert.equal(loaded.payload.adapter, "runtime.health");
  assert.equal(loaded.owner, "nexus:command-lane");

  await assert.rejects(
    () => store.save({ threadId: "task-1", checkpointId: "task-1:other", owner: "someone-else", step: "verified" }),
    CheckpointConflict
  );
  const history = await store.history("task-1");
  assert.equal(history.length, 1);
});

test("an unmigrated database makes verify fail, which is what the tick reports", async () => {
  const { rowQuery } = sqlite({ withCheckpoints: false });
  const store = createQueryCheckpoints({ query: rowQuery });
  await assert.rejects(() => store.verify(), /no such table/i);
});

/* ------------------------------------------------ mounted on the tick ------------------------------------------------ */

test("a tick writes a verified checkpoint before completing the task", async () => {
  const d1 = sqlite();
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_ckpt_save"));

  let ran = 0;
  const adapters = {
    "runtime.health": async () => {
      ran += 1;
      return { ok: true, summary: "runtime healthy", evidence: ["runtime: ok"] };
    }
  };

  await enableTestExecutionControls({ query: d1.rowQuery });
  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(ran, 1);
  assert.equal(report.checkpoints.mounted, true);
  assert.equal(report.checkpoints.store, "d1");
  assert.equal(report.checkpoints.saved, 1);
  assert.equal(report.checkpoints.resumed, 0);
  assert.equal(report.admissions.ok, true, "the sweep ran; an empty ledger is not a failure");
  assert.equal(report.admissions.scanned, 0);

  const row = d1.db.prepare("SELECT step, owner, payload FROM habitat_ax_run_checkpoints WHERE thread_id = 'cmd_ckpt_save'").get();
  assert.equal(row.step, "verified");
  assert.equal(row.owner, "nexus:command-lane");
  assert.equal(JSON.parse(row.payload).result.summary, "runtime healthy");
});

test("a tick resumes a verified checkpoint without running the adapter again", async () => {
  const d1 = sqlite();
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_ckpt_resume"));

  // A previous process produced verified evidence and died before completing the task.
  const store = createQueryCheckpoints({ query: d1.rowQuery });
  await store.save({
    threadId: "cmd_ckpt_resume",
    checkpointId: "cmd_ckpt_resume:verified",
    owner: "nexus:command-lane",
    step: "verified",
    state: { adapter: "runtime.health" },
    payload: {
      adapter: "runtime.health",
      result: { summary: "resumed from checkpoint", decisions: [], blockers: [], evidence: ["runtime: resumed"] }
    }
  });

  let ran = 0;
  const adapters = { "runtime.health": async () => { ran += 1; throw new Error("the adapter must not run twice"); } };

  await enableTestExecutionControls({ query: d1.rowQuery });
  const { exitCode, report } = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(ran, 0, "the adapter was not invoked again");
  assert.equal(report.tick.completed, 1);
  assert.equal(report.checkpoints.resumed, 1);
  const stored = await repository.get("cmd_ckpt_resume");
  assert.equal(stored.status, "done");
  assert.ok(stored.result.evidence.includes("runtime: resumed"));

  // Nothing is left to claim, so a second tick is idle and does not re-run the work.
  await enableTestExecutionControls({ query: d1.rowQuery });
  const second = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters });
  assert.equal(second.report.tick.claimed, 0);
  assert.equal(ran, 0);
});

test("a tick on an unmigrated database reports checkpoints absent and still executes", async () => {
  const d1 = sqlite({ withCheckpoints: false });
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_ckpt_absent"));

  await enableTestExecutionControls({ query: d1.rowQuery });
  const { exitCode, report } = await runTick({
    env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet,
    adapters: { "runtime.health": async () => ({ ok: true, summary: "runtime healthy", evidence: ["runtime: ok"] }) }
  });

  assert.equal(exitCode, 0, JSON.stringify(report));
  assert.equal(report.checkpoints.mounted, false);
  assert.equal(report.checkpoints.reason, "checkpoint_schema_missing");
  assert.equal(report.tick.completed, 1, "an older schema never blocks execution");
});

/* ------------------------------------------------- provider reporting ------------------------------------------------ */

test("a configured free provider is reported as a free route, not as a paid one", () => {
  const geminiOnly = summarizeProviderReadiness({ env: { GEMINI_API_KEY: "g".repeat(40) } });
  assert.equal(geminiOnly.activeProvider, "gemini");
  assert.equal(geminiOnly.freeRoute, true, "Gemini is declared free; OpenRouter is not the only free route");

  const openrouter = summarizeProviderReadiness({ env: { OPENROUTER_API_KEY: "o".repeat(40) } });
  assert.equal(openrouter.activeProvider, "openrouter");
  assert.equal(openrouter.freeRoute, true);

  // A paid provider stays a paid route even when it is the active one.
  const paid = summarizeProviderReadiness({ env: { CEREBRAS_API_KEY: "c".repeat(40), HABITAT_ALLOW_PAID_PROVIDERS: "true" } });
  assert.equal(paid.activeProvider, "cerebras");
  assert.equal(paid.freeRoute, false);

  const none = summarizeProviderReadiness({ env: {} });
  assert.equal(none.activeProvider, null);
  assert.equal(none.freeRoute, false);
});


test("a tick does not complete a task when checkpoint persistence fails", async () => {
  const d1 = sqlite();
  const repository = createD1CommandTaskRepository({
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID, databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN, fetchImpl: d1.fetchImpl
  });
  await repository.initialize();
  await repository.create(queuedTask("cmd_ckpt_write_failure"));

  let ran = 0;
  const checkpoints = {
    async load() { return null; },
    async save() { throw new Error("checkpoint write unavailable"); }
  };
  const adapters = {
    "runtime.health": async () => {
      ran += 1;
      return { ok: true, summary: "runtime healthy", evidence: ["runtime: ok"] };
    }
  };

  await enableTestExecutionControls({ query: d1.rowQuery });
  const { report } = await runTick({
    env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet, adapters, checkpoints
  });

  assert.equal(ran, 1);
  assert.equal(report.checkpoints.mounted, true);
  assert.equal(report.checkpoints.failed, 1);
  assert.equal(report.tick.completed, 0, "a task cannot complete without its durable checkpoint");
  const stored = await repository.get("cmd_ckpt_write_failure");
  assert.notEqual(stored.status, "done");
  assert.equal(
    d1.db.prepare("SELECT checkpoint_id FROM habitat_ax_run_checkpoints WHERE thread_id = 'cmd_ckpt_write_failure'").get(),
    undefined
  );
});
