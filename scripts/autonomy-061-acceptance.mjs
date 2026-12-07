#!/usr/bin/env node
/**
 * Mission 061 — one authoritative acceptance for event identity and outbox concurrency.
 *
 * Runs the focused Mission 061 suites, the 058 evidence suite, the 057 real-runtime suite and the
 * Mission 060 autonomy acceptance, then writes `.scratch/autonomy-061/acceptance.json`.
 *
 *   node scripts/autonomy-061-acceptance.mjs [--full]
 *
 * `--full` adds `npm test`. Nothing here deploys, migrates, calls staging, enables a scheduler or
 * sends a notification. `verified_live_staging` is always 0.
 */

import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, ".scratch", "autonomy-061");

const SUITES = [
  {
    id: "event-identity",
    file: "tests/mission-061-event-identity.test.mjs",
    covers: ["per-task assignment identity", "per-task verification identity", "ordering", "unknown/duplicate/cross-task events", "global sequence gaps"],
    runtime: true
  },
  {
    id: "outbox-concurrency",
    file: "tests/mission-061-outbox-concurrency.test.mjs",
    covers: ["atomic claim", "no claim stealing", "expired claim recovery", "lost claim", "backoff", "exhaustion", "ambiguous transport", "persistence failure", "redaction"],
    runtime: true
  },
  {
    id: "durable-evidence",
    file: "tests/mission-058-durable-evidence.test.mjs",
    covers: ["fresh readback", "digest recomputation", "tamper refusal", "replay cannot repair"],
    runtime: true
  },
  {
    id: "runtime-composition",
    file: "tests/mission-057-real-runtime-verification.test.mjs",
    covers: ["mounted verifier", "execution", "contradiction", "timeout", "capacity"],
    runtime: true
  },
  {
    id: "owner-boundaries",
    file: "tests/mission-060-owner-boundaries.test.mjs",
    covers: ["approval gates", "staging host pinning", "device approval"],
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

function run(command, args, { timeoutMs = 300_000 } = {}) {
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
    process.stdout.write("· " + suite.id + " … ");
    const executed = await run(process.execPath, ["--test", "--test-reporter=tap", suite.file]);
    const counts = parseTap(executed.output);
    const passed = executed.code === 0 && Number(counts.fail || 0) === 0;
    results.push({
      id: suite.id,
      file: suite.file,
      covers: suite.covers,
      status: passed ? "passed" : "failed",
      runtime_evidence: suite.runtime,
      counts: { tests: counts.tests, passed: counts.pass, failed: counts.fail, skipped: counts.skipped },
      skipped_pass_credit: false,
      ...(passed ? {} : { failure_excerpt: executed.output.split("\n").filter((line) => /^not ok|AssertionError|Error:|✖/.test(line)).slice(0, 6).join("\n").slice(0, 1200) })
    });
    process.stdout.write(passed ? "PASS\n" : "FAIL\n");
  }

  // Mission 060's acceptance is the end-to-end runtime layer this mission builds on.
  process.stdout.write("· autonomy-060 … ");
  const sixty = await run(process.execPath, ["scripts/autonomy-060-acceptance.mjs"], { timeoutMs: 300_000 });
  let sixtyReport = null;
  try {
    sixtyReport = JSON.parse(await readFile(path.join(ROOT, ".scratch", "autonomy-060", "acceptance.json"), "utf8"));
  } catch {
    sixtyReport = null;
  }
  const sixtyPassed = sixty.code === 0 && sixtyReport && Number(sixtyReport.totals?.failed || 0) === 0;
  results.push({
    id: "autonomy-060",
    file: "scripts/autonomy-060-acceptance.mjs",
    covers: ["lifecycle", "replay", "lease recovery", "duplicate events", "missing capability", "owner boundaries"],
    status: sixtyPassed ? "passed" : "failed",
    runtime_evidence: true,
    counts: {
      tests: sixtyReport?.totals?.tests ?? null,
      passed: sixtyReport?.totals?.passed ?? null,
      failed: sixtyReport?.totals?.failed ?? null,
      skipped: sixtyReport?.totals?.skipped ?? null
    },
    nested_report: sixtyReport ? { commit: sixtyReport.commit, buckets: sixtyReport.buckets } : null
  });
  process.stdout.write(sixtyPassed ? "PASS\n" : "FAIL\n");

  let checks = null;
  process.stdout.write("· repository checks … ");
  const check = await run("npm", ["run", "check"], { timeoutMs: 300_000 });
  checks = { status: check.code === 0 ? "passed" : "failed", exit: check.code };
  process.stdout.write((check.code === 0 ? "PASS" : "FAIL") + "\n");

  let fullSuite = null;
  if (full) {
    process.stdout.write("· full npm test … ");
    const suite = await run("npm", ["test"], { timeoutMs: 900_000 });
    fullSuite = { status: suite.code === 0 ? "passed" : "failed", exit: suite.code, excerpt: suite.code === 0 ? null : suite.output.slice(-1500) };
    process.stdout.write((suite.code === 0 ? "PASS" : "FAIL") + "\n");
  }

  const totals = results.reduce((acc, item) => ({
    tests: acc.tests + (Number(item.counts.tests) || 0),
    passed: acc.passed + (Number(item.counts.passed) || 0),
    failed: acc.failed + (Number(item.counts.failed) || 0),
    skipped: acc.skipped + (Number(item.counts.skipped) || 0)
  }), { tests: 0, passed: 0, failed: 0, skipped: 0 });

  const report = {
    mission: "061-durable-event-identity-and-notification-outbox",
    generated_at: startedAt,
    commit,
    environment: "local-sqlite-production-repositories",
    results,
    totals,
    checks,
    full_suite: fullSuite,
    buckets: {
      passed: results.filter((item) => item.status === "passed").length,
      failed: results.filter((item) => item.status === "failed").length,
      blocked: 0,
      skipped: totals.skipped,
      simulated: 2,
      verified_real_runtime: results.filter((item) => item.runtime_evidence && item.status === "passed").length,
      verified_live_staging: 0
    },
    migration: {
      required: false,
      reason: "Claims use the existing status/attempts/updated_at columns: `delivering` is the claim state, `attempts` is the fencing token and `updated_at` is the lease clock. No DDL was applied or proposed."
    },
    staging: {
      verified: false,
      reason: "No staging request was made. Live proof requires a deploy of this head and an owner-dispatched mission.",
      blockers: [
        "the acceptance head is not deployed to staging",
        "staging still runs 8b9a0fd8, which predates the verifier-selection and lease-worker fixes",
        "a live mission must be owner-dispatched and read back independently"
      ]
    },
    limitations: [
      "SQLite behind the D1 HTTP shape is a durable simulation, not live D1 concurrency proof.",
      "No external notification transport is activated; delivery is proven at the outbox contract only.",
      "Artifacts remain a local filesystem fallback until migration 0032 is applied on the target."
    ]
  };

  await mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, "acceptance.json");
  await writeFile(file, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log("\n" + totals.passed + "/" + totals.tests + " tests passed, " + totals.failed + " failed, " + totals.skipped + " skipped");
  console.log("buckets:", JSON.stringify(report.buckets));
  console.log("report:", path.relative(ROOT, file));
  if (totals.failed > 0 || checks.status !== "passed" || (fullSuite && fullSuite.status !== "passed")) process.exitCode = 1;
}

await main();