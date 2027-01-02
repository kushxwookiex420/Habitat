import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerDeviceCommandBridge } from "../device-command-bridge.mjs";
import { createMemoryIncidentRepository } from "../ax-incident-repository.mjs";
import { createMemorySecurityEventRepository } from "../ax-security-event-repository.mjs";
import { runtimeObservationsFromStatus, RUNTIME_SELF_HEALING_SUBSYSTEMS } from "../ax-runtime-self-healing.mjs";
import { clientSource } from "../control-center.mjs";

/**
 * Mission 073 focused proof: self-healing is mounted in the real device-command-bridge runtime,
 * observes the process status document, uses the existing incident/security stores and exposes its
 * view and bounded execution through the existing recovery routes.
 * No network, no D1 and no live staging action.
 */

const quiet = { info() {}, warn() {}, error() {} };
const AX_TOKEN = "ax-m073-test-secret";
const auth = { authorization: "Bearer " + AX_TOKEN };
const GENERATED_AT = "2027-01-02T08:00:00.000Z";

function statusDocument() {
  return {
    ok: true,
    generatedAt: GENERATED_AT,
    commit: "9350a41a2060527e33b8cebe3d1ffc3851aae348",
    secretsExposed: false,
    components: {
      backend: { state: "healthy", detail: "This process answered the status request." },
      api: { state: "healthy", routes: { chat: true, systemStatus: true, deviceCommands: true, axCommand: true, nexusRuntime: true }, detail: "Routes mounted." },
      storage: { state: "ready", taskRepositoryReady: true, adapter: "cloudflare-d1", durable: true, detail: "Durable D1 task storage is initialized." },
      scheduler: {
        state: "failed",
        configured: true,
        enabled: true,
        runtimeMounted: true,
        activelyTicking: false,
        lastTickHealthy: false,
        lastTickOutcome: "interrupted",
        lastTickFinishedAt: "2026-12-10T00:22:52.222Z",
        lastRunDurationMs: 60658,
        maxTickDurationMs: 60000,
        overrunBlocked: true,
        acknowledgementRequired: true,
        stale: true,
        failed: true,
        operational: false,
        missedTicks: 5,
        code: "duration_exceeded",
        detail: "The most recent tick exceeded its bound; the next start needs an explicit owner acknowledgement."
      },
      recovery: {
        state: "degraded",
        lastResult: "failed",
        lastSuccessfulRunAt: null,
        lastRun: { runId: "tick_517e1480-a877-4c6d-bd21-0f45f5c2e489", outcome: "interrupted", code: "duration_exceeded", finishedAt: "2026-12-10T00:22:52.222Z" },
        detail: "The last durable recovery run ended interrupted; recovery is not treated as healthy."
      },
      workers: {
        state: "idle",
        counts: { registered: 11, running: 0, healthy: 0, unavailable: 0, idle: 10, unverified: 1 },
        execution: { configured: true, started: true, state: "executing", canExecute: true, heartbeatVerified: true, liveWorkers: 1, detail: "Executor heartbeat is fresh and can claim queued command tasks." }
      },
      missions: { state: "initialized", enabled: true, configured: true, initialized: true, running: false, verified: true, counts: { total: 12 }, detail: "Mission storage is initialized." },
      tasks: { total: 12, queued: 0, claimed: 0, running: 0, completed: 6, failed: 3, blocked: 2, other: 1 },
      workforce: { state: "initialized", enabled: true, configured: true, initialized: true, running: false, verified: true, lastError: null, detail: "Initialized." },
      device: { state: "stale", paired: 1, recentlySeen: false, lastSeenAt: "2027-01-02T07:36:54.225Z", lastSeenAgeSeconds: 866, detail: "The paired phone is not connected right now." },
      providerGateway: { ok: true, stage: "initialized", durable: "initialized", executionEnabled: false, reasons: ["provider_adapters_missing"] },
      gateway: { state: "enabled", enabled: true, repository: true, flag: "HABITAT_GATEWAY_ENABLED", detail: "Integration gateway is enabled and its storage is available." },
      mcpEvents: { state: "enabled", enabled: true, configured: true }
    }
  };
}

