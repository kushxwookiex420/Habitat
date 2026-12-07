import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const workflow = await readFile(new URL("../.github/workflows/staging-health-watch.yml", import.meta.url), "utf8");
const documentation = await readFile(new URL("../docs/STAGING_HEALTH_WATCH.md", import.meta.url), "utf8");

test("the watcher is manual-only and restricted to the staging branch", () => {
  const triggers = workflow.split(/^on:\s*$/m)[1]?.split(/^permissions:/m)[0] ?? "";
  assert.match(triggers, /^  workflow_dispatch:/m);
  assert.doesNotMatch(triggers, /^  (push|schedule|workflow_run|repository_dispatch):/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/staging\/integration'/);
  assert.match(workflow, /github\\.actor == github\\.repository_owner/);\n  assert.doesNotMatch(triggers, /base_url:/);
});

test("the only target is the known staging origin, never a caller-supplied URL", () => {
  assert.match(workflow, /BASE_URL: https:\/\/habitat-staging-e3ie\.onrender\.com/);
  assert.match(workflow, /\[\[ "\$base" == "https:\/\/habitat-staging-e3ie\.onrender\.com" \]\]/);
  assert.doesNotMatch(workflow, /inputs\.base_url/);
  assert.match(documentation, /there is no URL input/);
});

test("the watcher performs only bounded GET requests and never sends credentials", () => {
  assert.match(workflow, /curl -sS .*\/health/);
  assert.match(workflow, /curl -sS .*\/system\/status/);
  assert.match(workflow, /--connect-timeout 10 --max-time 25 --max-filesize 1048576/);
  assert.doesNotMatch(workflow, /curl[^\n]*(?:-X\s*POST|--request\s+POST|Authorization:|Bearer )/i);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /issues: write/);
});

test("degraded scheduler and recovery states are included in the alert model", () => {
  assert.match(workflow, /scheduler_failing: \(\.schedulerState as \$s \| \(\["failing", "failed", "degraded", "stale", "unavailable"\] \| index\(\$s\) != null\)\)/);
  assert.match(workflow, /recovery_degraded: \(\.recoveryState as \$s \| \(\["degraded", "failed", "stale", "unavailable"\] \| index\(\$s\) != null\)\)/);
});

test("dry-run is the default and issue creation requires an explicit opt-in", () => {
  assert.match(workflow, /default: true/);
  assert.match(workflow, /steps\.decide\.outputs\.transition == 'true' && inputs\.dry_run == false/);
  assert.match(workflow, /gh issue list/);
  assert.match(workflow, /gh issue create/);
  assert.match(documentation, /Dry-run is the default/);
});

test("no automatic activation, deployment, migration or provider execution is present", () => {
  assert.doesNotMatch(workflow, /^\s{2}(push|schedule):/m);
  assert.doesNotMatch(workflow, /render\.com\/deploy|staging-migrate|HABITAT_PROVIDER_EXECUTION_ENABLED|NEXUS_RUNTIME_ENABLED/);
  assert.match(documentation, /It does not change Habitat state/);
});
