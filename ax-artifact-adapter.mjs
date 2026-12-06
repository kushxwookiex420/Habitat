/**
 * Contained artifact capability for command tasks.
 *
 * Every other Nexus adapter is read-only, so a task could only ever return evidence strings and the
 * worker's own opinion of them. This adapter produces a real, inspectable output file inside one
 * configured directory, which is what makes independent verification possible at all.
 *
 * The write is contained on purpose: a sanitised task id, a sanitised file name, a byte ceiling, and
 * a resolved path that must stay under the artifacts directory. There is no shell, no network, no
 * arbitrary path, and no external side effect. Rewriting the same task with the same content yields
 * the same bytes and the same digest, so a retried lease cannot produce two different outcomes.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const CONTAINED_ARTIFACT_ADAPTER = "contained.artifact";

/** Adapters that write only inside a configured local directory. Never remote, never arbitrary. */
export const CONTAINED_ADAPTER_NAMES = Object.freeze([CONTAINED_ARTIFACT_ADAPTER]);

const DEFAULT_MAX_BYTES = 16_384;
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** The objective digest binds an artifact to the task it was produced for. */
export function objectiveDigest(objective) {
  return sha256(String(objective || "").trim());
}

function safeName(value, fallback) {
  const name = String(value || "").trim() || fallback;
  if (!FILE_NAME.test(name) || name === "." || name === ".." || name.includes("..")) return null;
  return name;
}

/**
 * @param {object} options
 * @param {string} options.artifactsDir   absolute directory; every write resolves inside it
 * @param {number} [options.maxBytes]     content ceiling; larger input is refused, never truncated
 */
export function createContainedArtifactAdapter({ artifactsDir = null, store = null, maxBytes = DEFAULT_MAX_BYTES, log = console } = {}) {
  // Store mode: the bytes go through the storage-independent artifact engine, so the write is
  // content addressed and the verifier can re-derive it from the backend rather than from a
  // container directory that disappears with the instance.
  if (store) {
    async function runStored(task = {}) {
      const input = task.input && typeof task.input === "object" ? task.input : {};
      const saved = await store.put({ taskId: task.id, objective: task.objective, name: input.name, content: input.content });
      if (!saved.ok) return { ok: false, error: "artifact store refused the write: " + String(saved.code || "unknown") };
      return {
        ok: true,
        summary: "Stored artifact for " + task.id + " at " + saved.manifest.artifactId.slice(0, 16) + "… (" + saved.manifest.bytes + " bytes).",
        evidence: saved.evidence,
        artifacts: [{ path: saved.manifest.key, sha256: saved.manifest.artifactId, bytes: saved.manifest.bytes }]
      };
    }
    return { [CONTAINED_ARTIFACT_ADAPTER]: runStored };
  }
  if (typeof artifactsDir !== "string" || !path.isAbsolute(artifactsDir)) {
    throw new Error("contained.artifact requires an absolute artifactsDir.");
  }
  const ceiling = Number.isInteger(maxBytes) && maxBytes > 0 && maxBytes <= 1_048_576 ? maxBytes : DEFAULT_MAX_BYTES;
  const root = path.resolve(artifactsDir) + path.sep;

  async function run(task = {}) {
    const taskId = String(task.id || "").trim();
    if (!TASK_ID.test(taskId)) {
      return { ok: false, error: "contained.artifact refuses a task id outside [A-Za-z0-9_-]{1,80}." };
    }
    const input = task.input && typeof task.input === "object" ? task.input : {};
    const content = typeof input.content === "string" ? input.content : null;
    if (content === null) {
      return { ok: false, error: "contained.artifact requires input.content as a string." };
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > ceiling) {
      return { ok: false, error: "contained.artifact refuses " + bytes + " bytes (ceiling " + ceiling + ")." };
    }
    const name = safeName(input.name, "result.txt");
    if (!name) {
      return { ok: false, error: "contained.artifact refuses a file name outside [A-Za-z0-9._-]{1,64} with no '..'." };
    }

    const dir = path.resolve(artifactsDir, taskId);
    const file = path.resolve(dir, name);
    // Defence in depth: the sanitised parts already make traversal impossible, but the resolved
    // path is checked anyway so a future change to the pattern cannot silently escape the root.
    if (!dir.startsWith(root) || !file.startsWith(dir + path.sep)) {
      return { ok: false, error: "contained.artifact refused a path outside the artifacts directory." };
    }

    const digest = sha256(content);
    const relative = taskId + "/" + name;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(file, content, "utf8");
      const manifest = {
        adapter: CONTAINED_ARTIFACT_ADAPTER,
        taskId,
        objectiveSha256: objectiveDigest(task.objective),
        artifact: relative,
        sha256: digest,
        bytes,
        at: new Date().toISOString()
      };
      await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
      const readBack = await readFile(file);
      if (sha256(readBack) !== digest) {
        return { ok: false, error: "contained.artifact wrote bytes that do not match their digest." };
      }
    } catch (error) {
      log?.warn?.("CONTAINED_ARTIFACT_WRITE_FAILED", String(error?.message || error));
      return { ok: false, error: "contained.artifact could not write: " + String(error?.message || error).slice(0, 120) };
    }

    return {
      ok: true,
      summary: "Wrote contained artifact " + relative + " (" + bytes + " bytes, sha256 " + digest.slice(0, 16) + "…).",
      evidence: [
        "artifact:" + relative + "#sha256:" + digest + "#bytes:" + bytes,
        "artifact.manifest:" + taskId + "#objective_sha256:" + objectiveDigest(task.objective)
      ],
      artifacts: [{ path: relative, sha256: digest, bytes }]
    };
  }

  return { [CONTAINED_ARTIFACT_ADAPTER]: run };
}
