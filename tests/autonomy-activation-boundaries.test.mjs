import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const DIR = path.join(process.cwd(), ".github", "workflows");

/** Everything between `on:` and the next top-level key. */
function triggerBlock(name) {
  const source = readFileSync(path.join(DIR, name), "utf8");
  const start = source.search(/^on:/m);
  assert.notEqual(start, -1, name + " has no on: block");
  const rest = source.slice(start + 3);
  const end = rest.search(/^(permissions|concurrency|jobs|env|defaults):/m);
  return end === -1 ? rest : rest.slice(0, end);
}

function triggers(name) {
  const block = triggerBlock(name);
  const found = [];
  for (const key of ["push", "schedule", "pull_request", "workflow_dispatch", "workflow_run", "repository_dispatch"]) {
    if (new RegExp("^\\s{2}" + key + ":", "m").test(block)) found.push(key);
  }
  return found;
}

// Execution paths. A tick claims queued work, an Ax run executes an objective, and a migration
// writes schema. None of them may be reachable from a commit, a schedule or a PR.
const EXECUTION_WORKFLOWS = [
  "staging-scheduler-tick.yml",
  "staging-ax-execution.yml",
  "staging-migrate.yml",
  "staging-d1-0032-artifacts.yml"
];

test("execution workflows are owner-dispatched only", () => {
  for (const name of EXECUTION_WORKFLOWS) {
    const found = triggers(name);
    assert.ok(found.includes("workflow_dispatch"), name + " must be dispatchable by the owner");
    assert.deepEqual(found.filter((trigger) => trigger !== "workflow_dispatch"), [], name + " has an automatic trigger: " + found.join(","));
    const source = readFileSync(path.join(DIR, name), "utf8");
    const ownerGate =
      /github\.actor == github\.repository_owner/.test(source) ||
      (/ACTOR:\s*\$\{\{\s*github\.actor\s*\}\}/.test(source) && /OWNER:\s*\$\{\{\s*github\.repository_owner\s*\}\}/.test(source));
    assert.ok(ownerGate, name + " has no owner actor gate");
  }
});

test("the manual tick takes its mode from the dispatch input only", () => {
  // Regression: a second gate step read .github/staging-tick.request and let the committed file
  // override the owner's confirm=tick, so the tick silently ran as a read-only status.
  const source = readFileSync(path.join(DIR, "staging-scheduler-tick.yml"), "utf8");
  assert.equal(/REQUEST_FILE/.test(source), false, "the tick must not read a committed request file");
});

test("recurring staging execution stays behind a repository variable the owner controls", () => {
  const source = readFileSync(path.join(DIR, "staging-scheduler-recurring.yml"), "utf8");
  assert.deepEqual(triggers("staging-scheduler-recurring.yml").sort(), ["schedule", "workflow_dispatch"]);
  assert.match(source, /HABITAT_STAGING_SCHEDULER_ENABLED/);
  assert.match(source, /EVENT_NAME.*==.*schedule/);
  assert.match(source, /execute=false/);
  // Default must stay off: the gate compares against the literal true, never a truthy default.
  assert.match(source, /SCHEDULER_ENABLED.*!=.*"true"/);
});

/**
 * Older request-file push workflows are the owner's existing decision and stay untouched. Recording
 * them here is the point: a new automatic execution path cannot be added without failing this test.
 */
const KNOWN_PUSH_REQUEST_WORKFLOWS = new Set([
  "land-free-policy.yml",
  "staging-ax-command-roundtrip.yml",
  "staging-content-auth-acceptance.yml",
  "staging-d1-0020-0021.yml",
  "staging-d1-0029-supervisor.yml",
  "staging-d1-0031-provider-executions.yml",
  "staging-d1-migrate-0023-0027.yml",
  "staging-d1-migrate-0030.yml",
  "staging-gateway-read-verify.yml",
  "staging-ingest-opportunities.yml",
  "staging-post-deploy-verify.yml",
  "staging-provider-acceptance.yml",
  "staging-supervisor-observe.yml"
]);

test("no new push-triggered request-file workflow appears silently", () => {
  const found = new Set();
  for (const name of readdirSync(DIR).filter((file) => file.endsWith(".yml"))) {
    const block = triggerBlock(name);
    if (!/^\s{2}push:/m.test(block)) continue;
    // A committed request file, not pull_request. Quotes are stripped first because the
    // legacy files do not all quote their path the same way.
    if (/-\s*\.github\/[^\s]*request/i.test(block.replace(/["']/g, ""))) found.add(name);
  }
  assert.deepEqual([...found].sort(), [...KNOWN_PUSH_REQUEST_WORKFLOWS].sort());
  for (const name of EXECUTION_WORKFLOWS) assert.equal(found.has(name), false, name + " is an execution path and must not push-trigger");
});
