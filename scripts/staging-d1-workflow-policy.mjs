import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const POLICY_PATH = ".github/staging-d1-workflow-policy.json";
export const SHARED_GROUP = "habitat-staging-d1-operations";
export const ACCEPTANCE_PATH = ".github/workflows/staging-autonomy-proof-acceptance.yml";
export const STAGING_UUID = "0fdf1ac9-65a3-4e83-8042-f3fa52282068";
export const PRODUCTION_GUARD_UUID = "3a906029-bc64-4e2a-b648-163e34a2d502";

export function normalizeText(text) {
  return String(text).replace(/\r\n/g, "\n");
}

export function sha256Text(text) {
  return createHash("sha256").update(normalizeText(text), "utf8").digest("hex");
}

export function loadPolicy(repoRoot) {
  return JSON.parse(readFileSync(path.join(repoRoot, POLICY_PATH), "utf8"));
}

export function listWorkflowPaths(repoRoot) {
  const dir = path.join(repoRoot, ".github", "workflows");
  return readdirSync(dir)
    .filter((name) => /\.(?:ya?ml)$/.test(name))
    .sort()
    .map((name) => `.github/workflows/${name}`);
}

export function detectStagingD1Signals(text) {
  const normalized = normalizeText(text);
  const signals = [];
  if (/HABITAT_STAGING_D1_|HABITAT_STAGING_(?:TASKS|MISSIONS)_TOKEN|STAGING_D1_|\bSTAGING_DB\b/.test(normalized)) {
    signals.push("staging-d1-env-or-token");
  }
  if (/scripts\/(?:staging-|d1-staging-)[A-Za-z0-9._/-]+\.mjs/.test(normalized)) {
    signals.push("staging-script");
  }
  if (/habitat-staging-e3ie\.onrender\.com/.test(normalized) && /\/health/.test(normalized)) {
    signals.push("staging-health");
  }
  const stagingHost = /(?:habitat-staging-e3ie\.onrender\.com|STAGING_BASE_URL|HABITAT_STAGING_BASE_URL|STAGING_URL)/.test(normalized);
  const stagingApiUse = /(?:\/ax\/|\/content\/|\/system\/|\/tasks\b|AX_COMMAND_TOKEN|HABITAT_STAGING_(?:TASKS|MISSIONS)_TOKEN)/.test(normalized);
  if (stagingHost && stagingApiUse) {
    signals.push("staging-api");
  }
  if (/HABITAT_CONTENT_BASE_URL/.test(normalized) && /(?:\/content\/jobs|\/content\/autonomous-run|HABITAT_CONTENT_API_TOKEN)/.test(normalized)) {
    signals.push("staging-content-api");
  }
  if (/HABITAT_AX_COMMAND_TOKEN/.test(normalized) && /(?:HABITAT_BASE_URL|\/ax\/command|scripts\/ax-(?:comment-bridge|relay|gateway-client)\.mjs)/.test(normalized)) {
    signals.push("staging-ax-command-api");
  }
  if (/HABITAT_BASE_URL/.test(normalized) && /(?:AX_SCHEDULER_TOKEN|\/ax\/command\/scheduler\/tick)/.test(normalized)) {
    signals.push("staging-scheduler-api");
  }
  return signals;
}

function resolveEntry(entry, profileId) {
  if (!entry) return null;
  if (!entry.profileOverrides) return entry;
  return { ...entry, ...(entry.profileOverrides[profileId] ?? {}) };
}

export function detectBranchProfile(paths, policy) {
  const present = new Set(paths);
  const matches = (policy.branchProfiles ?? [])
    .filter((profile) => (profile.present ?? []).every((item) => present.has(item))
      && (profile.absent ?? []).every((item) => !present.has(item)))
    .map((profile) => profile.id);
  return { profile: matches.length === 1 ? matches[0] : null, matches };
}

