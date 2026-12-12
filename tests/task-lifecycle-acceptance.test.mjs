import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * The complete lifecycle is an acceptance script rather than a unit test because it must cross a
 * process boundary: the worker that executes and the process that reads the durable record are not
 * the same process. This wrapper keeps it in the normal test run without collapsing that boundary.
 */
test("a task travels admission -> execution -> independent verification -> completion across processes", () => {
  const root = path.resolve(new URL("..", import.meta.url).pathname);
  const output = execFileSync(process.execPath, [path.join(root, "scripts", "task-lifecycle-acceptance.mjs")], {
    cwd: root,
    encoding: "utf8"
  });
  assert.match(output, /15\/15 checks passed/);
  assert.doesNotMatch(output, /^FAIL /m);

  const evidence = JSON.parse(readFileSync(path.join(root, ".scratch", "mission-043", "lifecycle.json"), "utf8"));
  assert.equal(evidence.failed, 0);
  assert.equal(evidence.verifierId, "verifier:independent");
  assert.match(evidence.taskId, /^cmd_/);
  assert.match(evidence.digest, /^[a-f0-9]{64}$/);
  assert.equal(evidence.worker.completed, 1);
});
