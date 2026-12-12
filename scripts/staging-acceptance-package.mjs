#!/usr/bin/env node
/**
 * One reproducible staging acceptance command.
 *
 * Runs every check the staging cut-over depends on, in order, and writes an aggregated report to
 * `.scratch/staging-acceptance/report.json`. It never deploys, migrates, dispatches a workflow,
 * enables recurring execution, activates a provider or makes an external call.
 *
 * What each stage proves, and against what:
 *
 *   unit-suite              the full node:test suite (npm test)
 *   mission-042             durable mission lifecycle, escalation and restart acceptance
 *   mission-045             one authoritative advancement path
 *   mission-047             cross-mission canonical stack integration
 *   mission-048             bounded cancellation and deadline propagation
 *   mission-049             staging activation permissions (static, offline)
 *   migrations              migration graph integrity (no duplicate or out-of-order ids)
 *   openapi                 exported contract matches the committed document
 *   security-contracts      authorization/owner-security/isolation contracts
 *   production-refusal      the staging guard refuses a production target
 *   artifact-persistence    D1-shaped artifact write/read/verify (local SQLite, not live D1)
 *   restart-persistence     mission restart recovery through a real OS process
 *   scheduler-recovery      bounded scheduler timeout, interruption and recovery
 *
 * HONESTY: every persistence stage runs against SQLite behind the D1 query shape. Nothing here is
 * live Cloudflare D1, live staging, or production. The report records that explicitly.
 *
 * Usage:
 *   node scripts/staging-acceptance-package.mjs            # everything
 *   node scripts/staging-acceptance-package.mjs --skip-tests  # skip the full unit suite
 *   node scripts/staging-acceptance-package.mjs --live        # add the read-only staging stage
 *
 * `--live` is opt-in because it is the only stage that needs the staging service to be awake. It
 * still issues GET requests only and refuses every non-staging host.
 */

