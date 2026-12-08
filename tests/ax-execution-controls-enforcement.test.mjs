import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runTick } from "../scripts/nexus-tick.mjs";
import { createD1CommandTaskRepository } from "../d1-command-task-repository.mjs";
import { createD1Query, createD1RowQuery, createNexusWorker, NEXUS_HEARTBEAT_TABLE_SQL } from "../nexus-runtime.mjs";
import { createExecutionControls } from "../ax-execution-controls.mjs";
import { createQueryControlRepository } from "../ax-control-repository.mjs";
import { createUniversalCommandEngine } from "../universal-command-engine.mjs";
import { createToolRegistry } from "../tool-registry.mjs";
import { buildReadOnlyNexusAdapters, READ_ONLY_ADAPTER_PREFIXES } from "../nexus-adapter-registration.mjs";

/**
 * Enforcement, not status fields: a pause or stop written through the durable control plane must
 * change what the real tick path claims, and a consequential adapter must be refused before it runs.
 *
 * Storage is SQLite behind the repository's real D1 HTTP shape. This is NOT a live Cloudflare D1
 * test: it proves the code path, not a deployment.
 */

const CREDS = {
  CLOUDFLARE_ACCOUNT_ID: "acct-control",
  HABITAT_D1_DATABASE_ID: "db-control-0001",
  HABITAT_D1_API_TOKEN: "d1_token_control_" + "x".repeat(20),
  NEXUS_RUNTIME_ENABLED: "true"
};

const quiet = { log() {}, warn() {}, error() {} };

function sqliteD1() {
  const db = new DatabaseSync(":memory:");
  const fetchImpl = async (_url, init = {}) => {
    const { sql, params = [] } = JSON.parse(init.body || "{}");
    const rows = db.prepare(sql).all(...params);
    return { ok: true, status: 200, async json() { return { success: true, result: [{ results: rows }] }; } };
  };
  const config = {
    accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
    databaseId: CREDS.HABITAT_D1_DATABASE_ID,
    apiToken: CREDS.HABITAT_D1_API_TOKEN,
    fetchImpl
  };
  return {
    db,
    fetchImpl,
    repository: createD1CommandTaskRepository(config),
    query: createD1Query(config),
    controls: createExecutionControls({ repository: createQueryControlRepository({ query: createD1RowQuery(config) }) })
  };
}

function queuedTask(id, { adapter = "runtime.health" } = {}) {
  const at = new Date().toISOString();
  return {
    id,
    objective: "report runtime health",
    role: "ax",
    requestedBy: "ax",
    status: "queued",
    adapter,
    attempts: 0,
    createdAt: at,
    updatedAt: at,
    history: []
  };
}

test("a durable pause refuses the claim and leaves the queued task untouched", async () => {
  const d1 = sqliteD1();
  await d1.repository.initialize();
  await d1.controls.initialize();
  await d1.repository.create(queuedTask("cmd_paused"));
  const paused = await d1.controls.pause({ by: "owner", reason: "test pause" });
  assert.equal(paused.ok, true);

  const blocked = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(blocked.exitCode, 4, JSON.stringify(blocked.report));
  assert.equal(blocked.report.state, "control_blocked");
  assert.equal(blocked.report.tick.skipped, true);
  assert.equal(blocked.report.tick.reason, "paused");
  assert.equal(blocked.report.tick.claimed, 0);
  assert.equal((await d1.repository.get("cmd_paused")).status, "queued", "no work was corrupted");

  // Resume is enforced by the same row, read by the same tick path.
  await d1.controls.resume({ by: "owner" });
  const ran = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(ran.exitCode, 0, JSON.stringify(ran.report));
  assert.equal(ran.report.tick.claimed, 1);
  assert.equal((await d1.repository.get("cmd_paused")).status, "done");
});