function cleanScalar(value) {
  return String(value)
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^["']|["']$/g, "");
}

export function parseTriggers(text) {
  const lines = normalizeText(text).split("\n");
  const start = lines.findIndex((line) => /^on:\s*(.*)$/.test(line));
  if (start < 0) return [];
  const inline = lines[start].replace(/^on:\s*/, "").trim();
  if (inline && !inline.startsWith("#")) {
    return [cleanScalar(inline).replace(/:.*$/, "")];
  }
  const triggers = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const match = line.match(/^  ([A-Za-z0-9_-]+):/);
    if (match) triggers.push(match[1]);
  }
  return [...new Set(triggers)];
}

function parseConcurrencyBlock(lines, startIndex, baseIndent) {
  const block = { group: null, cancelInProgress: null, groups: [], groupCount: 0, cancelCount: 0 };
  const inline = lines[startIndex].replace(/^\s*concurrency:\s*/, "").trim();
  if (inline && !inline.startsWith("#")) {
    const groupMatch = inline.match(/group:\s*([^,}]+)/);
    const cancelMatch = inline.match(/cancel-in-progress:\s*([^,}]+)/);
    if (groupMatch) {
      block.group = cleanScalar(groupMatch[1]);
      block.groups.push(block.group);
      block.groupCount += 1;
    }
    if (cancelMatch) {
      block.cancelInProgress = cleanScalar(cancelMatch[1]);
      block.cancelCount += 1;
    }
    return block;
  }
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    const groupMatch = line.match(/^\s*group:\s*(.+)$/);
    if (groupMatch) {
      const value = cleanScalar(groupMatch[1]);
      block.groups.push(value);
      block.groupCount += 1;
      if (block.group === null) block.group = value;
    }
    const cancelMatch = line.match(/^\s*cancel-in-progress:\s*(.+)$/);
    if (cancelMatch) {
      block.cancelCount += 1;
      block.cancelInProgress = cleanScalar(cancelMatch[1]);
    }
  }
  return block;
}

export function parseConcurrency(text) {
  const lines = normalizeText(text).split("\n");
  const topLevel = [];
  const jobLevel = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    if (/^concurrency:\s*/.test(line)) {
      topLevel.push(parseConcurrencyBlock(lines, i, 0));
    } else {
      const nested = line.match(/^(\s+)concurrency:\s*/);
      if (nested) {
        jobLevel.push(parseConcurrencyBlock(lines, i, nested[1].length));
      }
    }
  }
  return {
    topLevel,
    jobLevel,
    allGroups: [...topLevel, ...jobLevel].flatMap((block) => block.groups),
  };
}

