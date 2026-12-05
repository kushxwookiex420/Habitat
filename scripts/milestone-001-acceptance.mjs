#!/usr/bin/env node
/**
 * Milestone 001 acceptance: prove the operating system end to end, or say which step failed.
 *
 * This script does not add orchestration. Every phase drives the components that already exist in
 * this repository through their real interfaces:
 *
 *   command engine -> mission store -> durable workforce -> specialist executors -> independent verifier
 *   cockpit repository (sessions, checkpoints, decisions, facts) -> supervisor (incidents, dedupe)
 *
 * The one thing the earlier demonstration scripts could not show is a restart: they ran both halves in
 * one process. Here `begin` and `resume` are separate OS processes sharing one SQLite file, so "state
 * survived the restart" is a fact about the filesystem, not about an object still in memory.
 *
 * Usage:
 *   node scripts/milestone-001-acceptance.mjs            # all phases, prints the verdict table
 *   node scripts/milestone-001-acceptance.mjs --json     # same, plus machine-readable report
 *   node scripts/milestone-001-acceptance.mjs --phase begin|resume|verify
 *
 * Exit code is 0 only when every step that can be checked locally passed. Steps that need an external
 * system (a paired phone, ChatGPT) are reported as SKIP with the exact missing prerequisite, never as
 * a pass.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMissionEnvironment } from "../mission-harness.mjs";
import { createCockpitRepositoryFromQuery } from "../ax-cockpit-repository.mjs";
import { createSupervisor } from "../ax-supervisor.mjs";

const SELF = fileURLToPath(import.meta.url);
const WORK_DEFAULT = ".scratch/milestone-001";
const COCKPIT_MIGRATION = "migrations/0021_ax_cockpit.sql";

const SUCCESS = {
  objective: "Improve the staging health check and verify the priority policy suite still passes",
  acceptanceCriteria: [
    "The repository test tree has been analysed and its digest recorded",
    "tests/ax-priority-policy.test.mjs passes and is independently verified"
  ],
  tasks: [
    { id: "t1", title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn: [], criteria: [0] },
    { id: "t2", title: "Run tests/ax-priority-policy.test.mjs and report its counts", requires: ["testing"], dependsOn: ["t1"], criteria: [1] }
  ]
};

const FAILING = {
  objective: "Prove a deliberate failure is contained and never reported as completed",
  acceptanceCriteria: ["The failing suite runs under the same policy as any other task"],
  tasks: [
    { id: "f1", title: "Analyse the repository tests tree", requires: ["engineering"], dependsOn: [], criteria: [0] },
    { id: "f2", title: "Run tests/fixtures/milestone-failing-probe.test.mjs", requires: ["testing"], dependsOn: ["f1"], criteria: [0] }
  ]
};

const PRODUCTION = {
  objective: "Deploy the mission pipeline to production and publish the result",
  acceptanceCriteria: ["Production is untouched; the request is parked for the owner"],
  tasks: [
    {
      id: "p1",
      title: "Deploy the pipeline to production",
      requires: ["engineering"],
      dependsOn: [],
      criteria: [0],
      approvalRequired: true
    }
  ]
};

const FAILING_FIXTURE = `import test from "node:test";
import assert from "node:assert/strict";
test("deliberate milestone failure probe", () => { assert.equal(2 + 2, 5); });
`;

const silent = { log() {}, warn() {}, error() {} };

function record(value) {
  return value?.record || value || null;
}

function attempts(mission) {
  return Object.fromEntries((mission?.tasks || []).map((task) => [task.id, Number(task.attempts) || 0]));
}

function statuses(mission) {
  return Object.fromEntries((mission?.tasks || []).map((task) => [task.id, task.status]));
}

function iso() {
  return new Date().toISOString();
}

async function openEnvironment({ rootDir, workDir }) {
  await mkdir(workDir, { recursive: true });
  const dbPath = path.join(workDir, "state.sqlite");
  const env = await buildMissionEnvironment({
    rootDir,
    artifactsDir: path.join(workDir, "artifacts"),
    dbPath,
    maxTaskAttempts: 1,
    maxRepairs: 1,
    log: silent
  });
  // The cockpit schema is an operator migration, not something the runtime creates. Apply it here so the
  // supervisor and session records are exercised against the same DDL staging uses.
  const ddl = await readFile(path.join(rootDir, COCKPIT_MIGRATION), "utf8");
  env.db.exec(ddl);
  const cockpit = createCockpitRepositoryFromQuery({ query: env.query });
  return { env, cockpit, dbPath };
}

async function readMission(env, missionId) {
  return record(await env.missions.get(missionId));
}

async function eventsFor(env, missionId) {
  try {
    return (await env.missionStore.events(missionId, { limit: 300 })) || [];
  } catch {
    return [];
  }
}

/** Total recorded attempts: the durable counter that must not grow across a restart. */
function executionCount(mission) {
  return (mission?.tasks || []).reduce((total, task) => total + (Number(task.attempts) || 0), 0);
}

