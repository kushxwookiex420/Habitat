import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createMission179Stack } from "./mission-179-stack.mjs";
import {
  acknowledgeExecutionStart,
  acknowledgeTask,
  deliverExpectedTask
} from "../../ax-execution-bridge.mjs";

export { createMission179Stack };
export const NOW = Date.parse("2026-12-11T12:00:00.000Z");

let nonceSeq = 0;
export function nextNonce(label = "call") {
  nonceSeq += 1;
  return "mission181_" + String(label).replace(/[^A-Za-z0-9_]/g, "") + "_" + nonceSeq;
}

export function commitFor(tag) {
  return createHash("sha1").update(String(tag)).digest("hex");
}

export function headers(token, label = "call", at = NOW) {
  return {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    "x-ax-nonce": nextNonce(label),
    "x-ax-timestamp": String(at)
  };
}

export async function request(stack, token, method, path, { body, label = "call", authenticated = true } = {}) {
  const response = await fetch(stack.base + path, {
    method,
    headers: authenticated ? headers(token, label, stack.now()) : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let parsed = null;
  try { parsed = await response.json(); } catch { parsed = null; }
  return { status: response.status, body: parsed };
}

export function deliveryPayload(key, kind, commit) {
  return {
    idempotencyKey: key,
    spec: {
      objective: "Mission 181 regression task (" + kind + ") " + key,
      acceptanceCriteria: [
        "The task has one immutable mission identity",
        "Every lifecycle transition is durable and authorized"
      ],
      project: "staging-acceptance",
      constraints: ["read-only", "no deploy", "no provider", "no spend"]
    },
    delivery: { kind, commit }
  };
}

export async function submit(stack, missionsToken, { key, kind = "bridge.probe", commit }) {
  const sha = commit || commitFor(key + "|" + kind);
  const normalizedKey = String(key).replace(/[^A-Za-z0-9_-]/g, "_");
  const safeKey = normalizedKey.length >= 16
    ? normalizedKey.slice(0, 128)
    : (normalizedKey + "_mission181_key").slice(0, 128);
  const result = await request(stack, missionsToken, "POST", "/ax/v1/chatgpt/missions", {
    body: deliveryPayload(safeKey, kind, sha), label: "submit"
  });
  assert.equal(result.status, 202, JSON.stringify(result.body));
  return { ...result.body, commit: sha };
}

export async function runningTask(stack, {
  key, kind = "bridge.probe", commit, owner = "worker.test", leaseMs = 30000, ackLeaseMs = 45000
} = {}) {
  const missions = await stack.issue(["missions:write", "missions:read"]);
  const task = await submit(stack, missions.token, { key, kind, commit });
  const delivered = await deliverExpectedTask({ query: stack.query, taskId: task.taskId, owner, leaseMs, now: stack.now() });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const acknowledged = await acknowledgeTask({
    query: stack.query, taskId: task.taskId, owner, receipt: delivered.receipt,
    leaseMs: ackLeaseMs, leaseToken: delivered.leaseToken, now: stack.now()
  });
  assert.equal(acknowledged.ok, true, JSON.stringify(acknowledged));
  const started = await acknowledgeExecutionStart({
    query: stack.query, taskId: task.taskId, owner, receipt: delivered.receipt,
    leaseToken: acknowledged.leaseToken, now: stack.now()
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  return {
    ...task, missions, owner, receipt: delivered.receipt,
    leaseToken: started.leaseToken || acknowledged.leaseToken || delivered.leaseToken,
    fencingVersion: started.fencingVersion,
    delivered, acknowledged, started
  };
}
