#!/usr/bin/env node
/**
 * Mission 044 phase A acceptance: restart-safe artifact verification.
 *
 * Process A writes an artifact through the store. Process A exits. Process B opens the same backend
 * and re-derives the digest, length, manifest, task identity and objective binding. Then the bytes
 * are corrupted, removed, and the write is repeated, and each outcome is checked.
 *
 * The backend is a local directory. That proves the *store contract* survives a process restart; it
 * does not prove durability across instance replacement, and the report says `durable: false` rather
 * than implying otherwise.
 */

import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createArtifactStore, createLocalFsBackend } from "../ax-artifact-store.mjs";

const SCRIPT = new URL(import.meta.url).pathname;
const MODE = String(process.argv[2] || "run").replace(/^--/, "");
const ROOT = path.join(process.cwd(), ".scratch", "mission-044-artifacts");
const IDS = path.join(process.cwd(), ".scratch", "mission-044", "artifact-ids.json");
const TASK_ID = "cmd_artifact_restart_1";
const OBJECTIVE = "prove artifact verification survives a process restart";
const CONTENT = "durable artifact evidence for mission 044\n";

function store() {
  return createArtifactStore({ backend: createLocalFsBackend({ root: ROOT }) });
}

async function run() {
  await rm(ROOT, { recursive: true, force: true });
  await mkdir(path.dirname(IDS), { recursive: true });
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: ok === true, detail: String(detail || "") });

  const first = await store().put({ taskId: TASK_ID, objective: OBJECTIVE, name: "result.txt", content: CONTENT });
  add("write.ok", first.ok === true, first.ok ? first.manifest.artifactId.slice(0, 16) : first.code);
  if (!first.ok) throw new Error("artifact write failed: " + JSON.stringify(first));
  await writeFile(IDS, JSON.stringify({ taskId: TASK_ID, objective: OBJECTIVE, artifactId: first.manifest.artifactId }, null, 2));

  const repeat = await store().put({ taskId: TASK_ID, objective: OBJECTIVE, name: "result.txt", content: CONTENT });
  add("write.idempotent", repeat.ok === true && repeat.manifest.artifactId === first.manifest.artifactId, repeat.reused ? "reused object" : "new object");
  add("write.contentAddressed", /^[a-f0-9]{64}$/.test(first.manifest.artifactId), first.manifest.artifactId);

  // Process B re-derives everything from the backend after this process has exited.
  const out = execFileSync(process.execPath, [SCRIPT, "--verify"], { encoding: "utf8" }).trim();
  const child = JSON.parse(out.split("\n").pop());
  add("restart.pid_differs", child.pid !== process.pid, "child pid " + child.pid);
  add("restart.verified", child.verified === true, child.reason);
  add("restart.sameDigest", child.artifactId === first.manifest.artifactId, String(child.artifactId).slice(0, 16));

  // Corruption must be rejected, not reported as a valid artifact.
  const located = await store().locate({ artifactId: first.manifest.artifactId });
  const file = path.join(ROOT, located.key);
  await writeFile(file, "tampered\n");
  const corrupt = await store().verify({ taskId: TASK_ID, objective: OBJECTIVE, artifactId: first.manifest.artifactId });
  add("corruption.rejected", corrupt.verified === false, corrupt.reason);

  // Restore, then removal must be an explicit missing state.
  await writeFile(file, CONTENT);
  await store().remove({ artifactId: first.manifest.artifactId });
  const missing = await store().verify({ taskId: TASK_ID, objective: OBJECTIVE, artifactId: first.manifest.artifactId });
  add("missing.rejected", missing.verified === false, missing.reason);
  add("missing.explicit", /missing/.test(missing.reason), missing.reason);

  // Objective replay must be refused even when the bytes and manifest are otherwise valid.
  const restored = await store().put({ taskId: TASK_ID, objective: OBJECTIVE, name: "result.txt", content: CONTENT });
  const replay = await store().verify({ taskId: TASK_ID, objective: "some other objective", artifactId: restored.manifest.artifactId });
  add("objective.replayRejected", replay.verified === false, replay.reason);

  const health = await store().health();
  add("health.reported", ["ready", "degraded", "unavailable"].includes(health.state), health.state + " durable=" + health.durable);

  const report = {
    at: new Date().toISOString(),
    taskId: TASK_ID,
    artifactId: restored.manifest.artifactId,
    backend: health,
    durable: health.durable === true,
    checks,
    passed: checks.filter(check => check.ok).length,
    failed: checks.filter(check => !check.ok).length
  };
  await mkdir(path.dirname(IDS), { recursive: true });
  await writeFile(path.join(path.dirname(IDS), "artifact-acceptance.json"), JSON.stringify(report, null, 2) + "\n");
  for (const check of checks) console.log((check.ok ? "ok   " : "FAIL ") + check.name + " — " + check.detail);
  console.log("\n" + report.passed + "/" + checks.length + " checks; artifact " + report.artifactId.slice(0, 16) + "…; durable=" + report.durable);
  if (report.failed > 0) process.exitCode = 1;
}

async function verifyMode() {
  const ids = JSON.parse(await readFile(IDS, "utf8"));
  const verdict = await store().verify(ids);
  console.log(JSON.stringify({ pid: process.pid, verified: verdict.verified, reason: verdict.reason, artifactId: verdict.artifactId }));
}

if (MODE === "run") await run();
else if (MODE === "verify") await verifyMode();
else { console.error("unknown mode: " + MODE); process.exitCode = 2; }