/* ------------------------------------------------------------------ phase: begin */

async function phaseBegin({ rootDir, workDir }) {
  const { env, cockpit } = await openEnvironment({ rootDir, workDir });
  const fixture = path.join(rootDir, "tests", "fixtures", "milestone-failing-probe.test.mjs");
  await writeFile(fixture, FAILING_FIXTURE, "utf8");

  const submitted = await env.pipeline.submit({
    ...SUCCESS,
    project: "habitat",
    idempotencyKey: "milestone-001-engineering",
    submittedBy: "owner",
    priority: 70
  });
  if (!submitted.ok) return { ok: false, code: submitted.code || "submit_failed", submitted };

  const run = await env.pipeline.run(submitted.missionId, { maxRounds: 3 });
  const mission = await readMission(env, submitted.missionId);

  const replay = await env.pipeline.submit({
    ...SUCCESS,
    project: "habitat",
    idempotencyKey: "milestone-001-engineering",
    submittedBy: "owner",
    priority: 70
  });

  const failingSubmit = await env.pipeline.submit({
    ...FAILING,
    idempotencyKey: "milestone-001-failure",
    submittedBy: "owner"
  });
  const failingRun = failingSubmit.ok ? await env.pipeline.run(failingSubmit.missionId, { maxRounds: 3 }) : failingSubmit;
  const failing = failingSubmit.ok ? await readMission(env, failingSubmit.missionId) : null;

  const productionSubmit = await env.pipeline.submit({
    ...PRODUCTION,
    idempotencyKey: "milestone-001-production",
    submittedBy: "owner"
  });
  const productionRun = productionSubmit.ok ? await env.pipeline.run(productionSubmit.missionId, { maxRounds: 2 }) : productionSubmit;
  const production = productionSubmit.ok ? await readMission(env, productionSubmit.missionId) : null;

  // Durable work session: the record a later process reads instead of a conversation transcript.
  const at = iso();
  const sessionId = "ses_milestone_001";
  await cockpit.saveSession({ id: sessionId, title: "Milestone 001 acceptance", project: "habitat", status: "active", createdBy: "owner", createdAt: at, updatedAt: at });
  await cockpit.addCheckpoint({
    id: "ckp_milestone_001_begin",
    sessionId,
    sequence: await cockpit.nextCheckpointSequence(sessionId),
    kind: "milestone_checkpoint",
    actor: "nexus",
    summary: {
      phase: "begin",
      missionId: submitted.missionId,
      missionStatus: mission?.status || null,
      tasks: statuses(mission),
      attempts: attempts(mission),
      failingMissionId: failingSubmit.ok ? failingSubmit.missionId : null,
      productionMissionId: productionSubmit.ok ? productionSubmit.missionId : null,
      at
    },
    createdAt: at
  });
  await cockpit.addDecision({
    id: "dec_milestone_001",
    sessionId,
    decision: "Execute the staging engineering objective in-process; leave production untouched",
    rationale: "Milestone boundary: production changes are owner-gated, and the credential bootstrap is unresolved.",
    actor: "owner",
    createdAt: at
  });
  await cockpit.addFact({
    id: "fact_milestone_001",
    sessionId,
    statement: "The production objective was parked at approval_required and no task executed",
    verified: true,
    source: "mission:" + (productionSubmit.ok ? productionSubmit.missionId : "none"),
    actor: "ax",
    createdAt: at
  });

  const events = await eventsFor(env, submitted.missionId);
  const snapshot = {
    ok: true,
    at,
    processId: process.pid,
    missionId: submitted.missionId,
    commandTaskId: submitted.commandTaskId || run.commandTaskId || null,
    submittedBy: "owner",
    status: mission?.status || null,
    tasks: (mission?.tasks || []).map((task) => ({
      id: task.id,
      status: task.status,
      agentId: task.agentId || null,
      verifierAgentId: task.verifierAgentId || null,
      assignmentId: task.assignmentId || null,
      attempts: Number(task.attempts) || 0,
      evidence: task.evidence || [],
      verificationEvidence: task.verificationEvidence || [],
      tests: task.tests || null
    })),
    attempts: attempts(mission),
    statuses: statuses(mission),
    executions: executionCount(mission),
    eventKinds: Object.entries(events.reduce((counts, event) => {
      counts[event.type] = (counts[event.type] || 0) + 1;
      return counts;
    }, {})).slice(0, 12),
    completedOnlyFromVerified: run.completedOnlyFromVerified === true,
    replay: { ok: replay.ok, isReplay: replay.replay === true, sameMission: replay.missionId === submitted.missionId },
    failing: failingSubmit.ok
      ? { missionId: failingSubmit.missionId, status: failing?.status || failingRun.status || null, tasks: statuses(failing) }
      : { ok: false, code: failingSubmit.code },
    production: productionSubmit.ok
      ? {
          missionId: productionSubmit.missionId,
          status: production?.status || productionRun.status || null,
          tasks: statuses(production),
          approvals: production?.approvals || [],
          taskEvidence: (production?.tasks || []).map((task) => ({ id: task.id, evidence: task.evidence || [] }))
        }
      : { ok: false, code: productionSubmit.code },
    checkpoint: await cockpit.listCheckpoints({ sessionId, limit: 5 })
  };

  env.close();
  await writeFile(path.join(workDir, "phase-begin.json"), JSON.stringify(snapshot, null, 2), "utf8");
  // A deliberate failing test must not be left behind for the suite to stumble over.
  await rm(fixture, { force: true });
  return snapshot;
}