test("a pause that lands between the claim gate and the claim returns the task unexecuted", async () => {
  const d1 = sqliteD1();
  d1.db.exec(NEXUS_HEARTBEAT_TABLE_SQL);
  await d1.repository.initialize();
  await d1.repository.create(queuedTask("cmd_race"));

  // Models the real race: the gate authorises on `running`, then the owner's pause lands while the
  // claim write is in flight. The control plane is readable throughout - only its state changed.
  let pausedAfterGate = false;
  let flipped = false;
  const controls = {
    async snapshot() { return { ok: true, state: pausedAfterGate ? "paused" : "running", limits: {} }; },
    async gateClaim() { if (!flipped) { flipped = true; pausedAfterGate = true; } return { ok: true }; },
    async gateTask() { return { ok: true }; },
    retryDecision() { return { nextDelayMs: 0 }; }
  };
  const runs = [];
  // The real read-only adapter, wrapped only to count invocations: the resumed run must produce the
  // same evidence a normal tick would, not a stubbed success.
  const baseAdapters = buildReadOnlyNexusAdapters({
    rootDir: process.cwd(),
    allowedPrefixes: READ_ONLY_ADAPTER_PREFIXES,
    taskRepository: d1.repository,
    d1Query: d1.query
  });
  const health = baseAdapters["runtime.health"];
  const adapters = { ...baseAdapters, "runtime.health": async input => { runs.push(1); return health(input); } };
  const worker = createNexusWorker({
    repository: d1.repository,
    engine: createUniversalCommandEngine({ repository: d1.repository, registry: createToolRegistry({ env: {} }) }),
    query: d1.query,
    adapters,
    controls,
    workerId: "nexus-race",
    pollMs: 1000,
    leaseMs: 60_000,
    now: () => new Date().toISOString(),
    log: quiet
  });

  const report = await worker.tick();
  assert.equal(runs.length, 0, "no adapter ran after the pause landed");
  assert.equal(report.skipped, true);
  assert.equal(report.reason, "control_paused");
  assert.equal(report.claimed, 0);

  const stored = await d1.repository.get("cmd_race");
  assert.equal(stored.status, "queued", "the task is back in the queue, not failed or cancelled");
  assert.equal(stored.fence ?? null, null, "the claim fence was released by its owner");
  assert.equal(stored.claimedBy ?? null, null);
  assert.equal(stored.attempts, 0, "an unexecuted claim does not consume an attempt");

  // Resume still runs the same task exactly once; the returned claim did not damage it.
  pausedAfterGate = false;
  const resumed = await worker.tick();
  assert.equal(runs.length, 1);
  assert.equal(resumed.claimed, 1);
  assert.equal((await d1.repository.get("cmd_race")).status, "done");
});

test("an emergency stop blocks claims and freezes recovery until a reset", async () => {
  const d1 = sqliteD1();
  await d1.repository.initialize();
  await d1.controls.initialize();
  const expired = queuedTask("cmd_expired");
  Object.assign(expired, {
    status: "working",
    claimedBy: "dead-worker",
    fence: "fence-dead",
    leaseUntil: "2000-01-01T00:00:00.000Z"
  });
  await d1.repository.create(expired);
  await d1.repository.create(queuedTask("cmd_waiting"));
  const stopped = await d1.controls.emergencyStop({ by: "owner", reason: "test stop" });
  assert.equal(stopped.ok, true);

  const blocked = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(blocked.exitCode, 4, JSON.stringify(blocked.report));
  assert.equal(blocked.report.tick.reason, "stopped");
  assert.equal((await d1.repository.get("cmd_expired")).status, "working", "recovery did not run");
  assert.equal((await d1.repository.get("cmd_waiting")).status, "queued");

  // Reset re-enables the same safe recovery path; nothing was lost while stopped.
  await d1.controls.reset({ by: "owner", reason: "test reset" });
  const ran = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(ran.exitCode, 0, JSON.stringify(ran.report));
  assert.equal(ran.report.tick.recovered, 1, "the expired lease was recovered");
  // One tick runs one unit; the recovered row and the waiting row both drain on the following tick.
  const drained = await runTick({ env: { ...CREDS }, fetchImpl: d1.fetchImpl, log: quiet });
  assert.equal(drained.exitCode, 0, JSON.stringify(drained.report));
  assert.equal((await d1.repository.get("cmd_expired")).status, "done");
  assert.equal((await d1.repository.get("cmd_waiting")).status, "done");
});

test("a consequential adapter is parked for approval and never runs", async () => {
  const d1 = sqliteD1();
  await d1.repository.initialize();
  await d1.controls.initialize();
  await d1.query(NEXUS_HEARTBEAT_TABLE_SQL);
  await d1.repository.create(queuedTask("cmd_publish", { adapter: "publish.demo" }));
  let calls = 0;
  const worker = createNexusWorker({
    repository: d1.repository,
    engine: createUniversalCommandEngine({ repository: d1.repository, registry: createToolRegistry({ env: {} }) }),
    query: d1.query,
    adapters: {
      "publish.demo": async () => {
        calls += 1;
        return { ok: true, summary: "published something", evidence: ["published"] };
      }
    },
    controls: d1.controls,
    log: quiet
  });

  await worker.tick();

  assert.equal(calls, 0, "the adapter was never invoked");
  const stored = await d1.repository.get("cmd_publish");
  assert.equal(stored.status, "needs_approval");
  assert.equal(stored.approvalRequirement.riskClass, "consequential_external");
  assert.equal(stored.fence, undefined, "the worker fence was released so the owner can decide");
  const audited = await d1.controls.events({ limit: 10 });
  const events = Array.isArray(audited) ? audited : audited.events || [];
  assert.ok(events.some(event => event.event === "task.approval_required"), "the refusal was audited");
});
