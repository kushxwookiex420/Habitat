import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

/*
 * Both graph harnesses are acceptance scripts rather than unit tests. The phase 4 one must cross a
 * process boundary: progression, the worker and the resume pass each run in a separate process, so a
 * passing run proves durable adoption of an existing command task instead of in-memory state.
 */
const root = path.resolve(new URL("..", import.meta.url).pathname);

function run(script, expected) {
  const output = execFileSync(process.execPath, [path.join(root, "scripts", script)], {
    cwd: root,
    encoding: "utf8"
  });
  assert.match(output, new RegExp(expected.replace("/", "\\/")));
  assert.doesNotMatch(output, /^FAIL /m);
  return output;
}

test("graph admission, replay, conflict and deterministic rejection hold on real SQLite", () => {
  run("mission-graph-acceptance.mjs", "5/5 checks passed");
});

test("graph tasks progress through the command engine and mission lifecycle across processes", () => {
  run("mission-graph-lifecycle-acceptance.mjs", "14/14 checks passed");
});