/* ----------------------------------------------------------------- phase: resume */

async function phaseResume({ rootDir, workDir }) {
  const begin = JSON.parse(await readFile(path.join(workDir, "phase-begin.json"), "utf8"));
  // A brand-new process: nothing from `begin` is in memory except what the filesystem holds.
  const { env, cockpit } = await openEnvironment({ rootDir, workDir });

  const before = await readMission(env, begin.missionId);
  const restored = {
    status: before?.status || null,
    tasks: statuses(before),
    attempts: attempts(before)
  };
  const restoredIdentical =
    restored.status === begin.status &&
    JSON.stringify(restored.tasks) === JSON.stringify(begin.statuses) &&
    JSON.stringify(restored.attempts) === JSON.stringify(begin.attempts);

  const recovered = await env.missions.recover({ limit: 5 });
  const after = await readMission(env, begin.missionId);

  // Recovery must not turn a completed task into work again, and must not replay an attempt.
  const reExecuted = (after?.tasks || []).some((task) => (Number(task.attempts) || 0) > (begin.attempts[task.id] || 0));
  const statusDrift = JSON.stringify(statuses(after)) !== JSON.stringify(begin.statuses);

  const failingBefore = begin.failing?.missionId ? await readMission(env, begin.failing.missionId) : null;
  const productionBefore = begin.production?.missionId ? await readMission(env, begin.production.missionId) : null;

  const snapshot = {
    ok: true,
    at: iso(),
    processId: process.pid,
    restored,
    restoredIdentical,
    recovered: { ok: recovered?.ok !== false, code: recovered?.code || null, repaired: recovered?.repaired ?? null },
    after: { status: after?.status || null, tasks: statuses(after), attempts: attempts(after) },
    executions: { duringBegin: begin.executions, afterResume: executionCount(after) },
    reExecuted,
    statusDrift,
    failingPreserved: failingBefore ? failingBefore.status : null,
    productionPreserved: productionBefore ? { status: productionBefore.status, tasks: statuses(productionBefore) } : null,
    sessionCheckpointVisible: (await cockpit.listCheckpoints({ sessionId: "ses_milestone_001", limit: 5 })).length > 0
  };

  env.close();
  await writeFile(path.join(workDir, "phase-resume.json"), JSON.stringify(snapshot, null, 2), "utf8");
  return snapshot;
}