export function validateWorkflowCollection(workflows, policy, profileId = "default") {
  const errors = [];
  const registry = new Map();
  for (const entry of policy.workflows ?? []) {
    if (!entry || typeof entry.path !== "string") {
      errors.push("policy contains a workflow entry without a path");
      continue;
    }
    if (registry.has(entry.path)) errors.push(`${entry.path}: duplicate policy entry`);
    if (!["staging-d1", "non-staging"].includes(entry.classification)) {
      errors.push(`${entry.path}: invalid policy classification ${entry.classification}`);
    }
    for (const [profile, override] of Object.entries(entry.profileOverrides ?? {})) {
      if (!["staging-d1", "non-staging"].includes(override.classification)) {
        errors.push(`${entry.path}: invalid ${profile} profile classification ${override.classification}`);
      }
    }
    registry.set(entry.path, entry);
  }
  const byPath = new Map(workflows.map((workflow) => [workflow.path, workflow]));
  const inspected = [];
  for (const workflow of workflows) {
    const text = normalizeText(workflow.text);
    const rawEntry = registry.get(workflow.path) ?? null;
    const entry = resolveEntry(rawEntry, profileId);
    const signals = detectStagingD1Signals(text);
    const concurrency = parseConcurrency(text);
    const triggers = parseTriggers(text);
    const localReusableCalls = [...text.matchAll(/uses:\s*\.\/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)/g)]
      .map((match) => `.github/workflows/${match[1]}`);
    const externalReusableCalls = [...text.matchAll(/uses:\s*(?!\.\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([A-Za-z0-9_.-]+\.ya?ml)@([^\s#]+)/g)]
      .map((match) => ({ repository: match[1], path: `.github/workflows/${match[2]}`, ref: match[3] }));
    const item = {
      path: workflow.path,
      entry,
      rawEntry,
      signals,
      concurrency,
      triggers,
      workflowCall: triggers.includes("workflow_call"),
      localReusableCalls,
      externalReusableCalls,
    };
    inspected.push(item);
    if (!entry) {
      errors.push(`${workflow.path}: unregistered workflow; add it to ${POLICY_PATH}`);
      continue;
    }
    if (signals.length > 0 && entry.classification !== "staging-d1") {
      errors.push(`${workflow.path}: discovered staging D1 signals (${signals.join(", ")}) but registered as ${entry.classification}`);
    }
    if (entry.classification === "staging-d1") {
      if (signals.length === 0) {
        errors.push(`${workflow.path}: registered staging-d1 but content discovery found no staging D1 signals`);
      }
      if (concurrency.topLevel.length === 0) {
        errors.push(`${workflow.path}: missing workflow-level concurrency configuration`);
      }
      if (concurrency.topLevel.length > 1) {
        errors.push(`${workflow.path}: multiple workflow-level concurrency blocks`);
      }
      if (concurrency.jobLevel.length > 0) {
        errors.push(`${workflow.path}: job-level concurrency can bypass the shared gate`);
      }
      for (const block of concurrency.topLevel) {
        if (block.groupCount !== 1 || block.group !== SHARED_GROUP) {
          errors.push(`${workflow.path}: concurrency group must be exactly ${SHARED_GROUP} (found ${JSON.stringify(block.groups)})`);
        }
        if (block.cancelCount !== 1 || block.cancelInProgress !== "false") {
          errors.push(`${workflow.path}: cancel-in-progress must be exactly false (found ${JSON.stringify(block.cancelInProgress)})`);
        }
      }
    } else if (entry.classification === "non-staging") {
      for (const group of concurrency.allGroups) {
        if (group === SHARED_GROUP) {
          errors.push(`${workflow.path}: non-staging workflow must not use shared staging D1 group`);
        }
        if (/staging[-_ ]*d1|d1[-_ ]*staging/i.test(group)) {
          errors.push(`${workflow.path}: non-staging workflow uses competing staging D1 group ${group}`);
        }
      }
      const rejectsProduction = /NEXUS_D1_TEST_DATABASE_ID[^\n]*!=[^\n]*HABITAT_D1_DATABASE_ID/.test(text);
      if (entry.scope === "disposable-d1" && (!text.includes(STAGING_UUID) || !rejectsProduction)) {
        errors.push(`${workflow.path}: disposable D1 workflow must refuse the pinned staging UUID and the production database guard`);
      }
    }
  }
  for (const item of inspected) {
    for (const reference of item.localReusableCalls) {
      if (!byPath.has(reference)) {
        errors.push(`${item.path}: local reusable workflow reference missing: ${reference}`);
        continue;
      }
      const target = inspected.find((candidate) => candidate.path === reference);
      if (target?.entry?.classification === "staging-d1" && item.entry?.classification !== "staging-d1") {
        errors.push(`${item.path}: non-staging caller invokes staging D1 reusable workflow ${reference} outside the shared gate`);
      }
    }
    for (const call of item.externalReusableCalls) {
      if (call.repository !== "kushxwookiex420/Habitat") {
        errors.push(`${item.path}: external reusable workflow is unclassified and cannot bypass the staging D1 gate: ${call.repository}/${call.path}@${call.ref}`);
        continue;
      }
      const target = inspected.find((candidate) => candidate.path === call.path);
      if (!target) {
        errors.push(`${item.path}: self-repo reusable workflow reference missing: ${call.path}@${call.ref}`);
        continue;
      }
      if (target.entry?.classification === "staging-d1" && item.entry?.classification !== "staging-d1") {
        errors.push(`${item.path}: non-staging caller invokes staging D1 reusable workflow ${call.path} outside the shared gate`);
      }
      if (target.entry?.classification === "staging-d1" && item.entry?.classification === "staging-d1") {
        const callerShared = item.concurrency.topLevel.length === 1 && item.concurrency.topLevel[0].group === SHARED_GROUP && item.concurrency.topLevel[0].cancelInProgress === "false";
        if (!callerShared) errors.push(`${item.path}: staging D1 reusable caller lacks shared gate`);
      }
    }
    if (item.workflowCall && item.entry?.classification === "staging-d1") {
      const shared = item.concurrency.topLevel.length === 1
        && item.concurrency.topLevel[0].group === SHARED_GROUP
        && item.concurrency.topLevel[0].cancelInProgress === "false";
      if (!shared) {
        errors.push(`${item.path}: reusable staging D1 workflow lacks the shared concurrency gate`);
      }
    }
  }
  return {
    errors,
    inspected,
    discoveredPaths: inspected.filter((item) => item.signals.length > 0).map((item) => item.path),
    reusableWorkflows: inspected.filter((item) => item.workflowCall).map((item) => item.path),
    localReusableCalls: inspected.flatMap((item) => item.localReusableCalls.map((reference) => ({ caller: item.path, reference }))),
    externalReusableCalls: inspected.flatMap((item) => item.externalReusableCalls.map((call) => ({ caller: item.path, ...call }))),
  };
}

function parsePermissions(text) {
  const lines = normalizeText(text).split("\n");
  const start = lines.findIndex((line) => /^permissions:\s*$/.test(line));
  if (start < 0) {
    const inline = lines.find((line) => /^permissions:\s*\S+/.test(line));
    return inline ? [inline.replace(/^permissions:\s*/, "").trim()] : [];
  }
  const permissions = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\S/.test(line)) break;
    const match = line.match(/^\s+([A-Za-z0-9_-]+):\s*(\S+)\s*$/);
    if (match) permissions.push(`${match[1]}: ${match[2]}`);
  }
  return permissions;
}

export function verifyAcceptanceText(text, policy) {
  const errors = [];
  const normalized = normalizeText(text);
  const expected = policy.acceptanceWorkflow;
  if (!expected || expected.path !== ACCEPTANCE_PATH) {
    return [`${POLICY_PATH}: acceptanceWorkflow path must be ${ACCEPTANCE_PATH}`];
  }
  const actualHash = sha256Text(normalized);
  if (actualHash !== expected.sha256) {
    errors.push(`${expected.path}: acceptance parity SHA-256 mismatch: ${actualHash} != ${expected.sha256}; sync main and PR #357 copies and update the policy`);
  }
  const concurrency = parseConcurrency(normalized);
  if (concurrency.topLevel.length !== 1 || concurrency.jobLevel.length !== 0) {
    errors.push(`${expected.path}: acceptance workflow must have exactly one workflow-level concurrency block and no job-level block`);
  } else {
    const block = concurrency.topLevel[0];
    if (block.group !== (expected.requiredGroup ?? SHARED_GROUP)) {
      errors.push(`${expected.path}: acceptance concurrency group mismatch`);
    }
    if (block.cancelInProgress !== "false") {
      errors.push(`${expected.path}: acceptance cancel-in-progress must be false`);
    }
  }
  const safety = expected.safety ?? {};
  if (Array.isArray(safety.permissions)) {
    const actualPermissions = parsePermissions(normalized).sort();
    const expectedPermissions = [...safety.permissions].sort();
    if (JSON.stringify(actualPermissions) !== JSON.stringify(expectedPermissions)) {
      errors.push(`${expected.path}: acceptance permissions changed; expected ${expectedPermissions.join(", ")}`);
    }
  }
  if (safety.ownerOnlyCondition && !normalized.includes(safety.ownerOnlyCondition)) {
    errors.push(`${expected.path}: owner-only condition missing or changed`);
  }
  for (const key of ["stagingDatabaseId", "productionGuardDatabaseId"]) {
    if (safety[key] && !normalized.includes(safety[key])) {
      errors.push(`${expected.path}: safety identity ${key} missing`);
    }
  }
  if (safety.restorePointPreflight) {
    for (const marker of ["Verify staging D1 restore point before any write", "restore point missing; refusing to write"]) {
      if (!normalized.includes(marker)) errors.push(`${expected.path}: restore-point preflight marker missing: ${marker}`);
    }
  }
  if (safety.oneTaskLimit) {
    for (const marker of ["Submit exactly one idempotent autonomy.proof mission", "Run exactly one bounded worker tick"]) {
      if (!normalized.includes(marker)) errors.push(`${expected.path}: one-task limit marker missing: ${marker}`);
    }
  }
  if (safety.exactCommitRequired) {
    for (const marker of ["expected_commit must be a full 40-character lowercase SHA", "actual=\"$(git rev-parse HEAD)\""]) {
      if (!normalized.includes(marker)) errors.push(`${expected.path}: exact-commit guard marker missing: ${marker}`);
    }
  }
  if (safety.failClosed) {
    for (const marker of ["existing_acceptance_found", "refusing to write"]) {
      if (!normalized.includes(marker)) errors.push(`${expected.path}: fail-closed marker missing: ${marker}`);
    }
  }
  return errors;
}

export function verifyOtherRefs(repoRoot, refs, policy) {
  const errors = [];
  const localText = readFileSync(path.join(repoRoot, ACCEPTANCE_PATH), "utf8");
  const localHash = sha256Text(localText);
  for (const ref of refs) {
    try {
      const remoteText = execFileSync("git", ["-C", repoRoot, "show", `${ref}:${ACCEPTANCE_PATH}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const remoteHash = sha256Text(remoteText);
      if (remoteHash !== localHash) {
        errors.push(`${ACCEPTANCE_PATH}: parity mismatch between local ${localHash} and ${ref} ${remoteHash}`);
      }
      errors.push(...verifyAcceptanceText(remoteText, policy).map((error) => `${ref}: ${error}`));
    } catch (error) {
      errors.push(`${ACCEPTANCE_PATH}: cannot read ${ref}:${ACCEPTANCE_PATH}: ${error.message}`);
    }
  }
  return errors;
}

export function validateRepository(repoRoot, options = {}) {
  const errors = [];
  const policy = loadPolicy(repoRoot);
  if (policy.sharedGroup !== SHARED_GROUP) errors.push(`${POLICY_PATH}: sharedGroup must be ${SHARED_GROUP}`);
  if (policy.cancelInProgress !== false) errors.push(`${POLICY_PATH}: cancelInProgress must be false`);
  const paths = listWorkflowPaths(repoRoot);
  const profileResult = detectBranchProfile(paths, policy);
  if (!profileResult.profile) {
    errors.push(`${POLICY_PATH}: cannot determine branch profile (matches: ${profileResult.matches.join(", ") || "none"})`);
  }
  const workflows = paths.map((workflowPath) => ({
    path: workflowPath,
    text: readFileSync(path.join(repoRoot, workflowPath), "utf8"),
  }));
  const collection = validateWorkflowCollection(workflows, policy, profileResult.profile ?? "default");
  errors.push(...collection.errors);
  const acceptanceFile = path.join(repoRoot, ACCEPTANCE_PATH);
  if (!existsSync(acceptanceFile)) {
    errors.push(`${ACCEPTANCE_PATH}: acceptance workflow missing`);
  } else {
    const acceptanceText = readFileSync(acceptanceFile, "utf8");
    errors.push(...verifyAcceptanceText(acceptanceText, policy));
    if (!collection.discoveredPaths.includes(ACCEPTANCE_PATH)) {
      errors.push(`${ACCEPTANCE_PATH}: acceptance workflow was not discovered as staging D1`);
    }
  }
  const otherRefs = options.otherRefs ?? [];
  if (otherRefs.length > 0) errors.push(...verifyOtherRefs(repoRoot, otherRefs, policy));
  return {
    policy,
    paths,
    profile: profileResult.profile,
    ...collection,
    errors,
    report: {
      profile: profileResult.profile,
      totalWorkflows: paths.length,
      discoveredStagingD1: collection.discoveredPaths,
      reusableWorkflows: collection.reusableWorkflows,
      localReusableCalls: collection.localReusableCalls,
      externalReusableCalls: collection.externalReusableCalls,
      acceptanceSha256: existsSync(acceptanceFile) ? sha256Text(readFileSync(acceptanceFile, "utf8")) : null,
    },
  };
}
