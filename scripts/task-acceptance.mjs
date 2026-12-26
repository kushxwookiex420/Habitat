#!/usr/bin/env node
/**
 * Staging task-ledger acceptance runner.
 *
 * Drives the real ledger module against a throwaway in-memory database and prints one JSON object:
 * { ok, status, checks: [{ name, ok, detail }] }. It never touches staging, never sends a request,
 * and never approves anything: the directive it injects is an inert test task.
 *
 *   node scripts/task-acceptance.mjs
 */
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  authorizeGithubEvent, claimNextTask, claimTask, completeTask, intakeGithubEvent,
  readTask, recordProgress, renewLease, sweepExpiredLeases, verifyGithubSignature
} from "../ax-task-deliveries.mjs";

const openTaskFence = async () => ({ readable: true, enabled: true });
const SECRET = "acceptance-webhook-secret";
const ACTOR = 332042516;
const ALLOW = { allowActorIds: [ACTOR], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149] };
const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: Boolean(ok), detail: String(detail) }); return Boolean(ok); };

function ledger() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = database.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return { database, query };
}

const payload = (body = "/habitat-task acceptance run") => ({
  action: "created",
  repository: { full_name: "kushxwookiex420/Habitat" },
  sender: { id: ACTOR, login: "owner" },
  issue: { number: 149 },
  comment: { body }
});
const raw = (value) => JSON.stringify(value);
const sign = (body) => "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");