import { spawnSync, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const LOG_DIR = path.join(ROOT, ".scratch", "staging-acceptance");
const SKIP_TESTS = process.argv.includes("--skip-tests");
const LIVE = process.argv.includes("--live");
const NOW = () => new Date().toISOString();

const STAGES = [
  {
    id: "unit-suite",
    label: "Full node:test suite",
    kind: "unit",
    infrastructure: "simulated",
    command: ["npm", ["test"]],
    timeout: 900_000,
    optional: SKIP_TESTS,
    skipReason: "--skip-tests"
  },
  {
    id: "mission-064",
    label: "Assignment release and recovery across every post-assignment failure",
    kind: "adversarial",
    infrastructure: "simulated-d1-real-runtime",
    command: ["node", ["--test", "tests/mission-064-assignment-recovery.test.mjs"]],
    timeout: 180_000
  },
  {
    id: "mission-042",
    label: "Mission 042 durable lifecycle and escalation",
    kind: "acceptance",
    infrastructure: "simulated",
    command: ["node", ["scripts/mission-042-lifecycle-acceptance.mjs"]],
    timeout: 300_000,
    evidence: ".scratch/mission-042/lifecycle.json"
  },
  {
    id: "mission-045",
    label: "Mission 045 one authoritative advancement path",
    kind: "acceptance",
    infrastructure: "simulated",
    command: ["node", ["scripts/mission-045-unified-advance-acceptance.mjs"]],
    timeout: 300_000,
    evidence: ".scratch/mission-045/advance.json"
  },
  {
    id: "mission-047",
    label: "Mission 047 canonical stack integration",
    kind: "acceptance",
    infrastructure: "simulated",
    command: ["node", ["scripts/mission-047-canonical-stack-acceptance.mjs"]],
    timeout: 600_000,
    evidence: ".scratch/mission-047/acceptance.json"
  },
  {
    id: "mission-048",
    label: "Mission 048 cancellation and deadline propagation",
    kind: "acceptance",
    infrastructure: "simulated",
    command: ["node", ["scripts/mission-048-cancellation-acceptance.mjs"]],
    timeout: 300_000,
    evidence: ".scratch/mission-048/acceptance.json"
  },
  {
    id: "mission-060",
    label: "Mission 060 end-to-end real runtime, leases, replay and expiry recovery",
    kind: "acceptance",
    infrastructure: "simulated-d1-real-runtime",
    command: ["node", ["--test", "tests/mission-060-autonomy-e2e.test.mjs"]],
    timeout: 300_000
  },
  {
    id: "notification-outbox",
    label: "Durable notification outbox, dedupe, bounded retry and honest delivery",
    kind: "unit",
    infrastructure: "simulated",
    command: ["node", ["--test", "tests/ax-notifications.test.mjs"]],
    timeout: 180_000
  },
  {
    id: "mission-049",
    label: "Mission 049 staging activation permissions",
    kind: "contract",
    infrastructure: "static",
    command: ["node", ["scripts/mission-049-staging-activation-acceptance.mjs"]],
    timeout: 120_000,
    evidence: ".scratch/mission-049/activation-guards.json"
  },
  {
    id: "mission-056",
    label: "Mission 056 bounded worker path for the first verified staging mission",
    kind: "acceptance",
    infrastructure: "simulated",
    command: ["node", ["scripts/mission-056-first-mission-acceptance.mjs"]],
    timeout: 300_000,
    evidence: ".scratch/mission-056/acceptance.json"
  },
  {
    id: "migrations",
    label: "Database migration graph integrity",
    kind: "contract",
    infrastructure: "static",
    command: ["npm", ["run", "migrations:check"]],
    timeout: 120_000
  },
  {
    id: "openapi",
    label: "OpenAPI contract matches the export",
    kind: "contract",
    infrastructure: "static",
    command: ["npm", ["run", "openapi:check"]],
    timeout: 120_000
  },
  {
    id: "security-contracts",
    label: "Authorization, owner security and isolation contracts",
    kind: "contract",
    infrastructure: "simulated",
    command: ["node", ["--test",
      "tests/ax-owner-security.test.mjs",
      "tests/ax-adversarial-auth.test.mjs",
      "tests/ax-security-log.test.mjs",
      "tests/workforce-identity-security.test.mjs",
      "tests/sandbox-security-contract.test.mjs"
    ]],
    timeout: 300_000
  },
  {
    id: "auth-002-durable-revoke",
    label: "Mission revocation needs a verified owner device at the durable boundary",
    kind: "adversarial",
    infrastructure: "simulated",
    command: ["node", ["--test", "tests/durable-revoke-authority.test.mjs", "tests/authz-closure.test.mjs"]],
    timeout: 300_000
  },
  {
    id: "production-refusal",
    label: "Staging guard refuses a production target",
    kind: "contract",
    infrastructure: "static",
    command: ["node", ["--test", "tests/staging-guard.test.mjs", "tests/staging-isolation.test.mjs"]],
    timeout: 180_000
  },
  {
    id: "artifact-persistence",
    label: "D1-shaped artifact write/read/verify (local SQLite, not live D1)",
    kind: "acceptance",
    infrastructure: "simulated-d1",
    command: ["node", ["scripts/artifact-store-acceptance.mjs"]],
    timeout: 300_000
  },
  {
    id: "restart-persistence",
    label: "Mission restart recovery through a real OS process",
    kind: "acceptance",
    infrastructure: "simulated",
    command: ["node", ["--test", "tests/mission-042-lifecycle-acceptance.test.mjs", "tests/ax-mission-engine.test.mjs"]],
    timeout: 300_000
  },
  {
    id: "scheduler-recovery",
    label: "Bounded scheduler timeout, interruption and recovery",
    kind: "unit",
    infrastructure: "simulated",
    command: ["node", ["--test", "tests/ax-bounded-scheduler.test.mjs", "tests/ax-advance-loop.test.mjs"]],
    timeout: 300_000
  },
  {
    id: "autonomy-completion",
    label: "Autonomy completion matrix (from this run's evidence)",
    kind: "report",
    infrastructure: "simulated",
    command: ["node", ["scripts/autonomy-completion-report.mjs"]],
    timeout: 120_000,
    evidence: ".scratch/autonomy-completion/matrix.json"
  },
  {
    id: "live-staging",
    label: "Live staging autonomy classification (read-only, GET only)",
    kind: "acceptance",
    infrastructure: "live",
    command: ["node", ["scripts/live-staging-acceptance.mjs"]],
    timeout: 300_000,
    optional: !LIVE,
    skipReason: "--live not given",
    evidence: ".scratch/mission-055/live-acceptance.json"
  }
];

function commitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function tail(text, limit = 1200) {
  const value = String(text || "");
  return value.length > limit ? value.slice(value.length - limit) : value;
}

async function main() {
  await mkdir(LOG_DIR, { recursive: true });
  const results = [];

  for (const stage of STAGES) {
    const startedAt = Date.now();
    if (stage.optional) {
      results.push({ id: stage.id, label: stage.label, kind: stage.kind, infrastructure: stage.infrastructure, skipped: true, reason: stage.skipReason });
      console.log("skip " + stage.id + " (" + stage.skipReason + ")");
      continue;
    }
    process.stdout.write("run  " + stage.id + " — " + stage.label + " ... ");
    const [bin, args] = stage.command;
    const executed = spawnSync(bin, args, {
      cwd: ROOT,
      encoding: "utf8",
      timeout: stage.timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, NEXUS_RUNTIME_ENABLED: "" }
    });
    const ok = executed.status === 0;
    const durationMs = Date.now() - startedAt;
    await writeFile(
      path.join(LOG_DIR, stage.id + ".log"),
      [executed.stdout || "", executed.stderr || ""].join("\n"),
      "utf8"
    );
    let evidence = null;
    if (stage.evidence) {
      try {
        evidence = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(ROOT, stage.evidence), "utf8"));
      } catch {
        evidence = null;
      }
    }
    results.push({
      id: stage.id,
      label: stage.label,
      kind: stage.kind,
      infrastructure: stage.infrastructure,
      ok,
      exitCode: executed.status,
      durationMs,
      evidencePath: stage.evidence || null,
      evidence,
      passed: evidence && Number.isFinite(evidence.passed) ? evidence.passed : null,
      failed: evidence && Number.isFinite(evidence.failed) ? evidence.failed : null,
      failure: ok ? null : tail((executed.stderr || "") + (executed.stdout || ""))
    });
    console.log(ok ? "ok (" + durationMs + "ms)" : "FAIL (" + durationMs + "ms)");
    if (!ok) console.log(tail((executed.stderr || "") + (executed.stdout || ""), 1500));
  }

  const failed = results.filter((result) => !result.ok && !result.skipped);
  const liveStage = results.find((result) => result.id === "live-staging");
  const liveEvidence = liveStage?.evidence || null;
  const byId = (id) => results.find((result) => result.id === id) || null;
  const report = {
    at: NOW(),
    command: "node scripts/staging-acceptance-package.mjs" + (SKIP_TESTS ? " --skip-tests" : "") + (LIVE ? " --live" : ""),
    commit: commitSha(),
    environment: {
      identity: "local-sqlite-production-repositories",
      liveStagingRequested: LIVE,
      deployed: liveEvidence?.staging || null
    },
    stages: results,
    passed: results.filter((result) => result.ok).length,
    failed: failed.length,
    skipped: results.filter((result) => result.skipped).length,
    evidence: {
      unit_suite: byId("unit-suite"),
      adversarial: byId("mission-064"),
      real_runtime: ["mission-060", "mission-042", "mission-047", "mission-064", "restart-persistence"]
        .map((id) => byId(id)).filter(Boolean),
      lifecycle_recovery: ["mission-042", "mission-060"].map((id) => byId(id)).filter(Boolean),
      independent_verification: ["mission-058", "mission-060", "mission-042"].map((id) => byId(id)).filter(Boolean),
      notifications: byId("notification-outbox"),
      staging_preflight: liveStage || null,
      live_verified_capabilities: liveEvidence?.summary?.VERIFIED_STAGING ?? null,
      live_blocked_capabilities: liveEvidence?.blockers ?? null,
      simulated_vs_live: {
        local_stages: results.filter((result) => !result.skipped && result.infrastructure !== "live").length,
        live_stages: results.filter((result) => !result.skipped && result.infrastructure === "live").length,
        proven_live: liveEvidence?.summary?.VERIFIED_STAGING ?? 0,
        live_blocked: liveEvidence?.summary?.BLOCKED ?? null,
        live_degraded: liveEvidence?.summary?.DEGRADED ?? null
      }
    },
    infrastructure: {
      liveD1: null,
      liveStagingService: LIVE,
      productionTouched: false,
      deployed: false,
      migrated: false,
      recurringEnabled: false,
      providerActivated: false,
      externalCalls: false
    },
    note: LIVE
      ? "The live stage reads the deployed staging service with GET requests only and classifies each capability from that response. Durable D1 writes are not performed by this command; they are proven separately by the owner-dispatched staging mission, which reads its own record back."
      : "Persistence stages use SQLite behind the D1 query shape. Live Cloudflare D1 and live staging are NOT exercised by this command; pass --live to add the read-only staging classification."
  };
  await writeFile(path.join(LOG_DIR, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log("\n" + (report.passed + "/" + (results.length - report.skipped)) + " stages passed" +
    (report.skipped ? ", " + report.skipped + " skipped" : ""));
  console.log("live D1 writes: not performed · live staging read: " + (LIVE ? "yes" : "no") + " · production touched: no");
  console.log("report: .scratch/staging-acceptance/report.json");
  if (failed.length) {
    console.log("failed: " + failed.map((result) => result.id).join(", "));
    process.exitCode = 1;
  }
}

await main();