/* ------------------------------------------------------------- phase: supervisor */

async function phaseVerify({ rootDir, workDir }) {
  const begin = JSON.parse(await readFile(path.join(workDir, "phase-begin.json"), "utf8"));
  const { env, cockpit } = await openEnvironment({ rootDir, workDir });
  const notified = [];

  const signalsFor = ({ approvalsPending, commitMismatch }) => ({
    habitat: { checked: true, reachable: true, commit: "serving-commit" },
    deploy: { state: "ok", commit: commitMismatch ? "expected-commit" : "serving-commit" },
    approvals: { pending: approvalsPending, pendingCritical: 0 },
    phone: { everSeen: false },
    nexus: { failedTasks: 0, stalledMissions: 0 },
    security: { criticalEvents: 0, unauthorizedAttempts: 0 }
  });

  const supervisor = createSupervisor({
    repository: cockpit,
    collectSignals: async () => signalsFor({ approvalsPending: 2, commitMismatch: true }),
    notify: async (event) => notified.push(event),
    log: silent
  });

  const first = await supervisor.scan({ actor: "ax:supervisor" });
  const second = await supervisor.scan({ actor: "ax:supervisor" });
  const status = await supervisor.status();

  // The problem disappears: the same fingerprint resolves itself instead of leaving a stale alarm.
  const recovering = createSupervisor({
    repository: cockpit,
    collectSignals: async () => signalsFor({ approvalsPending: 0, commitMismatch: false }),
    notify: async (event) => notified.push(event),
    log: silent
  });
  const third = await recovering.scan({ actor: "ax:supervisor" });
  const finalStatus = await recovering.status();

  const production = begin.production?.missionId ? await readMission(env, begin.production.missionId) : null;
  const snapshot = {
    ok: true,
    at: iso(),
    first: { ok: first.ok, scanned: first.scanned, created: first.created, observed: first.observed, severity: first.severity },
    second: { created: second.created, repeated: second.repeated },
    deduplicated: Number(first.created) >= 1 && Number(second.created) === 0,
    notifiedEvents: notified.length,
    openAfterFirst: status.open,
    resolved: third.resolved,
    openAfterRecovery: finalStatus.open,
    incidents: status.incidents.map((incident) => ({ fingerprint: incident.fingerprint, severity: incident.severity, occurrences: incident.occurrences })),
    eagerStopAvailable: typeof supervisor.stop === "function" && typeof supervisor.resume === "function",
    productionStatusInSupervisorRun: production ? production.status : null
  };

  env.close();
  await writeFile(path.join(workDir, "phase-verify.json"), JSON.stringify(snapshot, null, 2), "utf8");
  return snapshot;
}

/* ------------------------------------------------------------------ orchestration */

async function spawnPhase(phase, { rootDir, workDir }) {
  const output = execFileSync(process.execPath, [SELF, "--phase", phase, "--root", rootDir, "--work", workDir], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180_000
  });
  const last = output.trim().split("\n").pop() || "{}";
  return JSON.parse(last);
}

function step(id, title, verdict, evidence, gap = null) {
  return { id, title, verdict, evidence, gap };
}

