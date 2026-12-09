/**
 * Independent verification for a finished command task.
 *
 * The worker used to report its own success: it passed `verifiedBy: workerId` and the evidence the
 * adapter itself produced. That is a report, not a verification, so a worker that returned a
 * plausible string could mark a task complete with nothing to show for it.
 *
 * This module is deliberately separate from the adapter and from the worker. For an output-producing
 * adapter it re-derives the truth from the filesystem: the artifact must exist inside the configured
 * directory, its bytes must hash to the declared digest, its length must match, and its manifest must
 * name the same task and the same objective. It never trusts the adapter's own claims about content.
 *
 * For the read-only adapters there is no new output to check, so verification is structural and
 * explicitly labelled as such (`capability: "evidence_only"`): evidence must be present and every
 * `repo.file:` claim is re-read and re-hashed. The verdict says what it actually established.
 */

import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CONTAINED_ARTIFACT_ADAPTER, objectiveDigest, sha256 } from "./ax-artifact-adapter.mjs";

export const INDEPENDENT_VERIFIER_ID = "verifier:independent";

const ARTIFACT_EVIDENCE = /^artifact:([A-Za-z0-9_-]{1,80}\/[A-Za-z0-9._-]{1,64})#sha256:([a-f0-9]{64})#bytes:(\d+)$/;
const MANIFEST_EVIDENCE = /^artifact\.manifest:([A-Za-z0-9_-]{1,80})#objective_sha256:([a-f0-9]{64})$/;
const REPO_FILE_EVIDENCE = /^repo\.file:(.+?)#bytes=(\d+)-(\d+)@sha256:([a-f0-9]{64})$/;

function check(name, ok, detail) {
  return { name, ok: ok === true, detail: String(detail || "").slice(0, 300) };
}

/**
 * @param {object} options
 * @param {string} options.artifactsDir  absolute directory the contained adapter writes into
 * @param {string} [options.rootDir]     repository root, for re-reading `repo.file:` evidence
 * @param {Function} [options.readFileImpl]
 * @param {Function} [options.statImpl]
 */