async function main() {
  const { database, query } = ledger();
  const body = raw(payload());

  check("signature accepts the exact raw bytes", verifyGithubSignature({ secret: SECRET, body, signature: sign(body) }).ok);
  check("signature rejects a forged value", verifyGithubSignature({ secret: SECRET, body, signature: "sha256=" + "0".repeat(64) }).code === "signature_invalid");
  check("signature rejects a re-serialised body", verifyGithubSignature({ secret: SECRET, body: raw(payload("x")), signature: sign(body) }).ok === false);

  const base = { query, event: "issue_comment", payload: payload(), ...ALLOW };
  check("unauthorized actor rejected", (await intakeGithubEvent({ ...base, deliveryId: "d-actor", payload: payload(), ...ALLOW, allowActorIds: [1] })).code === "actor_not_allowed");
  check("unauthorized repository rejected", (await intakeGithubEvent({ ...base, deliveryId: "d-repo", payload: { ...payload(), repository: { full_name: "other/repo" } } })).code === "repository_not_allowed");
  check("unauthorized issue rejected", (await intakeGithubEvent({ ...base, deliveryId: "d-issue", payload: { ...payload(), issue: { number: 1 } } })).code === "issue_not_allowed");
  check("comment without the directive marker rejected", (await intakeGithubEvent({ ...base, deliveryId: "d-marker", payload: payload("just chatting") })).code === "directive_marker_missing");

  const created = await intakeGithubEvent({ ...base, deliveryId: "d-1" });
  const tasks = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  check("directive creates exactly one queued task", created.ok && created.state === "queued" && Number(tasks[0].n) === 1, created.taskId);

  const replay = await intakeGithubEvent({ ...base, deliveryId: "d-1" });
  const afterReplay = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
  check("replayed delivery is idempotent", replay.replay === true && replay.taskId === created.taskId && Number(afterReplay[0].n) === 1);

  const claimed = await claimTask({ fenceCheck: openTaskFence, query, taskId: created.taskId, owner: "worker.acceptance" });
  check("task is atomically claimed with a lease", claimed.ok && claimed.state === "running" && claimed.attempts === 1, claimed.leaseExpiresAt);
  check("a second worker cannot claim the live lease", (await claimTask({ fenceCheck: openTaskFence, query, taskId: created.taskId, owner: "worker.other" })).code === "task_not_claimable");

  const progress = await recordProgress({ query, taskId: created.taskId, owner: "worker.acceptance", note: "acceptance progress" });
  check("progress is recorded durably", progress.ok);
  check("a foreign worker cannot write progress", (await recordProgress({ query, taskId: created.taskId, owner: "worker.other", note: "x" })).ok === false);
  check("the lease can be renewed", (await renewLease({ query, taskId: created.taskId, owner: "worker.acceptance" })).ok);

  const done = await completeTask({
    query, taskId: created.taskId, owner: "worker.acceptance", state: "completed",
    evidence: "acceptance evidence: commit ba4eac10, tests green"
  });
  check("completion records terminal state with evidence", done.ok && done.state === "completed");
  const read = await readTask({ query, taskId: created.taskId });
  check("independent read-back shows the completed task", read.ok && read.task.state === "completed" && /ba4eac10/.test(read.task.last_error));
  check("terminal state cannot be rewritten", (await completeTask({ query, taskId: created.taskId, owner: "worker.acceptance", state: "failed" })).ok === false);

  // Failure path: an expired lease is recovered, then times out without ever reporting success.
  const failing = await intakeGithubEvent({ ...base, deliveryId: "d-2", payload: payload("/habitat-task acceptance failure path") });
  if (!failing.ok) throw new Error("failure-path intake refused: " + JSON.stringify(failing));
  let clock = Date.parse("2026-12-06T00:00:00Z");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await claimTask({ fenceCheck: openTaskFence, query, taskId: failing.taskId, owner: "worker." + attempt, leaseMs: 1000, now: () => clock });
    clock += 5000;
    await sweepExpiredLeases({ query, now: () => new Date(clock).toISOString() });
  }
  const expired = await readTask({ query, taskId: failing.taskId });
  check("expired leases are recovered to a terminal timeout", expired.task.state === "timed_out" && expired.task.attempts === 3, expired.task.state);
  check("a timed-out task cannot be completed successfully", (await completeTask({ query, taskId: failing.taskId, owner: "worker.2", state: "completed" })).ok === false);

  // Discovery path: workers claim without knowing ids.
  check("claim-next reports an empty queue safely", (await claimNextTask({ query, owner: "worker.next" })).code === "no_claimable_task");
  const taskA = await intakeGithubEvent({ ...base, deliveryId: "d-3", payload: payload("/habitat-task next a") });
  const taskB = await intakeGithubEvent({ ...base, deliveryId: "d-4", payload: payload("/habitat-task next b") });
  const firstNext = await claimNextTask({ query, owner: "worker.next" });
  check("claim-next claims the oldest queued task", firstNext.ok && firstNext.taskId === taskA.taskId, firstNext.taskId);
  const secondNext = await claimNextTask({ query, owner: "worker.rival" });
  check("a competing worker receives a different task", secondNext.ok && secondNext.taskId === taskB.taskId && secondNext.taskId !== firstNext.taskId);
  check("claim-next cannot double-claim a live task", (await claimNextTask({ query, owner: "worker.third" })).code === "no_claimable_task");
  const blockedWrite = await recordProgress({ query, taskId: firstNext.taskId, owner: "worker.next", state: "blocked", note: "owner approval required" });
  check("a blocked task is recorded durably", blockedWrite.ok && blockedWrite.state === "blocked");
  check("claim-next never returns a blocked task", (await claimNextTask({ query, owner: "worker.fourth" })).code === "no_claimable_task");
  check("a blocked task resumes only through an explicit claim", (await claimTask({ fenceCheck: openTaskFence, query, taskId: firstNext.taskId, owner: "worker.resume" })).ok);
  const resumed = await readTask({ query, taskId: firstNext.taskId });
  check("attempts stay consistent across reclaim", resumed.task.state === "running" && resumed.task.attempts === 2, "attempts=" + resumed.task.attempts);
  check("a stale owner cannot complete a reclaimed task", (await completeTask({ query, taskId: firstNext.taskId, owner: "worker.next", state: "completed" })).ok === false);
  check("the current owner can fail the task with evidence", (await completeTask({ query, taskId: firstNext.taskId, owner: "worker.resume", state: "failed", evidence: "acceptance failure evidence" })).ok);
  const failedRead = await readTask({ query, taskId: firstNext.taskId });
  check("a failed task never reports success", failedRead.task.state === "failed" && /acceptance failure evidence/.test(failedRead.task.last_error));

  database.close();
  const ok = checks.every((item) => item.ok);
  process.stdout.write(JSON.stringify({ ok, status: ok ? "pass" : "fail", checks }, null, 2) + "\n");
  process.exitCode = ok ? 0 : 1;
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, status: "error", error: String(error?.message || error), checks }, null, 2) + "\n");
  process.exitCode = 1;
});
