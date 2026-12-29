#!/usr/bin/env node
import path from "node:path";
import { ACCEPTANCE_PATH, POLICY_PATH, SHARED_GROUP, validateRepository } from "./staging-d1-workflow-policy.mjs";

const repoRoot = process.cwd();
const otherRefs = [];
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === "--other-ref") {
    const value = process.argv[i + 1];
    if (!value || value.startsWith("--")) {
      console.error("usage: node scripts/check-staging-d1-workflow-parity.mjs [--other-ref <git-ref>]...");
      process.exit(2);
    }
    otherRefs.push(value);
    i += 1;
  } else {
    console.error(`unknown argument: ${process.argv[i]}`);
    console.error("usage: node scripts/check-staging-d1-workflow-parity.mjs [--other-ref <git-ref>]...");
    process.exit(2);
  }
}

const result = validateRepository(repoRoot, { otherRefs });
console.log(JSON.stringify({
  policy: POLICY_PATH,
  sharedGroup: SHARED_GROUP,
  acceptanceWorkflow: ACCEPTANCE_PATH,
  acceptanceSha256: result.report.acceptanceSha256,
  otherRefs,
  branchProfile: result.report.profile,
  totalWorkflows: result.report.totalWorkflows,
  discoveredStagingD1Count: result.report.discoveredStagingD1.length,
  discoveredStagingD1: result.report.discoveredStagingD1,
  reusableWorkflows: result.report.reusableWorkflows,
  localReusableCalls: result.report.localReusableCalls,
  externalReusableCalls: result.report.externalReusableCalls,
  errors: result.errors,
}, null, 2));
if (result.errors.length > 0) process.exit(1);
