#!/usr/bin/env node
/**
 * Mission 209 default-branch containment gate (read-only).
 *
 * This gate protects execution-capable default-branch workers during publication preparation.
 * Scheduled and manual triggers must pass the Mission 206 staging execution gate plus exact
 * repository, branch and trigger checks. Missing, empty, malformed, unexpected or implicit runtime
 * values fail closed.
 *
 * Mission 209 deliberately keeps activation OFF even when every authorization value is exact:
 * `execute` and `runtimeEnabled` are always false. A later owner-approved mission must change
 * policy before any worker, scheduler, D1 or runtime path can execute.
 *
 * The module evaluates non-secret configuration only. It has no network, database, child-process
 * or wrangler access. It never logs tokens, secrets or raw database identifiers.
 */

import { appendFileSync } from "node:fs";
import { evaluateStagingExecutionGate } from "./staging-execution-gate.mjs";

export const DEFAULT_BRANCH_GATE_VERSION = "M209-default-branch-gate-v1";
export const DEFAULT_BRANCH_ACTIVATION_POLICY = "mission_209_activation_disabled";
export const ALLOWED_DEFAULT_BRANCH_EVENTS = Object.freeze(["schedule", "workflow_dispatch"]);
export const ALLOWED_GATE_KINDS = Object.freeze(["task", "nexus"]);
export const EXPECTED_GITHUB_REPOSITORY = "kushxwookiex420/Habitat";
export const EXPECTED_GITHUB_REF = "refs/heads/main";

function runtimeRequested(env) {
  if (env.NEXUS_RUNTIME_ENABLED === undefined || env.NEXUS_RUNTIME_ENABLED === "") return false;
  return env.NEXUS_RUNTIME_ENABLED !== "false";
}

function legacyAutonomyRequested(env) {
  if (env.HABITAT_STAGING_AUTONOMY_ENABLED === undefined || env.HABITAT_STAGING_AUTONOMY_ENABLED === "") return false;
  return env.HABITAT_STAGING_AUTONOMY_ENABLED !== "false";
}

export function evaluateDefaultBranchGate(kind, env = {}) {
  const baseGate = evaluateStagingExecutionGate(env);
  const reasons = [...baseGate.reasons];
  const eventName = typeof env.GITHUB_EVENT_NAME === "string" ? env.GITHUB_EVENT_NAME : "";
  const repository = typeof env.GITHUB_REPOSITORY === "string" ? env.GITHUB_REPOSITORY : "";
  const ref = typeof env.GITHUB_REF === "string" ? env.GITHUB_REF : "";

  if (!ALLOWED_GATE_KINDS.includes(kind)) reasons.push("gate_kind_invalid");
  if (repository !== EXPECTED_GITHUB_REPOSITORY) reasons.push("repository_not_allowed");
  if (ref !== EXPECTED_GITHUB_REF) reasons.push("ref_not_allowed");
  if (!ALLOWED_DEFAULT_BRANCH_EVENTS.includes(eventName)) reasons.push("trigger_not_allowed");
  if (runtimeRequested(env)) reasons.push("runtime_enablement_implicit_rejected");

  const nexusAuthorized = env.NEXUS_SCHEDULER_EXECUTION_AUTHORIZED === "true";
  const manualTickAuthorized = env.NEXUS_MANUAL_RUN_TICK === "true";
  if (kind === "nexus") {
    if (!nexusAuthorized) reasons.push("nexus_scheduler_authorization_missing");
    if (eventName === "workflow_dispatch" && !manualTickAuthorized) reasons.push("manual_run_tick_not_authorized");
    if (legacyAutonomyRequested(env)) reasons.push("legacy_autonomy_flag_rejected");
  }

  const uniqueReasons = [...new Set(reasons)];
  const authorizationSatisfied = uniqueReasons.length === 0;
  // Mission 209 policy: authorization evaluation can succeed, but execution stays disabled.
  const execute = false;
  const runtimeEnabled = false;

  return {
    ok: false,
    version: DEFAULT_BRANCH_GATE_VERSION,
    evaluate: true,
    kind: ALLOWED_GATE_KINDS.includes(kind) ? kind : null,
    execute,
    authorizationSatisfied,
    activated: false,
    runtimeEnabled,
    activationBlocked: true,
    policy: DEFAULT_BRANCH_ACTIVATION_POLICY,
    scope: "staging",
    trigger: eventName || null,
    repository: repository || null,
    ref: ref || null,
    schedulerAuthorized: kind === "nexus" ? nexusAuthorized : null,
    manualTickAuthorized: kind === "nexus" ? manualTickAuthorized : null,
    status: authorizationSatisfied ? DEFAULT_BRANCH_ACTIVATION_POLICY : "default_branch_gate_denied",
    reasons: authorizationSatisfied ? [DEFAULT_BRANCH_ACTIVATION_POLICY] : uniqueReasons,
    reason: authorizationSatisfied ? DEFAULT_BRANCH_ACTIVATION_POLICY : uniqueReasons[0],
    target: baseGate.target,
    expectedCommit: baseGate.expectedCommit,
    baseGateStatus: baseGate.status,
    baseGateReasons: baseGate.reasons,
    secretsLogged: false,
    legacyFallback: false,
    mutationsPerformed: false,
    networkUsed: false
  };
}