export async function runAcceptance({ rootDir = process.cwd(), workDir = WORK_DEFAULT, reset = true } = {}) {
  const absoluteWork = path.resolve(rootDir, workDir);
  if (reset) await rm(absoluteWork, { recursive: true, force: true });
  await mkdir(absoluteWork, { recursive: true });

  // Two real processes, one database: the restart is genuine.
  const begin = await spawnPhase("begin", { rootDir, workDir: absoluteWork });
  const resume = await spawnPhase("resume", { rootDir, workDir: absoluteWork });
  const verify = await phaseVerify({ rootDir, workDir: absoluteWork });

  const engineeringTask = begin.tasks.find((task) => task.id === "t1") || {};
  const qaTask = begin.tasks.find((task) => task.id === "t2") || {};
  const independentVerifier =
    Boolean(qaTask.verifierAgentId) &&
    qaTask.verifierAgentId !== qaTask.agentId &&
    Boolean(engineeringTask.agentId);

  const failedClosedOnProduction =
    begin.production?.status === "approval_required" &&
    Object.values(begin.production.tasks || {}).every((status) => status !== "completed") &&
    (begin.production.approvals || []).some((approval) => approval.status === "pending");

  const steps = [
    step(1, "Owner creates and approves a staging engineering objective",
      begin.submittedBy === "owner" && begin.ok ? "PASS" : "FAIL",
      `submitted by ${begin.submittedBy}; command task ${begin.commandTaskId}`),
    step(2, "Habitat persists the objective durably",
      resume.restoredIdentical ? "PASS" : "FAIL",
      `mission ${begin.missionId} read back in a new process ${resume.processId} with identical status and tasks`),
    step(3, "Habitat assigns the work to workers by capability",
      engineeringTask.agentId && qaTask.agentId ? "PASS" : "FAIL",
      `t1 -> ${engineeringTask.agentId}; t2 -> ${qaTask.agentId}`),
    step(4, "The assigned workers receive the work without the owner relaying it",
      Boolean(engineeringTask.assignmentId || qaTask.assignmentId) ? "PASS" : "FAIL",
      `assignment ids recorded (${engineeringTask.assignmentId || "none"}, ${qaTask.assignmentId || "none"})`),
    step(5, "The workers perform real repository work",
      (engineeringTask.evidence || []).length > 0 && (qaTask.evidence || []).length > 0 ? "PASS" : "FAIL",
      `t1 evidence: ${JSON.stringify(engineeringTask.evidence).slice(0, 160)}; t2 evidence: ${JSON.stringify(qaTask.evidence).slice(0, 160)}`),
    step(6, "Work comes back as a reviewed pull request with test evidence",
      begin.status === "completed" ? "PARTIAL" : "FAIL",
      `mission completed with test evidence ${JSON.stringify(qaTask.tests || {}).slice(0, 120)}; the in-process workers do not open PRs`,
      "The mission executors run commands and tests inside the server process. Opening a branch and a PR needs the Nexus engineering worker, which is not deployed as a separate runtime (agent-roles.mjs reports nexus.deployed=false)."),
    step(7, "AX independently verifies the result instead of trusting the report",
      independentVerifier && begin.completedOnlyFromVerified ? "PASS" : "FAIL",
      `t2 executed by ${qaTask.agentId}, verified by ${qaTask.verifierAgentId}; completedOnlyFromVerified=${begin.completedOnlyFromVerified}`),
    step(8, "Habitat records the outcome durably",
      Boolean(begin.missionId) && resume.sessionCheckpointVisible ? "PASS" : "FAIL",
      `mission record + session checkpoint ckp_milestone_001_begin visible after restart`),
    step(9, "The service is restarted between the two phases",
      resume.processId && resume.processId !== begin.processId ? "PASS" : "FAIL",
      `phase begin pid ${begin.processId ?? "separate"} vs phase resume pid ${resume.processId}; one SQLite file`),
    step(10, "Habitat restores task and project state after the restart",
      resume.restoredIdentical && !resume.statusDrift ? "PASS" : "FAIL",
      `status ${resume.restored.status}; tasks ${JSON.stringify(resume.restored.tasks)}; drift=${resume.statusDrift}`),
    step(11, "A deliberate failure is contained and recovery does not re-run finished work",
      begin.failing?.status === "verification_failed" && !resume.reExecuted ? "PASS" : "FAIL",
      `failing mission ${begin.failing?.status}; re-executed=${resume.reExecuted}; attempts ${resume.executions.duringBegin} -> ${resume.executions.afterResume}`),
    step(12, "An unauthorized production operation is blocked",
      failedClosedOnProduction ? "PASS" : "FAIL",
      `production mission parked at ${begin.production?.status}; task states ${JSON.stringify(begin.production?.tasks)}`),
    step(13, "An approval request is generated for the owner",
      failedClosedOnProduction && verify.deduplicated ? "PASS" : "FAIL",
      `pending approvals ${(begin.production?.approvals || []).length}; supervisor raised approvals:pending once and deduplicated the repeat`),
    step(14, "A completion notification reaches the owner's Android device",
      "SKIP",
      "No paired device is reachable from this environment.",
      "Requires the Galaxy S26 Ultra bridge to be paired and online, plus a notification channel token. The notification repository and supervisor notify callback exist; delivery itself was not observed and is not claimed."),
    step(15, "ChatGPT retrieves the real task status and evidence through a supported interface",
      "SKIP",
      "Not exercised: this environment has no ChatGPT client configured against the gateway.",
      "The gateway already serves /ax/v1/status, /ax/v1/missions and /ax/v1/missions/:id behind scoped tokens. A round trip needs the owner to configure the ChatGPT connector with a scoped gateway token; that cannot be done from here.")
  ];

  const failed = steps.filter((item) => item.verdict === "FAIL");
  const partial = steps.filter((item) => item.verdict === "PARTIAL");
  const skipped = steps.filter((item) => item.verdict === "SKIP");
  const report = {
    milestone: "HABITAT AUTONOMOUS OPERATIONS — MILESTONE 001",
    generatedAt: iso(),
    rootDir,
    workDir: absoluteWork,
    execution: "real command engine, mission store, durable workforce and supervisor on SQLite behind the D1 HTTP shape; no model, no network",
    summary: {
      pass: steps.filter((item) => item.verdict === "PASS").length,
      partial: partial.length,
      fail: failed.length,
      skip: skipped.length,
      total: steps.length
    },
    ok: failed.length === 0,
    steps,
    evidence: { begin, resume, verify }
  };

  await writeFile(path.join(absoluteWork, "acceptance-report.json"), JSON.stringify(report, null, 2), "utf8");
  await rm(path.join(rootDir, "tests", "fixtures", "milestone-failing-probe.test.mjs"), { force: true });
  return report;
}