function healthyStatus(componentOverrides = {}) {
  const status = statusDocument();
  status.components.scheduler = {
    state: "healthy",
    configured: true,
    enabled: true,
    runtimeMounted: true,
    activelyTicking: false,
    lastTickHealthy: true,
    lastTickOutcome: "ok",
    fresh: true,
    failed: false,
    stale: false,
    operational: true,
    missedTicks: 0,
    lastRunAt: "2027-01-02T07:59:00.000Z",
    detail: "The latest tick completed inside its bound."
  };
  status.components.recovery = {
    state: "observed",
    lastResult: "ok",
    lastSuccessfulRunAt: "2027-01-02T07:59:00.000Z",
    lastRun: { runId: "tick_ok", outcome: "ok", code: null, finishedAt: "2027-01-02T07:59:00.000Z" },
    detail: "The latest recovery run was observed."
  };
  return { ...status, components: { ...status.components, ...componentOverrides } };
}

function makeApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) { routes.set("GET " + path, handlers); },
    post(path, ...handlers) { routes.set("POST " + path, handlers); },
    put(path, ...handlers) { routes.set("PUT " + path, handlers); },
    delete(path, ...handlers) { routes.set("DELETE " + path, handlers); },
    use() {},
    all() {}
  };
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[String(name).toLowerCase()] = String(value); return this; },
    setHeader(name, value) { return this.set(name, value); },
    json(body) { this.body = body; return this; }
  };
}

function matchRoute(app, key) {
  if (app.routes.has(key)) return { handlers: app.routes.get(key), params: {} };
  const [method, path] = key.split(" ");
  const parts = path.split("/").filter(Boolean);
  for (const [registered, handlers] of app.routes) {
    const [registeredMethod, registeredPath] = registered.split(" ");
    if (registeredMethod !== method) continue;
    const expected = registeredPath.split("/").filter(Boolean);
    if (expected.length !== parts.length) continue;
    const params = {};
    let matched = true;
    for (let index = 0; index < parts.length; index += 1) {
      if (expected[index].startsWith(":")) params[expected[index].slice(1)] = decodeURIComponent(parts[index]);
      else if (expected[index] !== parts[index]) { matched = false; break; }
    }
    if (matched) return { handlers, params };
  }
  return null;
}

