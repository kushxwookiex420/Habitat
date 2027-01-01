#!/usr/bin/env node
/**
 * Nexus finish-line gate.
 *
 * Runs deterministic source checks first, then (only with --live) calls the existing
 * staging acceptance reader, which is pinned to the staging hostname and uses GET only.
 *
 * This command NEVER deploys, migrates, ticks/acknowledges the scheduler, runs recovery,
 * submits/accepts missions, pairs devices, enables providers/Nexus, changes Shopify,
 * contacts production, or spends money.
 *
 * Usage:
 *   node scripts/nexus-finish-line.mjs
 *   node scripts/nexus-finish-line.mjs --live
 *
 * Exit codes: 0 = source gates passed (live not claimed); 1 = a gate failed;
 * 2 = invalid arguments or unsafe target.
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPORT_PATH = ".scratch/nexus-finish-line/report.json";

const SOURCE_STAGES = [
  { id: "syntax-and-contracts", command: "npm", args: ["run", "check"], timeout: 600_000 },
  { id: "full-test-suite", command: "npm", args: ["test"], timeout: 1_800_000 },
  { id: "migration-graph", command: "npm", args: ["run", "migrations:check"], timeout: 300_000 },
  { id: "migration-rollback-contract", command: "npm", args: ["run", "migrations:rollback"], timeout: 300_000 },
  { id: "openapi-contract", command: "npm", args: ["run", "openapi:check"], timeout: 180_000 }
];

const SECRET_KEYS = [
  "HABITAT_D1_API_TOKEN", "CLOUDFLARE_API_TOKEN", "CF_API_TOKEN",
  "AX_SCHEDULER_TOKEN", "HABITAT_AX_COMMAND_TOKEN"
];

export function parseArgs(args = []) {
  const unknown = args.filter(arg => arg !== "--live");
  return { ok: unknown.length === 0, live: args.includes("--live"), unknown };
}

export function classifyFinishLine({ stages = [], liveReport = null, liveRequested = false, liveStage = null, startedAt = null, expectedCommit = null } = {}) {
  const failed = stages.filter(stage => stage.ok !== true);
  const sourceReady = failed.length === 0 && stages.length === SOURCE_STAGES.length;
  const liveCounts = liveReport?.summary || null;
  const liveCapabilities = Array.isArray(liveReport?.capabilities) ? liveReport.capabilities : [];
  const liveCapabilityCount = liveCapabilities.length;
  const liveStageOk = liveRequested && liveStage?.ok === true;
  const reportFresh = Boolean(liveReport && typeof liveReport === "object" &&
    (!startedAt || (Number.isFinite(Date.parse(liveReport.at)) && Date.parse(liveReport.at) >= Date.parse(startedAt))));
  const reportCommitMatches = !expectedCommit || liveReport?.expectedCommit === expectedCommit;
  const deploymentMatches = liveReport?.staging?.reachable === true && liveReport?.staging?.deploymentMatchesExpected === true;
  const allCapabilitiesVerified = liveCapabilityCount > 0 && liveCapabilities.every(capability => capability?.status === "VERIFIED_STAGING");
  const liveVerified = Boolean(liveStageOk && reportFresh && reportCommitMatches && deploymentMatches && allCapabilitiesVerified && liveCounts &&
    Number(liveCounts.VERIFIED_STAGING || 0) === liveCapabilityCount &&
    Number(liveCounts.BLOCKED || 0) === 0 &&
    Number(liveCounts.DEGRADED || 0) === 0 &&
    Number(liveCounts.NOT_IMPLEMENTED || 0) === 0 &&
    Number(liveCounts.VERIFIED_SIMULATED || 0) === 0);
  return {
    source: sourceReady ? "PASS" : "FAIL",
    live: !liveRequested ? "NOT_RUN" : liveVerified ? "PASS" : "NOT_READY",
    verdict: !sourceReady ? "SOURCE_GATES_FAILED" :
      liveVerified ? "STAGING_EVIDENCE_PASS_REQUIRES_OWNER_REVIEW" :
      liveRequested ? "STAGING_NOT_READY" : "SOURCE_READY_LIVE_PROOF_REQUIRED",
    failedStages: failed.map(stage => stage.id),
    liveVerified
  };
}

function safeEnv({ live = false } = {}) {
  const env = { ...process.env, NO_COLOR: "1", NEXUS_RUNTIME_ENABLED: "false" };
  for (const key of Object.keys(env)) {
    if (SECRET_KEYS.includes(key) || /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL/i.test(key)) delete env[key];
  }
  // The live acceptance reader may use only this read credential. It is never logged or
  // copied into evidence; no write-capable Cloudflare credential is forwarded.
  if (live && process.env.HABITAT_AX_COMMAND_TOKEN) {
    env.HABITAT_AX_COMMAND_TOKEN = process.env.HABITAT_AX_COMMAND_TOKEN;
  }
  return env;
}

/** Remove bearer values and any configured secret value from a bounded diagnostic. */
export function scrubDiagnostic(output = "", env = {}) {
  let text = String(output || "").replace(/(bearer\s+)[^\s]+/ig, "$1[REDACTED]");
  for (const [key, value] of Object.entries(env)) {
    if (!SECRET_KEYS.includes(key) && !/TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL/i.test(key)) continue;
    const secret = String(value || "").trim();
    if (secret.length >= 8) text = text.split(secret).join("[REDACTED]");
  }
  return text;
}