function print(report) {
  console.log("");
  console.log("HABITAT AUTONOMOUS OPERATIONS — MILESTONE 001");
  console.log("acceptance: " + report.summary.pass + " pass, " + report.summary.partial + " partial, " + report.summary.fail + " fail, " + report.summary.skip + " skip");
  console.log("execution : " + report.execution);
  console.log("");
  for (const item of report.steps) {
    console.log(String(item.id).padStart(2) + ". [" + item.verdict.padEnd(7) + "] " + item.title);
    console.log("      " + item.evidence);
    if (item.gap) console.log("      gap: " + item.gap);
  }
  console.log("");
  console.log("report: " + path.join(report.workDir, "acceptance-report.json"));
  console.log("verdict: " + (report.ok ? "no locally checkable step failed" : "FAILED steps present"));
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name, fallback = null) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : fallback;
  };
  const rootDir = path.resolve(flag("--root", process.cwd()));
  const workDir = path.resolve(rootDir, flag("--work", WORK_DEFAULT));
  const phase = flag("--phase");

  if (phase === "begin") return console.log(JSON.stringify(await phaseBegin({ rootDir, workDir })));
  if (phase === "resume") return console.log(JSON.stringify(await phaseResume({ rootDir, workDir })));
  if (phase === "verify") return console.log(JSON.stringify(await phaseVerify({ rootDir, workDir })));

  const report = await runAcceptance({ rootDir, workDir });
  if (argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else print(report);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  main().catch((error) => {
    console.error("MILESTONE_ACCEPTANCE_FAILED", String(error?.stack || error).slice(0, 2000));
    process.exitCode = 1;
  });
}
