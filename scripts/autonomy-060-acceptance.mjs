#!/usr/bin/env node
/**
 * Mission 060 — one authoritative local autonomy acceptance.
 *
 * Runs the acceptance suites that compose the real runtime (production constructors, real worker
 * adapters, durable SQLite-backed repositories) and writes a machine-readable report. It does not
 * deploy, migrate, dispatch a workflow, contact staging, enable a scheduler or send a notification.
 *
 *   node scripts/autonomy-060-acceptance.mjs [--full]
 *
 * `--full` adds `npm run check`. The report is written even when a suite fails. A green report is
 * local evidence only: `verified_live` is always 0 unless the staging mission is separately run and
 * read back by the owner.
 */

import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, ".scratch", "autonomy-060");

const SUITES = [
  {
    id: "e2e-runtime",
    file: "tests/mission-060-autonomy-e2e.test.mjs",
    covers: ["durable creation", "queue admission", "leases", "execution", "verification", "fresh readback", "replay", "expired lease recovery", "duplicate events", "missing capability", "missing lease schema"],
    runtime: true
  },
  {
    id: "durable-evidence",
    file: "tests/mission-058-durable-evidence.test.mjs",
    covers: ["event identity/order", "worker evidence", "verifier evidence", "digest recomputation", "tamper refusal", "replay cannot repair"],
    runtime: true
  },
  {
    id: "runtime-composition",
    file: "tests/mission-057-real-runtime-verification.test.mjs",
    covers: ["mounted verifier selection", "execution", "contradictory verification", "timeout", "capacity", "missing verifier fail-closed"],
    runtime: true
  },
  {
    id: "verifier-selection",
    file: "tests/mission-056-verifier-selection.test.mjs",
    covers: ["independent verifier selection"],
    runtime: true
  },
  {
    id: "leases",
    file: "tests/workforce-v1-leases.test.mjs",
    covers: ["exclusive lease", "renewal", "expiry", "at-most-once execution"],
    runtime: true
  },
  {
    id: "recovery",
    file: "tests/ax-integrated-recovery.test.mjs",
    covers: ["recovery engine", "interrupted work", "stale ownership"],
    runtime: true
  },
  {
    id: "owner-actions",
    file: "tests/mission-060-owner-boundaries.test.mjs",
    covers: ["deployment", "migration", "purchases", "publication", "provider activation", "device actions", "notifications"],
    runtime: false
  },
  {
    id: "lease-reclaim",
    file: "tests/ax-lease-reclaim.test.mjs",
    covers: ["lease reclaim after loss"],
    runtime: true
  },
  {
    id: "owner-boundaries",
    file: "tests/autonomy-activation-boundaries.test.mjs",
    covers: ["push allowlist empty", "owner approval boundaries"],
    runtime: false
  },
  {
    id: "owner-security",
    file: "tests/ax-owner-security.test.mjs",
    covers: ["owner attestation", "privileged action contract"],
    runtime: false
  },
  {
    id: "alert-outbox",
    file: "tests/ax-notifications.test.mjs",
    covers: ["durable alert outbox", "dedupe", "pending/failed", "bounded retry", "honest delivery"],
    runtime: false
  }
];

function sha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function run(command, args, { timeoutMs = 240_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: 1, output: String(error.message || error) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, output }); });
  });
}

function parseTap(output) {
  const number = (label) => {
    const match = output.match(new RegExp("^# " + label + " (\\d+)$", "m"));
    return match ? Number(match[1]) : null;
  };
  return { tests: number("tests"), pass: number("pass"), fail: number("fail"), skipped: number("skipped") };
}

async function main() {
  const full = process.argv.includes("--full");
  const startedAt = new Date().toISOString();
  const commit = sha();
  const results = [];

  for (const suite of SUITES) {
    process.stdout.write("· " + suite.id + " (" + suite.file + ") … ");
    const runResult = await run(process.execPath, ["--test", "--test-reporter=tap", suite.file]);
    const counts = parseTap(runResult.output);
    const passed = runResult.code === 0 && Number(counts.fail || 0) === 0;
    results.push({
      id: suite.id,
      file: suite.file,
      covers: suite.covers,
      status: passed ? "passed" : runResult.output.includes("BLOCKED") ? "blocked" : "failed",
      runtime_evidence: suite.runtime,
      counts: {
        tests: counts.tests,
        passed: counts.pass,
        failed: counts.fail,
        skipped: counts.skipped
      },
      // A skip is never counted as a pass. It is reported so an owner can see what did not run.
      skipped_pass_credit: false
    });
    process.stdout.write(passed ? "PASS" + (counts.skipped ? " (" + counts.skipped + " skipped)" : "") + "\n" : "FAIL\n");
    if (!passed) {
      const tail = runResult.output.split("\n").filter((line) => /^not ok|AssertionError|Error:|✖/.test(line)).slice(0, 6).join("\n");
      results[results.length - 1].failure_excerpt = tail.slice(0, 1200);
    }
  }

  let checks = null;
  if (full) {
    process.stdout.write("· repository checks … ");
    const check = await run("npm", ["run", "check"], { timeoutMs: 240_000 });
    checks = { status: check.code === 0 ? "passed" : "failed", exit: check.code };
    process.stdout.write((check.code === 0 ? "PASS" : "FAIL") + "\n");
    if (check.code !== 0) checks.excerpt = check.output.slice(-1500);
  }

  const totals = results.reduce((acc, item) => ({
    tests: acc.tests + (item.counts.tests || 0),
    passed: acc.passed + (item.counts.passed || 0),
    failed: acc.failed + (item.counts.failed || 0),
    skipped: acc.skipped + (item.counts.skipped || 0)
  }), { tests: 0, passed: 0, failed: 0, skipped: 0 });

  const report = {
    mission: "060-end-to-end-autonomy-readiness",
    generated_at: startedAt,
    commit,
    starting_commit: process.env.MISSION_060_START || null,
    environment: "local-sqlite-real-runtime",
    results,
    totals,
    buckets: {
      passed: results.filter((item) => item.status === "passed").length,
      failed: results.filter((item) => item.status === "failed").length,
      blocked: results.filter((item) => item.status === "blocked").length,
      skipped: totals.skipped,
      simulated: results.filter((item) => !item.runtime_evidence && item.status === "passed").length,
      verified_real_runtime: results.filter((item) => item.runtime_evidence && item.status === "passed").length,
      verified_live_staging: 0
    },
    staging: {
      verified: false,
      reason: "No live staging mission was executed. Deploy of the acceptance head and an owner-dispatched mission are required.",
      deployed_commit_last_observed: "8b9a0fd8",
      required_owner_action: [
        "merge the canonical chain including this branch",
        "manually deploy staging/integration on Render",
        "dispatch staging-scheduler-tick.yml with first_mission=submit-first",
        "read the mission, events and durable evidence back"
      ]
    },
    checks,
    limitations: [
      "A green local report is not proof of live staging autonomy.",
      "Owner-alert delivery is proven at the outbox boundary only; no external message was sent.",
      "Artifacts use the local filesystem fallback unless migration 0032 is applied on the target."
    ]
  };

  await mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, "acceptance.json");
  await writeFile(file, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log("\n" + totals.passed + "/" + totals.tests + " tests passed, " + totals.failed + " failed, " + totals.skipped + " skipped");
  console.log("buckets:", JSON.stringify(report.buckets));
  console.log("report:", path.relative(ROOT, file));
  if (totals.failed > 0 || (checks && checks.status !== "passed")) process.exitCode = 1;
}

await main();