export function createTaskVerifier({
  artifactsDir = null,
  store = null,
  rootDir = process.cwd(),
  readFileImpl = readFile,
  statImpl = stat,
  realpathImpl = realpath,
  verifierId = INDEPENDENT_VERIFIER_ID
} = {}) {
  // Exactly one source of truth: a durable store when one is configured, otherwise the contained
  // local directory. Never both, so a verdict cannot be assembled from two different backends.
  if (!store && (typeof artifactsDir !== "string" || !path.isAbsolute(artifactsDir))) {
    throw new Error("task verifier requires an absolute artifactsDir or an artifact store.");
  }
  const artifactRoot = artifactsDir ? path.resolve(artifactsDir) + path.sep : null;
  const repoRoot = path.resolve(rootDir) + path.sep;

  // Resolve the configured root and candidate through the filesystem before reading. Lexical
  // containment alone does not stop an in-root symlink from pointing outside the root.
  async function readContainedFile(rootDir, relative) {
    const name = String(relative || "");
    if (!name || path.isAbsolute(name) || name.split(/[\\/]+/).some(part => !part || part === "." || part === "..")) {
      const error = new Error("artifact path is not a safe relative path");
      error.code = "artifact_path_invalid";
      throw error;
    }
    const root = path.resolve(rootDir);
    const target = path.resolve(root, name);
    if (!target.startsWith(root + path.sep)) {
      const error = new Error("artifact path escapes its configured root");
      error.code = "artifact_path_outside_root";
      throw error;
    }
    const [realRoot, realTarget] = await Promise.all([realpathImpl(root), realpathImpl(target)]);
    if (!realTarget.startsWith(realRoot + path.sep)) {
      const error = new Error("artifact symlink escapes its configured root");
      error.code = "artifact_symlink_outside_root";
      throw error;
    }
    const metadata = await statImpl(realTarget);
    if (!metadata.isFile()) {
      const error = new Error("artifact path is not a regular file");
      error.code = "artifact_not_regular_file";
      throw error;
    }
    return readFileImpl(realTarget);
  }

  async function verifyArtifact(task, evidence, adapterName, result) {
    const checks = [];
    const matches = evidence.map(entry => ARTIFACT_EVIDENCE.exec(entry)).filter(Boolean);
    checks.push(check("artifact.evidence_present", matches.length > 0, matches.length + " artifact evidence entries"));
    if (matches.length === 0) return checks;

    const manifests = evidence.map(entry => MANIFEST_EVIDENCE.exec(entry)).filter(Boolean);
    checks.push(check("artifact.manifest_present", manifests.length > 0, manifests.length + " manifest entries"));

    const verifiedArtifacts = new Map();
    for (const [, relative, declaredSha, declaredBytes] of matches) {
      const owner = relative.split(/[\\/]/)[0];
      const owned = owner === String(task.id);
      checks.push(check("artifact.task_path:" + relative, owned, owned ? "path belongs to this task" : "artifact path belongs to another task"));
      if (!owned) continue;
      let bytes;
      try {
        bytes = await readContainedFile(artifactsDir, relative);
      } catch (error) {
        checks.push(check("artifact.exists:" + relative, false, String(error?.code || error).slice(0, 80)));
        continue;
      }
      checks.push(check("artifact.exists:" + relative, true, bytes.length + " bytes"));
      const actual = createHash("sha256").update(bytes).digest("hex");
      const hashOk = actual === declaredSha;
      const bytesOk = bytes.length === Number(declaredBytes);
      checks.push(check("artifact.sha256:" + relative, hashOk, hashOk ? "matches" : "declared " + declaredSha.slice(0, 12) + "… actual " + actual.slice(0, 12) + "…"));
      checks.push(check("artifact.bytes:" + relative, bytesOk, bytes.length + " vs declared " + declaredBytes));
      verifiedArtifacts.set(relative, { bytes, sha256: actual, length: bytes.length });
    }

    // Bind the output to this task and this objective, so a valid artifact from another task cannot
    // be replayed as evidence for this one.
    for (const [, taskId, declaredObjective] of manifests) {
      checks.push(check("artifact.manifest_task:" + taskId, taskId === String(task.id), taskId === String(task.id) ? "same task" : "task " + taskId + " != " + task.id));
      const expected = objectiveDigest(task.objective);
      checks.push(check("artifact.objective:" + taskId, declaredObjective === expected, declaredObjective === expected ? "same objective" : "objective digest differs"));
      let manifest;
      try {
        manifest = JSON.parse(String(await readContainedFile(artifactsDir, taskId + "/manifest.json")));
      } catch (error) {
        checks.push(check("artifact.manifest_read:" + taskId, false, String(error?.code || error).slice(0, 80)));
        continue;
      }
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        checks.push(check("artifact.manifest_shape:" + taskId, false, "manifest must be a JSON object"));
        continue;
      }
      const artifact = matches.find(match => match[1] === String(manifest.artifact || ""));
      const manifestOwned = manifest.taskId === String(task.id) && String(manifest.artifact || "").startsWith(String(task.id) + "/");
      checks.push(check("artifact.manifest_task:" + taskId, manifestOwned, manifestOwned ? "manifest belongs to this task" : "manifest task or artifact path mismatch"));
      const manifestObjective = manifest.objectiveSha256 === objectiveDigest(task.objective);
      checks.push(check("artifact.manifest_objective:" + taskId, manifestObjective, manifestObjective ? "objective matches" : "objective digest mismatch"));
      const artifactRead = verifiedArtifacts.get(String(manifest.artifact || ""));
      const manifestDigest = Boolean(artifact && artifactRead && manifest.sha256 === artifact[2] && manifest.sha256 === artifactRead.sha256);
      checks.push(check("artifact.manifest_digest:" + taskId, manifestDigest, manifestDigest ? "manifest digest matches artifact bytes" : "manifest digest does not match artifact evidence"));
      const manifestBytes = Boolean(artifact && artifactRead && Number(manifest.bytes) === Number(artifact[3]) && Number(manifest.bytes) === artifactRead.length);
      checks.push(check("artifact.manifest_bytes:" + taskId, manifestBytes, manifestBytes ? "manifest byte count matches" : "manifest byte count mismatch"));
    }
    if (adapterName === "agent.provider") {
      const executionId = String(result?.providerExecutionId || "");
      const candidate = [...verifiedArtifacts.entries()].find(([name]) => name.startsWith(String(task.id) + "/"));
      let record = null;
      if (candidate) {
        try {
          record = JSON.parse(candidate[1].bytes.toString("utf8"));
        } catch {
          record = null;
        }
      }
      const taskMatches = record?.taskId === String(task.id);
      checks.push(check("provider.record_task", taskMatches, taskMatches ? "provider record belongs to this task" : "provider record task mismatch"));
      const executionMatches = Boolean(executionId) && record?.executionId === executionId;
      checks.push(check("provider.record_execution", executionMatches, executionMatches ? "provider record belongs to this execution" : "provider record execution mismatch"));
    }
    return checks;
  }

  async function verifyRepoEvidence(evidence) {
    const checks = [];
    for (const entry of evidence) {
      const match = REPO_FILE_EVIDENCE.exec(entry);
      if (!match) continue;
      const [, relative, startRaw, endRaw, declared] = match;
      let bytes;
      try {
        bytes = await readContainedFile(rootDir, relative);
      } catch (error) {
        checks.push(check("repo.contained:" + relative, false, String(error?.code || error).slice(0, 80)));
        checks.push(check("repo.exists:" + relative, false, "path is not a contained regular file"));
        continue;
      }
      checks.push(check("repo.contained:" + relative, true, "inside repository after realpath"));
      checks.push(check("repo.exists:" + relative, true, bytes.length + " bytes"));
      checks.push(check("repo.exists:" + relative, true, bytes.length + " bytes"));
      const whole = createHash("sha256").update(bytes).digest("hex");
      const slice = createHash("sha256").update(bytes.subarray(Number(startRaw), Math.min(Number(endRaw), bytes.length))).digest("hex");
      const ok = declared === whole || declared === slice;
      checks.push(check("repo.sha256:" + relative, ok, ok ? "recomputed" : "declared digest does not match file or range"));
    }
    return checks;
  }

  /**
   * @param {object} input
   * @param {object} input.task          the durable task record (id, objective, input)
   * @param {string} input.adapterName   the adapter that ran
   * @param {object} input.result        { summary, evidence, ... } as returned by the adapter
   */
  async function verify({ task = {}, adapterName = "", result = {} } = {}) {
    if (store) {
      // The store re-reads bytes, manifest, task and objective binding itself; this wrapper only
      // translates its verdict into the worker's vocabulary and keeps its identity.
      const verdict = await store.verify({ taskId: task.id, objective: task.objective });
      const checks = (verdict.checks || []).map(entry => check(entry.name, entry.ok, entry.detail));
      return {
        verified: verdict.verified === true,
        verifierId,
        capability: "output",
        checks,
        reason: verdict.reason || (verdict.verified ? "artifact and manifest match on the backend" : "unverified"),
        durable: verdict.durable === true
      };
    }
    const evidence = (Array.isArray(result.evidence) ? result.evidence : []).map(value => String(value || "").trim()).filter(Boolean);
    const checks = [];
    checks.push(check("evidence.present", evidence.length > 0, evidence.length + " entries"));
    checks.push(check("summary.present", String(result.summary || "").trim().length >= 3, "summary is usable"));

    let capability = "evidence_only";
    if (adapterName === CONTAINED_ARTIFACT_ADAPTER || evidence.some(entry => ARTIFACT_EVIDENCE.test(entry))) {
      capability = "output";
      checks.push(...await verifyArtifact(task, evidence, adapterName, result));
    }
    checks.push(...await verifyRepoEvidence(evidence));

    const failed = checks.filter(entry => entry.ok === false);
    const verified = evidence.length > 0 && failed.length === 0 && (capability === "output" ? checks.some(entry => entry.name.startsWith("artifact.sha256:")) : true);
    return {
      verified,
      verifierId,
      capability,
      checks,
      reason: verified
        ? capability === "output" ? "artifact exists and matches its manifest" : "evidence is present; no output to re-derive"
        : failed.length
          ? failed.map(entry => entry.name).join(", ").slice(0, 300)
          : "no verifiable evidence"
    };
  }

  return { verify, verifierId };
}
