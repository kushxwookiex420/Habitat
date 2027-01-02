import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

/*
 * Scheduler -> graph -> command engine is an acceptance script, not a unit test: ticks that advance
 * progress run in child processes, so passing means a fresh process made progress from durable state.
 */
test("the bounded scheduler drives mission graphs through the command engine across processes", () => {
  const root = path.resolve(new URL("..", import.meta.url).pathname);
  const output = execFileSync(process.execPath, [path.join(root, "scripts", "scheduler-mission-acceptance.mjs")], {
    cwd: root,
    encoding: "utf8"
  });
  assert.match(output, /12\/12 checks passed/);
  assert.doesNotMatch(output, /^FAIL /m);
});
