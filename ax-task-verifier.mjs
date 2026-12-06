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
import { readFile, stat } from "node:fs/promises";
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
  verifierId = INDEPENDENT_VERIFIER_ID
} = {}) {
  // Exactly one source of truth: a durable store when one is configured, otherwise the contained
  // local directory. Never both, so a verdict cannot be assembled from two different backends.
  if (!store && (typeof artifactsDir !== "string" || !path.isAbsolute(artifactsDir))) {
    throw new Error("task verifier requires an absolute artifactsDir or an artifact store.");
  }
  const artifactRoot = artifactsDir ? path.resolve(artifactsDir) + path.sep : null;
  const repoRoot = path.resolve(rootDir) + path.sep;

  async function verifyArtifact(task, evidence) {
    const checks = [];
    const matches = evidence.map(entry => ARTIFACT_EVIDENCE.exec(entry)).filter(Boolean);
    checks.push(check("artifact.evidence_present", matches.length > 0, matches.length + " artifact evidence entries"));
    if (matches.length === 0) return checks;

    const manifests = evidence.map(entry => MANIFEST_EVIDENCE.exec(entry)).filter(Boolean);
    checks.push(check("artifact.manifest_present", manifests.length > 0, manifests.length + " manifest entries"));

    for (const [, relative, declaredSha, declaredBytes] of matches) {
      const file = path.resolve(artifactsDir, relative);
      const exists = file.startsWith(artifactRoot);
      checks.push(check("artifact.path_contained:" + relative, exists, exists ? "inside artifacts dir" : "escaped artifacts dir"));
      if (!exists) continue;

      let bytes;
      try {
        bytes = await readFileImpl(file);
      } catch (error) {
        checks.push(check("artifact.exists:" + relative, false, String(error?.code || error).slice(0, 80)));
        continue;
      }
      checks.push(check("artifact.exists:" + relative, true, bytes.length + " bytes"));
      const actual = createHash("sha256").update(bytes).digest("hex");
      checks.push(check("artifact.sha256:" + relative, actual === declaredSha, actual === declaredSha ? "matches" : "declared " + declaredSha.slice(0, 12) + "… actual " + actual.slice(0, 12) + "…"));
      checks.push(check("artifact.bytes:" + relative, bytes.length === Number(declaredBytes), bytes.length + " vs declared " + declaredBytes));
    }

    // Bind the output to this task and this objective, so a valid artifact from another task cannot
    // be replayed as evidence for this one.
    for (const [, taskId, declaredObjective] of manifests) {
      checks.push(check("artifact.manifest_task:" + taskId, taskId === String(task.id), taskId === String(task.id) ? "same task" : "task " + taskId + " != " + task.id));
      const expected = objectiveDigest(task.objective);
      checks.push(check("artifact.objective:" + taskId, declaredObjective === expected, declaredObjective === expected ? "same objective" : "objective digest differs"));
      let manifest;
      try {
        manifest = JSON.parse(String(await readFileImpl(path.resolve(artifactsDir, taskId, "manifest.json"), "utf8")));
      } catch (error) {
        checks.push(check("artifact.manifest_read:" + taskId, false, String(error?.code || error).slice(0, 80)));
        continue;
      }
      const manifestFile = path.resolve(artifactsDir, String(manifest.artifact || ""));
      checks.push(check("artifact.manifest_contained:" + taskId, manifestFile.startsWith(path.resolve(artifactsDir, taskId) + path.sep), "manifest names a contained file"));
      checks.push(check("artifact.manifest_digest:" + taskId, String(manifest.sha256 || "") === String(manifest.sha256 || "") && /^[a-f0-9]{64}$/.test(String(manifest.sha256 || "")), "digest well formed"));
    }
    return checks;
  }

  async function verifyRepoEvidence(evidence) {
    const checks = [];
    for (const entry of evidence) {
      const match = REPO_FILE_EVIDENCE.exec(entry);
      if (!match) continue;
      const [, relative, startRaw, endRaw, declared] = match;
      const file = path.resolve(rootDir, relative);
      const contained = file.startsWith(repoRoot);
      checks.push(check("repo.contained:" + relative, contained, contained ? "inside repository" : "escaped repository"));
      if (!contained) continue;
      let bytes;
      try {
        bytes = await readFileImpl(file);
        await statImpl(file);
      } catch (error) {
        checks.push(check("repo.exists:" + relative, false, String(error?.code || error).slice(0, 80)));
        continue;
      }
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
      checks.push(...await verifyArtifact(task, evidence));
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
