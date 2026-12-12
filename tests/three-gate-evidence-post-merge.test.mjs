import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * Consistency checks between the reconciled evidence document and the merged tree.
 *
 * The document has five evidence layers and must not drift from the source: the SHAs, the preserved
 * credential counts, the preserved branch test totals, and the fact that neither a deploy nor the
 * 0033 migration is claimed. The workflow is checked to stay owner-dispatch only and scoped to one
 * file.
 */

const DOC = readFileSync(new URL("../docs/THREE-GATE-CLOSURE-EVIDENCE.md", import.meta.url), "utf8");
const WORKFLOW = readFileSync(new URL("../.github/workflows/staging-d1-0033-scheduler-fencing.yml", import.meta.url), "utf8");
const GATE = readFileSync(new URL("../scripts/staging-d1-0033-gate.mjs", import.meta.url), "utf8");

test("the document names the branch head, the merge commit and the deployed commit separately", () => {
  assert.match(DOC, /5ff318f9738f63e7642dfc6620fb7e4b0ce779a3/);
  assert.match(DOC, /c9c786ece8a4545645442dffe6a9912507d225ba/);
  assert.match(DOC, /3b6ef4015b9e160315fa692ea0aae04a2ded4659/);
  assert.match(DOC, /The merged commit is not deployed/i);
});

test("the credential inventory keeps the exact measured counts and exit code", () => {
  assert.match(DOC, /13 PASS, 5 FAIL \(all missing credentials\), 2 SKIP/);
  assert.match(DOC, /script exit code \| 1/);
  assert.match(DOC, /a missing credential is a failure, not a pass/);
});

test("the branch test totals stay labelled as branch evidence", () => {
  assert.match(DOC, /pre-merge branch evidence/);
  assert.match(DOC, /2816 tests, 2816 pass, 0 fail/);
  assert.match(DOC, /98 checks, 98 pass/);
});

test("the document does not claim a deploy, a migration run or a live tick", () => {
  assert.doesNotMatch(DOC, /No merge, deployment/i);
  assert.match(DOC, /never been dispatched/);
  assert.match(DOC, /0 rows/);
  assert.match(DOC, /none\. No tick has run/i);
});

test("the 0033 workflow is owner-dispatch only and scoped to one file", () => {
  const triggers = WORKFLOW.slice(WORKFLOW.indexOf("on:"), WORKFLOW.indexOf("permissions:"));
  assert.match(triggers, /workflow_dispatch:/);
  assert.doesNotMatch(triggers, /^\s*(push|pull_request|schedule):/m);
  assert.match(WORKFLOW, /permissions:\s*\n\s*contents: read/);
  assert.match(WORKFLOW, /STAGING_MIGRATE_FROM: "0033"/);
  assert.match(WORKFLOW, /STAGING_MIGRATE_EXPECT: "0033_ax_scheduler_fencing\.sql"/);
  assert.match(WORKFLOW, /applied == \["0033_ax_scheduler_fencing\.sql"\]/);
  assert.match(WORKFLOW, /scripts\/staging-d1-0033-gate\.mjs/);
});

test("the gate compares the exact phrase and refuses a production target", () => {
  assert.match(GATE, /CONFIRMATION = "apply-0033-staging"/);
  assert.match(GATE, /String\(env\.CONFIRM \?\? ""\) !== CONFIRMATION/);
  assert.match(GATE, /staging_target_equals_production/);
  assert.match(GATE, /owner_dispatch_required/);
});