function execute(stage, env) {
  const result = spawnSync(stage.command, stage.args, {
    cwd: ROOT, encoding: "utf8", timeout: stage.timeout,
    maxBuffer: 64 * 1024 * 1024, env
  });
  const exitCode = Number.isInteger(result.status) ? result.status : 1;
  const output = String(result.stderr || "") + String(result.stdout || "");
  return {
    id: stage.id, ok: exitCode === 0, exitCode,
    timedOut: result.error?.code === "ETIMEDOUT",
    durationMs: stage.durationMs || null,
    // Keep a bounded, credential-scrubbed diagnostic tail only.
    diagnostic: scrubDiagnostic(output, env).slice(-1200)
  };
}

function headCommit() {
  const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  return git.status === 0 ? git.stdout.trim() : null;
}

async function readLiveReport() {
  try {
    return JSON.parse(await readFile(path.join(ROOT, ".scratch/mission-055/live-acceptance.json"), "utf8"));
  } catch {
    return null;
  }
}

export async function main(args = process.argv.slice(2)) {
  const parsed = parseArgs(args);
  if (!parsed.ok) {
    console.error("Refusing unknown arguments: " + parsed.unknown.join(", "));
    return 2;
  }

  const startedAt = new Date().toISOString();
  const results = [];
  const env = safeEnv();
  for (const stage of SOURCE_STAGES) {
    const start = Date.now();
    process.stdout.write("RUN  " + stage.id + " ... ");
    const result = execute(stage, env);
    result.durationMs = Date.now() - start;
    results.push(result);
    console.log(result.ok ? "PASS (" + result.durationMs + "ms)" : "FAIL (" + result.exitCode + ")");
    if (!result.ok) console.log(result.diagnostic);
  }

  let liveReport = null;
  let liveStage = null;
  const expectedCommit = headCommit();
  if (parsed.live && results.every(result => result.ok)) {
    process.stdout.write("RUN  live-staging-read-only ... ");
    const liveArgs = ["scripts/live-staging-acceptance.mjs"];
    if (expectedCommit) liveArgs.push("--expected-commit", expectedCommit);
    const result = execute({
      id: "live-staging-read-only",
      command: process.execPath,
      args: liveArgs,
      timeout: 300_000
    }, safeEnv({ live: true }));
    result.durationMs = null;
    liveStage = result;
    console.log(result.ok ? "READ COMPLETE" : "BLOCKED (" + result.exitCode + ")");
    // A failed live read must never reuse a report left by an earlier, successful run.
    liveReport = result.ok ? await readLiveReport() : null;
  } else if (parsed.live) {
    liveStage = { id: "live-staging-read-only", ok: false, skipped: true, reason: "source gate failed" };
  }

  const verdict = classifyFinishLine({
    stages: results,
    liveReport,
    liveRequested: parsed.live,
    liveStage,
    startedAt,
    expectedCommit
  });
  const report = {
    schemaVersion: 1,
    mission: "NEXUS_FINISH_LINE",
    startedAt,
    finishedAt: new Date().toISOString(),
    commit: expectedCommit,
    expectedCommit,
    mode: parsed.live ? "source_and_read_only_staging" : "source_only",
    stages: results,
    liveStage,
    liveStaging: {
      deployedCommit: liveReport?.staging?.commit || null,
      matchesExpected: liveReport?.staging?.deploymentMatchesExpected ?? null,
      reachable: liveReport?.staging?.reachable ?? null,
      reportAt: liveReport?.at || null
    },
    liveSummary: liveReport?.summary || null,
    liveBlockers: liveReport?.blockers || null,
    verdict,
    safety: {
      productionRequests: 0,
      deploymentPerformed: false,
      migrationsApplied: false,
      schedulerTickOrAcknowledgement: false,
      recoveryRun: false,
      missionSubmittedOrAccepted: false,
      devicePairingChanged: false,
      providersActivated: false,
      nexusRuntimeEnabled: false,
      externalSpend: 0,
      writeCapableCloudflareCredentialsForwarded: false
    },
    nextAction: verdict.verdict === "SOURCE_READY_LIVE_PROOF_REQUIRED"
      ? "Owner review, then separately approve exact staging deployment and the reviewed 0039 migration/acceptance sequence."
      : verdict.verdict === "STAGING_NOT_READY"
        ? "Use the live report blockers to prepare the next isolated repair; do not activate autonomy."
        : verdict.verdict === "STAGING_EVIDENCE_PASS_REQUIRES_OWNER_REVIEW"
          ? "Owner review is still required before any separately approved activation step."
          : "Repair the first failed source gate and rerun this script."
  };

  const output = path.join(ROOT, REPORT_PATH);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("\nNEXUS FINISH-LINE: " + verdict.verdict);
  console.log("Source gates: " + verdict.source + " · Live staging: " + verdict.live);
  console.log("Report: " + REPORT_PATH);
  console.log("No deployment, migration, scheduler operation, recovery, mission submission, provider activation or spend was performed.");
  return verdict.source === "PASS" && (!parsed.live || verdict.liveVerified) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
