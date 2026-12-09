import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const workflow = await readFile(new URL("../.github/workflows/staging-health-watch.yml", import.meta.url), "utf8");

test("staging health watch remains manual-only and read-only", () => {
  const triggers = workflow.split(/^on:\s*$/m)[1]?.split(/^permissions:/m)[0] ?? "";
  assert.match(triggers, /^  workflow_dispatch:/m);
  assert.doesNotMatch(triggers, /^  (push|schedule|workflow_run|repository_dispatch):/m);
  assert.match(workflow, /default: true/);
  assert.match(workflow, /curl .*\/health/);
  assert.match(workflow, /curl .*\/system\/status/);
  assert.doesNotMatch(workflow, /curl[^\n]*-X POST|curl[^\n]*--request POST/);
});

test("curl transport failures produce a valid numeric jq status", () => {
  assert.match(workflow, /\|\| true\)/);
  assert.match(workflow, /\[\[ "\$health_code" =~ \^\[0-9\]\{3\}\$ \]\] \|\| health_code=000/);
  assert.match(workflow, /\[\[ "\$status_code" =~ \^\[0-9\]\{3\}\$ \]\] \|\| status_code=000/);
  assert.match(workflow, /health_num=\$\(\(10#\$health_code\)\)/);
  assert.match(workflow, /status_num=\$\(\(10#\$status_code\)\)/);
  assert.doesNotMatch(workflow, /\|\| echo "000"/);
});

test("unavailable and malformed status responses are explicitly classified", () => {
  assert.match(workflow, /statusUnavailable: \(\$statusHttp != 200 or \(\$statusHttp == 200 and \(\$statusJson\|not\)\)\)/);
  assert.match(workflow, /printf '\{\}' > \/tmp\/status\.safe\.json/);
  assert.match(workflow, /status_unavailable: \(\.statusUnavailable == true\)/);
});