export function evaluateTaskWorkerGate(env = {}) {
  return evaluateDefaultBranchGate("task", env);
}

export function evaluateNexusWorkerGate(env = {}) {
  return evaluateDefaultBranchGate("nexus", env);
}

export function formatDefaultBranchGateSummary(result) {
  const lines = [
    `Default-branch ${result.kind || "unknown"} worker gate: DISABLED`,
    "Scope: staging",
    `Repository: ${result.repository || "unknown"}`,
    `Ref: ${result.ref || "unknown"}`,
    `Trigger: ${result.trigger || "unknown"}`,
    `Execute: ${result.execute === true ? "true" : "false"}`,
    `Runtime enabled: ${result.runtimeEnabled === true ? "true" : "false"}`,
    `Authorization satisfied: ${result.authorizationSatisfied === true ? "true" : "false"}`,
    `Status: ${result.status}`,
    `Policy: ${result.policy}`,
    `Reason: ${result.reason || "unknown"}`,
    "Activation is disabled in Mission 209. No worker, scheduler, D1 or runtime call was made."
  ];
  return lines.join("\n");
}

export function writeDefaultBranchGateOutputs(result, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) return;
  const lines = [
    "execute=false",
    `authorization_satisfied=${result.authorizationSatisfied === true ? "true" : "false"}`,
    "runtime_enabled=false",
    `expected_commit=${result.expectedCommit || ""}`,
    `gate_status=${result.status}`,
    `gate_reason=${result.reason || "unknown"}`
  ];
  appendFileSync(outputPath, lines.join("\n") + "\n");
}

function parseCli(args) {
  let kind = null;
  let githubOutput = false;
  let summary = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--kind") {
      if (kind !== null) return { ok: false, code: "gate_arguments_invalid" };
      kind = args[index + 1];
      index += 1;
    } else if (arg === "--github-output") {
      githubOutput = true;
    } else if (arg === "--summary") {
      summary = true;
    } else {
      return { ok: false, code: "gate_arguments_invalid" };
    }
  }
  if (!ALLOWED_GATE_KINDS.includes(kind)) return { ok: false, code: "gate_kind_invalid" };
  return { ok: true, kind, githubOutput, summary };
}

function runCli(args = process.argv.slice(2), env = process.env) {
  const parsed = parseCli(args);
  if (!parsed.ok) {
    console.log(JSON.stringify({
      ok: false,
      version: DEFAULT_BRANCH_GATE_VERSION,
      execute: false,
      runtimeEnabled: false,
      code: parsed.code,
      networkUsed: false,
      mutationsPerformed: false
    }, null, 2));
    process.exitCode = 1;
    return;
  }
  const result = parsed.kind === "nexus" ? evaluateNexusWorkerGate(env) : evaluateTaskWorkerGate(env);
  console.log(JSON.stringify(result, null, 2));
  if (parsed.githubOutput) writeDefaultBranchGateOutputs(result, env.GITHUB_OUTPUT);
  if (parsed.summary && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, formatDefaultBranchGateSummary(result) + "\n");
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runCli();
}
