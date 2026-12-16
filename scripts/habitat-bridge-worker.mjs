#!/usr/bin/env node
/**
 * Habitat bridge worker process (dormant unless an operator or scheduler runs it).
 *
 * This process is a caller of the authenticated gateway API, never a direct database client. It
 * runs the harmless bridge.probe adapter by default and labels local runs as simulated. It has no
 * deploy, shell, filesystem, database or spend side effects. Real provider adapters must be added
 * behind the same contract only after a real supported execution test succeeds.
 *
 * Required environment:
 *   HABITAT_BRIDGE_GATEWAY_URL   gateway origin, e.g. https://staging.example
 *   HABITAT_BRIDGE_TASKS_TOKEN   client token with tasks:write (never printed)
 *
 * Optional environment:
 *   HABITAT_BRIDGE_WORKER_LABEL  label passed to the adapter (server identity is the token client)
 *   HABITAT_BRIDGE_POLL_MS       poll interval in ms, 1000..300000 (default 10000)
 *   HABITAT_BRIDGE_SIMULATED     "false" only for an owner-approved real probe run (default "true")
 *   HABITAT_BRIDGE_ONCE          "1" to run one tick and exit
 *
 * This file does not activate any worker, workflow, schedule or environment flag.
 */
import { pathToFileURL } from "node:url";
import { createProbeAdapter, createHttpBridgeWorker } from "../ax-bridge-worker.mjs";

export function parseWorkerConfig(env = process.env) {
  const url = String(env.HABITAT_BRIDGE_GATEWAY_URL || "").trim().replace(/\/+$/, "");
  const token = String(env.HABITAT_BRIDGE_TASKS_TOKEN || "").trim();
  if (!url) return { ok: false, code: "gateway_url_required" };
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return { ok: false, code: "gateway_url_invalid" };
  if (!token) return { ok: false, code: "tasks_token_required" };
  const pollMs = Math.min(300000, Math.max(1000, Number(env.HABITAT_BRIDGE_POLL_MS) || 10000));
  const simulated = String(env.HABITAT_BRIDGE_SIMULATED ?? "true").toLowerCase() !== "false";
  const once = String(env.HABITAT_BRIDGE_ONCE || "") === "1";
  return {
    ok: true,
    gatewayUrl: url,
    token,
    workerLabel: String(env.HABITAT_BRIDGE_WORKER_LABEL || "bridge-probe-worker").slice(0, 80),
    pollMs,
    simulated,
    once
  };
}

export async function runWorker(config, { fetchImpl = fetch, log = console } = {}) {
  const adapter = createProbeAdapter({ simulated: config.simulated });
  const worker = createHttpBridgeWorker({
    baseUrl: config.gatewayUrl,
    token: config.token,
    workerId: config.workerLabel,
    adapter,
    fetchImpl
  });
  const tick = async () => {
    const result = await worker.runOnce();
    const safe = {
      ok: result.ok,
      status: result.status,
      taskId: result.taskId || null,
      missionId: result.missionId || null,
      missionStatus: result.missionStatus || null,
      code: result.code || null,
      simulated: config.simulated
    };
    log.log?.(JSON.stringify(safe));
    return result;
  };
  if (config.once) return tick();
  let stopping = false;
  let timer = null;
  let wake = null;
  const stop = () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    if (wake) wake();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let last = { ok: true, status: "idle" };
  while (!stopping) {
    last = await tick();
    if (stopping) break;
    await new Promise((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, config.pollMs);
    });
    wake = null;
  }
  return last;
}

async function main() {
  const config = parseWorkerConfig(process.env);
  if (!config.ok) {
    console.error(JSON.stringify({ ok: false, code: config.code }));
    process.exitCode = 2;
    return;
  }
  console.error(JSON.stringify({
    event: "bridge_worker_start", simulated: config.simulated, once: config.once, pollMs: config.pollMs
  }));
  const result = await runWorker(config);
  if (config.once && !result?.ok && result?.status !== "idle") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, code: "worker_failed", message: String(error?.message || error).slice(0, 160) }));
    process.exitCode = 1;
  });
}