async function invoke(app, key, req = {}) {
  const matched = matchRoute(app, key);
  assert.ok(matched, "registered route: " + key);
  const res = responseRecorder();
  const request = { headers: {}, query: {}, body: {}, ...req, params: { ...matched.params, ...(req.params || {}) } };
  for (const handler of matched.handlers) {
    let advanced = false;
    await handler(request, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

function memoryCommandRepository({ failGets = false } = {}) {
  const rows = new Map();
  let gets = 0;
  return {
    getCount: () => gets,
    async initialize() { return { ok: true }; },
    async create(task) { rows.set(task.id, structuredClone(task)); return structuredClone(task); },
    async get(id) {
      gets += 1;
      if (failGets) throw new Error("d1 probe unavailable");
      const task = rows.get(id);
      return task ? structuredClone(task) : null;
    },
    async update(id, task) { rows.set(id, structuredClone(task)); return structuredClone(task); },
    async list({ status = null, limit = 50 } = {}) {
      return [...rows.values()].filter(task => !status || task.status === status).slice(0, limit).map(task => structuredClone(task));
    }
  };
}

function buildBridge({
  statusProvider = async () => statusDocument(),
  taskRepository = null,
  incidentRepository = createMemoryIncidentRepository(),
  securityRepository = createMemorySecurityEventRepository()
} = {}) {
  const app = makeApp();
  const bridge = registerDeviceCommandBridge(app, {
    env: { HABITAT_AX_BRIDGE_TOKEN: AX_TOKEN, HABITAT_OWNER_DEVICE_ID: "owner-phone" },
    // A minimal device repository lets the command route resolve the owner verifier; it refuses
    // every device token, which is exactly what the approval-boundary test needs.
    repository: { durable: false, verifyDeviceToken: async () => false },
    incidentRepository,
    securityRepository,
    taskRepository,
    systemStatusProvider: statusProvider,
    fetchImpl: async () => { throw new Error("no network in this test"); },
    log: quiet
  });
  return { app, bridge, incidentRepository, securityRepository };
}

test("1. runtime observation mapping covers all 11 subsystems with source and timestamp", () => {
  const observations = runtimeObservationsFromStatus(statusDocument());
  assert.equal(observations.length, 11);
  assert.deepEqual(observations.map(item => item.subsystem), RUNTIME_SELF_HEALING_SUBSYSTEMS);
  for (const item of observations) {
    assert.ok(item.source.startsWith("/system/status#"), "source present: " + item.subsystem);
    assert.equal(item.observedAt, GENERATED_AT, "timestamp present: " + item.subsystem);
    assert.ok(item.evidenceRefs.some(ref => ref.includes(GENERATED_AT)), "timestamped evidence ref: " + item.subsystem);
  }
  const bySubsystem = Object.fromEntries(observations.map(item => [item.subsystem, item]));
  assert.equal(bySubsystem.api.state, "HEALTHY");
  assert.equal(bySubsystem.database.state, "HEALTHY");
  assert.equal(bySubsystem.scheduler.state, "FAILED");
  assert.equal(bySubsystem.recovery.state, "DEGRADED");
  assert.equal(bySubsystem.nexus_worker.state, "HEALTHY");
  assert.equal(bySubsystem.missions.state, "HEALTHY");
  assert.equal(bySubsystem.task_queue.state, "HEALTHY");
  assert.equal(bySubsystem.workforce.state, "HEALTHY");
  assert.equal(bySubsystem.device_bridge.state, undefined, "stale phone is unobserved");
  assert.equal(bySubsystem.device_bridge.observed, false);
  assert.equal(bySubsystem.provider_gateway.state, "NOT_CONFIGURED");
  assert.equal(bySubsystem.integration.state, "HEALTHY");
});

test("2. integrated runtime scan creates deduplicated incidents, diagnoses and approval-required proposals", async () => {
  const { bridge, securityRepository } = buildBridge();
  const first = await bridge.selfHealingScan({ autoExecute: true });
  assert.equal(first.ok, true);
  assert.equal(first.status.commit, "9350a41a2060527e33b8cebe3d1ffc3851aae348");
  assert.equal(first.observations.length, 11);
  assert.equal(first.view.counts.healthy, 7);
  assert.equal(first.view.counts.degraded, 1);
  assert.equal(first.view.counts.failed, 1);
  assert.equal(first.view.counts.unknown, 1);
  assert.equal(first.view.counts.notConfigured, 1);
  assert.equal(first.view.openIncidents.length, 2, "scheduler and recovery create incidents; UNKNOWN/NOT_CONFIGURED do not");
  assert.equal(first.view.openIncidents.some(item => item.subsystem === "device_bridge"), false);
  assert.equal(first.view.openIncidents.some(item => item.subsystem === "provider_gateway"), false);
  const actions = first.proposals.map(item => item.intendedAction).sort();
  assert.deepEqual(actions, ["acknowledge_scheduler_overrun", "run_one_shot_recovery_tick"]);
  for (const proposal of first.proposals) {
    assert.equal(proposal.requiresApproval, true);
    assert.equal(proposal.permission, "owner_approval");
    assert.equal(proposal.estimatedCostUsd, 0);
    assert.equal(proposal.status, "proposed");
    assert.equal(proposal.execution, null, "approval-required proposals are never auto-executed");
    assert.ok(proposal.expectedResult.postcondition.length > 10);
    assert.ok(proposal.containment.length > 10);
    assert.equal(proposal.diagnosis.observed, true);
    assert.ok(proposal.evidence.refs.length > 0);
  }
  const schedulerIncident = first.view.openIncidents.find(item => item.subsystem === "scheduler");
  assert.equal(schedulerIncident.diagnosis.category, "safety");
  assert.equal(schedulerIncident.diagnosis.failedOperation, "bounded_tick");
  assert.ok(schedulerIncident.evidenceRefs.some(ref => ref.includes("duration_exceeded")));
  assert.equal(first.view.blockers.length, 2);
  assert.ok(securityRepository._rows.length >= 2);
  assert.ok(securityRepository._rows.every(event => event.category === "self_healing.action"));

  const second = await bridge.selfHealingScan({ autoExecute: true });
  assert.equal(second.view.openIncidents.length, 2, "a repeated scan does not duplicate incidents");
  assert.equal(second.view.openIncidents.filter(item => item.subsystem === "scheduler").length, 1);
  assert.equal(second.proposals.length, 2);
  assert.deepEqual(second.proposals.map(item => item.proposalId).sort(), first.proposals.map(item => item.proposalId).sort(), "proposal identities are deduplicated");
  const storedIncident = second.view.openIncidents.find(item => item.subsystem === "scheduler");
  assert.ok(storedIncident.occurrences >= 2, "dedupe keeps one incident with an occurrence count");
  assert.equal(JSON.stringify(second.view).includes(AX_TOKEN), false, "view never exposes the Ax token");
});

test("3. recovery routes expose the self-healing view, scan and owner approval boundary", async () => {
  const { app, bridge } = buildBridge();
  const scanned = await invoke(app, "POST /ax/command/recovery/self-healing/scan", { headers: auth, body: { autoExecute: true } });
  assert.equal(scanned.statusCode, 200);
  assert.equal(scanned.body.ok, true);
  assert.equal(scanned.body.observations.length, 11);

  const view = await invoke(app, "GET /ax/command/recovery/self-healing", { headers: auth });
  assert.equal(view.statusCode, 200);
  assert.equal(view.headers["cache-control"], "no-store");
  assert.equal(view.body.ok, true);
  assert.equal(view.body.observations.length, 11);
  assert.equal(view.body.proposals.length, 2);
  assert.equal(view.body.blockers.length, 2);

  const approvalProposal = view.body.proposals.find(item => item.requiresApproval);
  assert.ok(approvalProposal);
  // The Ax bridge/command token is authenticated but cannot satisfy an owner approval.
  const refused = await invoke(app, "POST /ax/command/recovery/self-healing/proposals/" + approvalProposal.proposalId + "/execute", { headers: auth });
  assert.equal(refused.statusCode, 401);
  assert.equal(refused.body.code, "owner_required");
  const stillOpen = await bridge.selfHealingView();
  assert.equal(stillOpen.openIncidents.some(item => item.id === approvalProposal.incidentId), true, "refused execution leaves the incident open");
  assert.equal(stillOpen.proposals.find(item => item.proposalId === approvalProposal.proposalId).status, "proposed");

  const legacyScan = await invoke(app, "POST /ax/command/recovery/scan", { headers: auth });
  assert.equal(legacyScan.statusCode, 200);
  assert.equal(legacyScan.body.ok, true);
  assert.ok(legacyScan.body.selfHealing && legacyScan.body.selfHealing.ok === true, "the existing scan route also feeds self-healing");
  assert.equal(legacyScan.body.selfHealing.observations.length, 11);
});

test("4. the real recheck_dependency repair path executes through runtime and verifies independently", async () => {
  const commandRepository = memoryCommandRepository();
  const statusProvider = async () => healthyStatus({
    storage: { state: "degraded", taskRepositoryReady: false, adapter: "cloudflare-d1", durable: false, detail: "Durable D1 task storage is not ready." }
  });
  const { bridge, securityRepository } = buildBridge({ statusProvider, taskRepository: commandRepository });

  const report = await bridge.selfHealingScan({ autoExecute: true });
  assert.equal(report.ok, true);
  const databaseObservation = report.observations.find(item => item.subsystem === "database");
  assert.equal(databaseObservation.state, "FAILED");
  assert.equal(databaseObservation.created, true);
  assert.ok(databaseObservation.incidentId);
  assert.equal(report.proposals.length, 1);
  const proposal = report.proposals[0];
  assert.equal(proposal.intendedAction, "recheck_dependency");
  assert.equal(proposal.subsystem, "database");
  assert.equal(proposal.autonomous, true);
  assert.equal(proposal.risk, "low");
  assert.equal(proposal.execution.ok, true);
  assert.equal(proposal.execution.code, "repair_verified");
  assert.equal(proposal.execution.result, "verified");
  assert.equal(proposal.status, "verified");
  assert.ok(commandRepository.getCount() >= 2, "the action and its independent verifier each performed a real read-only diagnostics probe");

  const view = await bridge.selfHealingView();
  assert.equal(view.openIncidents.length, 0, "the verified repair resolved the database incident");
  assert.equal(view.history.length, 1);
  assert.equal(view.history[0].subsystem, "database");
  assert.equal(view.history[0].verification.verified, true);
  assert.equal(view.history[0].lastRecovery.attempts.length, 1);
  assert.equal(view.history[0].lastRecovery.attempts[0].result, "verified");
  assert.equal(view.history[0].lastRecovery.attempts[0].authorization.type, "autonomous_policy");
  assert.ok(securityRepository._rows.some(event => /repair\.verified/.test(event.summary || "")));
  assert.ok(securityRepository._rows.every(event => event.category === "self_healing.action"));
});

test("5. a failed real repair stays visible and does not loop automatically", async () => {
  const commandRepository = memoryCommandRepository({ failGets: true });
  const statusProvider = async () => healthyStatus({
    storage: { state: "degraded", taskRepositoryReady: false, adapter: "cloudflare-d1", durable: false, detail: "Durable D1 task storage is not ready." }
  });
  const { bridge, securityRepository } = buildBridge({ statusProvider, taskRepository: commandRepository });
  const first = await bridge.selfHealingScan({ autoExecute: true });
  assert.equal(first.ok, true);
  const proposal = first.proposals.find(item => item.intendedAction === "recheck_dependency");
  assert.equal(proposal.execution.ok, false);
  assert.equal(proposal.execution.code, "repair_failed");
  assert.equal(proposal.status, "failed");
  const view = await bridge.selfHealingView();
  const incident = view.openIncidents.find(item => item.subsystem === "database");
  assert.ok(incident, "failed repair leaves the incident open");
  assert.equal(incident.attempts.length, 1);
  assert.equal(incident.attempts[0].result, "failed");
  assert.equal(incident.attempts[0].postcondition.verified, false);
  assert.ok(securityRepository._rows.some(event => /repair\.failed/.test(event.summary || "") && event.outcome === "failed"));
  const probesAfterFirst = commandRepository.getCount();
  const second = await bridge.selfHealingScan({ autoExecute: true });
  assert.equal(commandRepository.getCount(), probesAfterFirst, "a failed proposal is not automatically retried forever");
  assert.equal(second.view.openIncidents.find(item => item.subsystem === "database").attempts.length, 1);
});

test("6. owner cockpit renders self-healing data in the existing Recovery panel", () => {
  const html = clientSource();
  for (const text of [
    "/ax/command/recovery/self-healing",
    "/ax/command/recovery/scan",
    "/ax/command/recovery/self-healing/proposals/",
    "Self-healing observations",
    "Repair proposals",
    "Outstanding blockers",
    "Repair history and verification",
    "Owner approval required"
  ]) {
    assert.ok(html.includes(text), "control center includes: " + text);
  }
  assert.match(html, /Run permitted repair/);
  assert.doesNotMatch(html, /Self-healing observations[\s\S]{0,200}innerHTML/, "self-healing text is rendered safely");
});

test("7. server startup gives the bridge the one real status collector", async () => {
  const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(server, /systemStatusProvider: collectSystemStatus/);
  assert.match(server, /const deviceCommandBridge = registerDeviceCommandBridge\(app, \{/);
  const bridgeSource = await readFile(new URL("../device-command-bridge.mjs", import.meta.url), "utf8");
  assert.match(bridgeSource, /createRuntimeSelfHealing/);
  assert.match(bridgeSource, /selfHealingProvider: \(\) => resolveSelfHealing\(\)/);
  assert.match(bridgeSource, /diagnostics: \(\) => diagnosticsRef\(\)/);
  const routesSource = await readFile(new URL("../command-routes.mjs", import.meta.url), "utf8");
  assert.match(routesSource, /\/ax\/command\/recovery\/self-healing/);
  assert.match(routesSource, /createOwnerApproval/);
});
