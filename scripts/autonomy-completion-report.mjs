#!/usr/bin/env node
/**
 * Autonomy completion matrix.
 *
 * Reads the acceptance reports the other suites actually wrote and maps each required capability to
 * the checks that prove it. A capability is `VERIFIED_SIMULATED` only when every mapped check exists
 * and passed in this run. A missing or failed check is reported as `GAP` — the matrix never infers a
 * capability from the presence of a module.
 *
 * Every capability also carries `live: "NOT_LIVE"`. Nothing here can prove a live capability: that
 * needs demonstrated behaviour against the actual staging service and database, which this command
 * does not touch.
 *
 * Run it after the staging acceptance package (it is its last stage):
 *   node scripts/staging-acceptance-package.mjs
 *   node scripts/autonomy-completion-report.mjs
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const REPORTS = {
  "042": ".scratch/mission-042/lifecycle.json",
  "045": ".scratch/mission-045/advance.json",
  "047": ".scratch/mission-047/acceptance.json",
  "048": ".scratch/mission-048/acceptance.json",
  "049": ".scratch/mission-049/activation-guards.json"
};

const CAPABILITIES = [
  {
    id: "persistent_mission_queue",
    label: "Persistent mission queues",
    module: "d1-mission-repository.mjs + ax-mission-engine.mjs advance()",
    requires: ["042:admission.oneMission", "045:restart.assignedBeforeClose", "047:scheduler.replayNoDuplicateWork"]
  },
  {
    id: "restart_recovery",
    label: "Restart recovery",
    module: "ax-mission-engine.mjs advance() lease sweep, mission-042 lifecycle acceptance",
    requires: [
      "042:restart.freshProcessReadsMission",
      "042:restart.completedTaskNotRerunBeforeRecovery",
      "045:restart.childAdvanced",
      "047:restart.childResumedMission"
    ]
  },
  {
    id: "independent_artifact_verification",
    label: "Independent artifact verification",
    module: "ax-durable-artifact-verifier.mjs + d1-artifact-store.mjs",
    requires: [
      "042:artifact.independentlyVerifiableAfterRestart",
      "047:artifacts.independentRereadVerification",
      "047:artifacts.missionScopedKeys",
      "047:status.verifiedNeedsIdentity"
    ]
  },
  {
    id: "work_order_supervision",
    label: "Work-order supervision",
    module: "ax-operations.mjs + ax-work-order.mjs",
    requires: [
      "047:escalation.durableBeforeNotification",
      "047:escalation.replayNoDuplicate",
      "048:lanes.workOrderAndGraphStopAfterAbort"
    ]
  },
  {
    id: "bounded_recurring_advancement",
    label: "Bounded recurring advancement",
    module: "ax-bounded-scheduler.mjs + ax-advance-loop.mjs",
    requires: [
      "047:scheduler.onePath",
      "047:scheduler.explicitAndTickShareAuthority",
      "048:layer.schedulerToEngine",
      "048:scheduler.timeoutAbortsAndRecords"
    ]
  },
  {
    id: "health_monitoring",
    label: "Health monitoring",
    module: "ax-subsystem-health.mjs + ax-autonomy-status.mjs + staging-scheduler-health.yml",
    requires: [
      "047:status.failedSubsystemNotOperational",
      "049:scheduler.healthIsGatedAndMonitored"
    ]
  },
  {
    id: "durable_exception_notifications",
    label: "Durable exception notifications",
    module: "ax-exceptions.mjs escalation ledger",
    requires: [
      "042:verification.escalationDurable",
      "042:retry.escalationDurable",
      "045:ambiguous.durableBeforeNotificationFailure"
    ]
  },
  {
    id: "human_approval_gates",
    label: "Human approval gates",
    module: "ax-mission-engine.mjs approve() + ax-owner-attestation.mjs",
    requires: [
      "045:approval.workStayedGated",
      "045:approval.unsignedReleaseRefused",
      "047:approval.orderAwaitingOwner",
      "047:approval.recoveryPreservesGate"
    ]
  },
  {
    id: "unavailable_worker_or_verifier_recovery",
    label: "Recovery from unavailable workers or verifiers",
    module: "ax-mission-engine.mjs retryable refusals + ax-workforce.mjs health",
    requires: [
      "042:retry.exhaustedAssignmentVisible",
      "045:verification.failedTaskRecorded",
      "047:degraded.optionalLaneFailure"
    ]
  },
  {
    id: "cockpit_visibility",
    label: "Cockpit visibility into actual subsystem states",
    module: "ax-cockpit.mjs (subsystems, scheduler, missing[])",
    requires: ["047:status.failedSubsystemNotOperational", "049:scheduler.recurringOwnerGated"]
  }
];

async function load() {
  const loaded = {};
  const missing = [];
  for (const [id, file] of Object.entries(REPORTS)) {
    try {
      const report = JSON.parse(await readFile(path.join(ROOT, file), "utf8"));
      const map = new Map();
      for (const check of report.checks || []) map.set(String(check.name), check.ok === true);
      loaded[id] = map;
    } catch {
      missing.push(file);
      loaded[id] = new Map();
    }
  }
  return { loaded, missing };
}

async function main() {
  const { loaded, missing } = await load();
  const rows = CAPABILITIES.map((capability) => {
    const evidence = capability.requires.map((key) => {
      const [mission, name] = key.split(":");
      const present = loaded[mission]?.has(name) === true;
      return { key, mission, name, present, passed: present && loaded[mission].get(name) === true };
    });
    const failed = evidence.filter((item) => !item.passed);
    return {
      id: capability.id,
      label: capability.label,
      module: capability.module,
      state: failed.length === 0 ? "VERIFIED_SIMULATED" : "GAP",
      live: "NOT_LIVE",
      liveBlocker: "no demonstrated behaviour against the actual staging service or database",
      evidence,
      gaps: failed.map((item) => item.key)
    };
  });

  const gaps = rows.filter((row) => row.state !== "VERIFIED_SIMULATED");
  const report = {
    at: new Date().toISOString(),
    mode: "aggregated from acceptance evidence written by the real modules",
    missingReports: missing,
    capabilities: rows,
    verified: rows.filter((row) => row.state === "VERIFIED_SIMULATED").length,
    gaps: gaps.length,
    liveCapabilities: 0,
    note: "No capability is live. Staging evidence is required before any live claim; production is untouched."
  };
  const outDir = path.join(ROOT, ".scratch", "autonomy-completion");
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "matrix.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

  for (const row of rows) {
    console.log((row.state === "VERIFIED_SIMULATED" ? "ok   " : "GAP  ") + row.label +
      " — " + row.state + " · " + row.live + (row.gaps.length ? " · missing: " + row.gaps.join(", ") : ""));
  }
  console.log("\n" + report.verified + "/" + rows.length + " capabilities verified against simulated infrastructure; 0 live");
  if (missing.length) console.log("missing reports: " + missing.join(", "));
  if (gaps.length) process.exitCode = 1;
}

await main();
