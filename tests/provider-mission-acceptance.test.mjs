import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

/*
 * A provider execution becoming a verified graph task is an acceptance script, not a unit test:
 * claim, execution, independent verification and graph progression happen in separate child
 * processes, so passing means durable state carried the result across a restart.
 */
test("an approved provider drives graph tasks to independent verification across processes", () => {
  const root = path.resolve(new URL("..", import.meta.url).pathname);
  const run = spawnSync(process.execPath, [path.join(root, "scripts", "provider-mission-acceptance.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000
  });
  const output = String(run.stdout || "") + String(run.stderr || "");
  assert.equal(run.status, 0, output || run.error?.message || "provider mission acceptance exited without output");
  assert.match(output, /7\/7 checks passed/);
  assert.doesNotMatch(output, /^FAIL /m);
});
