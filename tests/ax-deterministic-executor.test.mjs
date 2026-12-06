import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDeterministic, runDeterministicTask, ExecutorRejected, MAX_READ_BYTES } from "../ax-deterministic-executor.mjs";
import { claimTask, sweepExpiredLeases, readTask } from "../ax-task-deliveries.mjs";
import { intakeGithubEvent } from "../ax-task-deliveries.mjs";
import { admitOnce, admissionKeyFor } from "../ax-admission.mjs";

const BODY = "durable evidence\n";
function workspace() {
  const parent = mkdtempSync(join(tmpdir(), "ax-exec-"));
  const root = join(parent, "repo");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "notes.md"), BODY);
  writeFileSync(join(root, "secret.env"), "TOKEN=leak-me\n");
  writeFileSync(join(parent, "outside.md"), "outside\n");
  symlinkSync(join(parent, "outside.md"), join(root, "docs", "link.md"));
  return { root, parent };
}

function ledger() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0025_ax_task_deliveries.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../docs/proposals/0027_ax_wake_admissions.sql", import.meta.url), "utf8"));
  const query = async (sql, params = []) => {
    const statement = db.prepare(sql);
    if (/^\s*select/i.test(sql) || /\breturning\b/i.test(sql)) return statement.all(...params);
    return [{ changes: Number(statement.run(...params).changes || 0) }];
  };
  return { db, query };
}

const payload = () => ({
  action: "created", repository: { full_name: "kushxwookiex420/Habitat" },
  sender: { id: 332042516, login: "owner" }, issue: { number: 149 },
  comment: { body: "/habitat-task repo.read docs/notes.md" }
});

async function submit(query, deliveryId = "exec-1") {
  return intakeGithubEvent({
    query, event: "issue_comment", payload: payload(), deliveryId,
    allowActorIds: [332042516], allowRepo: "kushxwookiex420/Habitat", allowIssues: [149],
    admit: (args) => admitOnce({ query, ...args, agentId: "habitat-worker", admissionKey: admissionKeyFor({ source: "github", issue: 149, directive: "repo.read docs/notes.md" }) })
  });
}

test("rejects absolute paths, traversal, symlink escape and unsupported operations", () => {
  const { root, parent } = workspace();
  try {
    assert.throws(() => executeDeterministic({ taskId: "t", operation: "repo.read", requestedPath: "/etc/hostname", root }), /absolute_path_rejected/);
    assert.throws(() => executeDeterministic({ taskId: "t", operation: "repo.read", requestedPath: "../outside.md", root }), /path_escapes_repository/);
    assert.throws(() => executeDeterministic({ taskId: "t", operation: "repo.read", requestedPath: "docs/link.md", root }), /path_escapes_repository/);
    assert.throws(() => executeDeterministic({ taskId: "t", operation: "shell", requestedPath: "docs/notes.md", root }), /operation_not_allowlisted/);
    assert.throws(() => executeDeterministic({ taskId: "t", operation: "repo.read", requestedPath: "docs", root }), /not_a_regular_file/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("returns a bounded digest as evidence, never the file body", () => {
  const { root, parent } = workspace();
  try {
    const result = executeDeterministic({ taskId: "tsk_1", operation: "repo.read", requestedPath: "docs/notes.md", root });
    assert.equal(result.ok, true);
    assert.equal(result.path, "docs/notes.md");
    assert.match(result.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(result.bytes, Buffer.byteLength(BODY));
    assert.match(result.evidence, /repo\.read docs\/notes\.md sha256:/);
    assert.equal(JSON.stringify(result).includes(BODY.trim()), false, "the body is never returned");
    assert.ok(MAX_READ_BYTES >= result.bytes);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a submitted task is claimed, executed, completed, and cannot be completed twice", async () => {
  const { query } = ledger();
  const { root, parent } = workspace();
  try {
    const accepted = await submit(query);
    assert.equal(accepted.ok, true);
    const first = await runDeterministicTask({ query, owner: "worker-1", taskId: accepted.taskId, operation: "repo.read", requestedPath: "docs/notes.md", root });
    assert.equal(first.ok, true);
    assert.equal(first.state, "completed");
    const stored = await readTask({ query, taskId: accepted.taskId });
    assert.equal(stored.task.state, "completed");
    const again = await runDeterministicTask({ query, owner: "worker-2", taskId: accepted.taskId, operation: "repo.read", requestedPath: "docs/notes.md", root });
    assert.equal(again.ok, false);
    assert.equal(again.code, "task_not_claimable");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("an interrupted worker loses no task: the lease expires and a reclaim completes it once", async () => {
  const { query } = ledger();
  const { root, parent } = workspace();
  try {
    const accepted = await submit(query, "exec-2");
    const base = Date.parse("2026-12-06T00:00:00.000Z");
    const claimed = await claimTask({ query, taskId: accepted.taskId, owner: "worker-doomed", leaseMs: 1000, now: () => base });
    assert.equal(claimed.ok, true);
    // The worker dies here: nothing completes. Recovery is lease expiry, not a second insert.
    const swept = await sweepExpiredLeases({ query, now: () => new Date(base + 5000).toISOString() });
    assert.equal(swept.ok, true);
    assert.deepEqual(swept.requeued, [accepted.taskId]);
    const recovered = await runDeterministicTask({
      query, owner: "worker-recovery", taskId: accepted.taskId, operation: "repo.read", requestedPath: "docs/notes.md", root,
      now: () => base + 6000
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.state, "completed");
    const rows = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries WHERE delivery_id = ?", [accepted.taskId]);
    assert.equal(Number(rows[0].n), 1, "recovery never duplicates the task");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a rejected path fails the task and releases the lease", async () => {
  const { query } = ledger();
  const { root, parent } = workspace();
  try {
    const accepted = await submit(query, "exec-3");
    const result = await runDeterministicTask({ query, owner: "worker-1", taskId: accepted.taskId, operation: "repo.read", requestedPath: "/etc/passwd", root });
    assert.equal(result.ok, false);
    assert.equal(result.code, "absolute_path_rejected");
    const stored = await readTask({ query, taskId: accepted.taskId });
    assert.equal(stored.task.state, "failed");
    assert.equal(stored.task.lease_expires_at, null, "a failed execution holds no lease");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a duplicate delivery never produces a second task or admission", async () => {
  const { query } = ledger();
  const { root, parent } = workspace();
  try {
    const first = await submit(query, "exec-dup");
    const replay = await submit(query, "exec-dup");
    assert.equal(replay.replay, true);
    assert.equal(replay.taskId, first.taskId);
    const tasks = await query("SELECT COUNT(*) AS n FROM habitat_ax_task_deliveries");
    const admissions = await query("SELECT COUNT(*) AS n FROM habitat_ax_wake_admissions");
    assert.equal(Number(tasks[0].n), 1);
    assert.equal(Number(admissions[0].n), 1);
    const result = await runDeterministicTask({ query, owner: "worker-1", taskId: replay.taskId, operation: "repo.read", requestedPath: "docs/notes.md", root });
    assert.equal(result.ok, true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
