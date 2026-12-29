import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPTANCE_PATH,
  POLICY_PATH,
  SHARED_GROUP,
  loadPolicy,
  parseConcurrency,
  sha256Text,
  validateRepository,
  validateWorkflowCollection,
  verifyAcceptanceText,
  verifyOtherRefs,
} from "../scripts/staging-d1-workflow-policy.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const policy = loadPolicy(repoRoot);

function workflowText(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function syntheticPolicy(workflows) {
  return {
    sharedGroup: SHARED_GROUP,
    cancelInProgress: false,
    workflows,
  };
}

const SIGNAL_LINE = '          HABITAT_STAGING_D1_DATABASE_ID: ${{ vars.HABITAT_STAGING_D1_DATABASE_ID }}';
const SYNTHETIC_STAGING = [
  "name: Synthetic staging D1 workflow",
  "on:",
  "  workflow_dispatch:",
  "permissions:",
  "  contents: read",
  "concurrency:",
  "  group: habitat-staging-d1-operations",
  "  cancel-in-progress: false",
  "jobs:",
  "  run:",
  "    runs-on: ubuntu-latest",
  "    env:",
  SIGNAL_LINE,
  "    steps:",
  "      - run: echo guarded",
  "",
].join("\n");

test("policy uses the exact shared group and documents the non-FIFO limitation", () => {
  assert.equal(policy.sharedGroup, "habitat-staging-d1-operations");
  assert.equal(policy.cancelInProgress, false);
  assert.match(policy.concurrencyLimitation, /one running and one pending/i);
  assert.match(policy.concurrencyLimitation, /not a durable FIFO queue/i);
  assert.equal(policy.acceptanceWorkflow.path, ACCEPTANCE_PATH);
  assert.equal(policy.acceptanceWorkflow.requiredGroup, "habitat-staging-d1-operations");
  assert.equal(policy.acceptanceWorkflow.requiredCancelInProgress, false);
  assert.ok(Array.isArray(policy.branchProfiles) && policy.branchProfiles.length >= 2, "branch profiles must distinguish main, staging and PR357 copies");
  assert.ok(policy.workflows.some((entry) => entry.profileOverrides), "branch-dependent workflows must declare profile overrides");
});

test("all actual workflows are registered and staging D1 workflows use the shared gate", () => {
  const result = validateRepository(repoRoot);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  assert.ok(["main", "staging", "pr357"].includes(result.profile), `unexpected branch profile ${result.profile}`);
  assert.ok(result.discoveredPaths.length > 0, "at least one staging D1 workflow must be discovered");
  for (const item of result.inspected) {
    assert.ok(item.entry, `${item.path}: missing policy registration`);
    if (item.entry.classification === "staging-d1") {
      assert.ok(item.signals.length > 0, `${item.path}: discovered staging D1 signals required`);
      assert.equal(item.concurrency.topLevel.length, 1, `${item.path}: one workflow-level concurrency block required`);
      assert.equal(item.concurrency.jobLevel.length, 0, `${item.path}: no job-level concurrency allowed`);
      assert.equal(item.concurrency.topLevel[0].group, SHARED_GROUP, `${item.path}: wrong group`);
      assert.equal(item.concurrency.topLevel[0].cancelInProgress, "false", `${item.path}: cancel-in-progress must be false`);
    } else {
      assert.equal(item.concurrency.allGroups.includes(SHARED_GROUP), false, `${item.path}: non-staging workflow in shared group`);
      assert.equal(item.concurrency.allGroups.some((group) => /staging[-_ ]*d1|d1[-_ ]*staging/i.test(group)), false, `${item.path}: competing staging D1 group`);
    }
  }
  const discovered = result.discoveredPaths;
  assert.deepEqual(discovered, [...new Set(discovered)].sort());
  assert.ok(discovered.includes(ACCEPTANCE_PATH), "acceptance workflow must be discovered");
  console.log(`[MISSION-035] profile=${result.profile}; discovered ${discovered.length} staging D1 workflows:\n${discovered.join("\n")}`);
});

test("branch-dependent content workflows use shared concurrency only on staging copies", () => {
  const result = validateRepository(repoRoot);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  for (const suffix of ["artifact_001.yml", "artifact_002.yml", "artifact_003.yml"]) {
    const item = result.inspected.find((candidate) => candidate.path.endsWith(`/${suffix}`));
    if (!item) continue;
    const text = workflowText(item.path);
    if (text.includes("HABITAT_CONTENT_BASE_URL")) {
      assert.equal(item.entry.classification, "staging-d1", `${item.path}: staging content API copy must be staging-d1`);
      assert.equal(item.concurrency.topLevel[0]?.group, SHARED_GROUP, `${item.path}: staging content API copy must share group`);
    } else {
      assert.equal(item.entry.classification, "non-staging", `${item.path}: main production content copy must stay non-staging`);
      assert.equal(item.concurrency.allGroups.includes(SHARED_GROUP), false, `${item.path}: main production copy must not use shared group`);
    }
  }
});

test("production and disposable workflows are not pulled into staging concurrency", () => {
  const result = validateRepository(repoRoot);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  const protectedWorkflows = result.inspected.filter((item) => ["production", "production-d1", "disposable-d1"].includes(item.entry.scope));
  assert.ok(protectedWorkflows.length > 0, "production/disposable scope classification must exist");
  for (const item of protectedWorkflows) {
    assert.equal(item.entry.classification, "non-staging", `${item.path}: must not be classified staging-d1`);
    assert.equal(item.concurrency.allGroups.includes(SHARED_GROUP), false, `${item.path}: must not use ${SHARED_GROUP}`);
  }
  const nexusFree = result.inspected.find((item) => item.path.endsWith("/nexus-free-d1-scheduler.yml"));
  if (nexusFree) {
    assert.equal(nexusFree.entry.classification, "staging-d1");
    assert.equal(nexusFree.concurrency.topLevel[0]?.group, SHARED_GROUP);
    assert.equal(nexusFree.concurrency.topLevel[0]?.cancelInProgress, "false");
  }
});

test("acceptance workflow matches the canonical policy hash and safety-critical settings", () => {
  const text = workflowText(ACCEPTANCE_PATH);
  const errors = verifyAcceptanceText(text, policy);
  assert.deepEqual(errors, [], errors.join("\n"));
  assert.equal(sha256Text(text), policy.acceptanceWorkflow.sha256);
  const concurrency = parseConcurrency(text);
  assert.equal(concurrency.topLevel.length, 1);
  assert.equal(concurrency.jobLevel.length, 0);
  assert.equal(concurrency.topLevel[0].group, SHARED_GROUP);
  assert.equal(concurrency.topLevel[0].cancelInProgress, "false");
});

test("main and PR #357 acceptance copies are in parity with the canonical policy", (t) => {
  const refs = ["origin/main", "origin/mission-031/autonomy-proof"];
  const available = refs.filter((ref) => {
    try {
      execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  const localErrors = verifyAcceptanceText(workflowText(ACCEPTANCE_PATH), policy);
  assert.deepEqual(localErrors, [], localErrors.join("\n"));
  if (available.length === 0) {
    t.diagnostic("remote git refs unavailable; local canonical parity assertion only");
    return;
  }
  const otherRefs = available.filter((ref) => {
    try {
      const remote = execFileSync("git", ["-C", repoRoot, "show", `${ref}:${ACCEPTANCE_PATH}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return sha256Text(remote) !== undefined;
    } catch {
      return false;
    }
  });
  assert.ok(otherRefs.length > 0, "at least one remote acceptance copy must be readable");
  const errors = verifyOtherRefs(repoRoot, otherRefs, policy);
  assert.deepEqual(errors, [], errors.join("\n"));
});

test("reusable workflows cannot bypass the shared gate", () => {
  const result = validateRepository(repoRoot);
  assert.deepEqual(result.errors, [], result.errors.join("\n"));
  for (const call of result.localReusableCalls) {
    assert.ok(result.paths.includes(call.reference), `${call.caller}: missing reusable workflow ${call.reference}`);
    const caller = result.inspected.find((item) => item.path === call.caller);
    const target = result.inspected.find((item) => item.path === call.reference);
    if (target.entry.classification === "staging-d1") {
      assert.equal(caller.entry.classification, "staging-d1", `${call.caller}: non-staging caller bypasses ${call.reference}`);
      assert.equal(caller.concurrency.topLevel[0]?.group, SHARED_GROUP, `${call.caller}: caller must share group`);
    }
  }
  for (const call of result.externalReusableCalls) {
    assert.equal(call.repository, "kushxwookiex420/Habitat", `${call.caller}: external reusable workflow must be classified`);
    const caller = result.inspected.find((item) => item.path === call.caller);
    const target = result.inspected.find((item) => item.path === call.path);
    assert.ok(target, `${call.caller}: missing self-repo reusable workflow ${call.path}`);
    if (target.entry.classification === "staging-d1") {
      assert.equal(caller.entry.classification, "staging-d1", `${call.caller}: non-staging caller bypasses ${call.path}`);
      assert.equal(caller.concurrency.topLevel[0]?.group, SHARED_GROUP, `${call.caller}: caller must share group`);
    }
  }
  for (const item of result.inspected.filter((candidate) => candidate.workflowCall)) {
    if (item.entry.classification === "staging-d1") {
      assert.equal(item.concurrency.topLevel[0]?.group, SHARED_GROUP, `${item.path}: reusable staging D1 workflow must use shared group`);
      assert.equal(item.concurrency.topLevel[0]?.cancelInProgress, "false", `${item.path}: reusable staging D1 workflow must not cancel in progress`);
    }
  }
  const syntheticCollector = validateWorkflowCollection([
    { path: ".github/workflows/caller.yml", text: "name: Caller\non: workflow_dispatch\njobs:\n  call:\n    uses: ./.github/workflows/callee.yml\n" },
    { path: ".github/workflows/callee.yml", text: SYNTHETIC_STAGING.replace("on:\n  workflow_dispatch:", "on:\n  workflow_call:") },
  ], syntheticPolicy([
    { path: ".github/workflows/caller.yml", classification: "non-staging" },
    { path: ".github/workflows/callee.yml", classification: "staging-d1" },
  ]));
  assert.ok(syntheticCollector.errors.some((error) => /non-staging caller invokes staging D1 reusable workflow/.test(error)), "synthetic reusable bypass must fail");
  const syntheticExternal = validateWorkflowCollection([
    { path: ".github/workflows/caller.yml", text: "name: Caller\non: workflow_dispatch\njobs:\n  call:\n    uses: kushxwookiex420/Habitat/.github/workflows/callee.yml@main\n" },
    { path: ".github/workflows/callee.yml", text: SYNTHETIC_STAGING.replace("on:\n  workflow_dispatch:", "on:\n  workflow_call:") },
  ], syntheticPolicy([
    { path: ".github/workflows/caller.yml", classification: "non-staging" },
    { path: ".github/workflows/callee.yml", classification: "staging-d1" },
  ]));
  assert.ok(syntheticExternal.errors.some((error) => /non-staging caller invokes staging D1 reusable workflow/.test(error)), "synthetic self-repo reusable bypass must fail");
});

test("missing, competing, wrong-group, cancel-true and unregistered configurations fail validation", () => {
  const entry = { path: ".github/workflows/synthetic-staging-d1.yml", classification: "staging-d1" };
  const missing = SYNTHETIC_STAGING.replace(/concurrency:\n  group: habitat-staging-d1-operations\n  cancel-in-progress: false\n/, "");
  assert.ok(validateWorkflowCollection([{ path: entry.path, text: missing }], syntheticPolicy([entry])).errors.some((error) => /missing workflow-level concurrency/.test(error)));
  const wrongGroup = SYNTHETIC_STAGING.replace("habitat-staging-d1-operations", "synthetic-isolated-group");
  assert.ok(validateWorkflowCollection([{ path: entry.path, text: wrongGroup }], syntheticPolicy([entry])).errors.some((error) => /group must be exactly/.test(error)));
  const cancelTrue = SYNTHETIC_STAGING.replace("cancel-in-progress: false", "cancel-in-progress: true");
  assert.ok(validateWorkflowCollection([{ path: entry.path, text: cancelTrue }], syntheticPolicy([entry])).errors.some((error) => /cancel-in-progress must be exactly false/.test(error)));
  const jobLevel = SYNTHETIC_STAGING.replace("  run:\n    runs-on: ubuntu-latest", "  run:\n    runs-on: ubuntu-latest\n    concurrency:\n      group: synthetic-job-group\n      cancel-in-progress: false");
  assert.ok(validateWorkflowCollection([{ path: entry.path, text: jobLevel }], syntheticPolicy([entry])).errors.some((error) => /job-level concurrency/.test(error)));
  const unregistered = validateWorkflowCollection([{ path: entry.path, text: SYNTHETIC_STAGING }], syntheticPolicy([]));
  assert.ok(unregistered.errors.some((error) => /unregistered workflow/.test(error)));
  const nonStagingShared = validateWorkflowCollection([
    { path: ".github/workflows/prod.yml", text: SYNTHETIC_STAGING },
  ], syntheticPolicy([{ path: ".github/workflows/prod.yml", classification: "non-staging", scope: "production" }]));
  assert.ok(nonStagingShared.errors.some((error) => /discovered staging D1 signals/.test(error)));
  const competing = validateWorkflowCollection([
    { path: ".github/workflows/prod.yml", text: "name: Prod\non: workflow_dispatch\nconcurrency:\n  group: staging-d1-isolated\n  cancel-in-progress: false\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo prod\n" },
  ], syntheticPolicy([{ path: ".github/workflows/prod.yml", classification: "non-staging", scope: "production" }]));
  assert.ok(competing.errors.some((error) => /competing staging D1 group/.test(error)));
  const productionShared = validateWorkflowCollection([
    { path: ".github/workflows/prod.yml", text: "name: Prod\non: workflow_dispatch\nconcurrency:\n  group: habitat-staging-d1-operations\n  cancel-in-progress: false\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo prod\n" },
  ], syntheticPolicy([{ path: ".github/workflows/prod.yml", classification: "non-staging", scope: "production" }]));
  assert.ok(productionShared.errors.some((error) => /must not use shared staging D1 group/.test(error)));
});

test("CI parity workflow enforces cross-branch acceptance parity", () => {
  const text = workflowText(".github/workflows/staging-d1-workflow-parity.yml");
  assert.match(text, /check-staging-d1-workflow-parity\.mjs/);
  assert.match(text, /--other-ref/);
  assert.match(text, /refs\/heads\/mission-031\/autonomy-proof/);
  assert.match(text, /refs\/heads\/main/);
  assert.match(text, /staging_ref=origin\/staging\/integration/);
  assert.match(text, /if git fetch --no-tags origin[\s\S]*mission-031\/autonomy-proof[\s\S]*staging_ref=origin\/mission-031\/autonomy-proof/);
  assert.match(text, /if \[ "\$EVENT_NAME" = "pull_request" \]; then[\s\S]*refs\+=\("\$staging_ref"\)/);
});

test("policy file is compact valid JSON with classification for every workflow", () => {
  const parsed = JSON.parse(readFileSync(path.join(repoRoot, POLICY_PATH), "utf8"));
  assert.equal(parsed.schemaVersion, 1);
  const paths = new Set(parsed.workflows.map((entry) => entry.path));
  assert.equal(paths.size, parsed.workflows.length);
  assert.ok(parsed.workflows.length <= 100, "policy registry must stay compact");
  for (const entry of parsed.workflows) {
    assert.ok(entry.path.startsWith(".github/workflows/"));
    assert.ok(["staging-d1", "non-staging"].includes(entry.classification));
    assert.ok(typeof entry.scope === "string" && entry.scope.length > 0);
    for (const override of Object.values(entry.profileOverrides ?? {})) {
      assert.ok(["staging-d1", "non-staging"].includes(override.classification));
      assert.ok(typeof override.scope === "string" && override.scope.length > 0);
    }
  }
});
