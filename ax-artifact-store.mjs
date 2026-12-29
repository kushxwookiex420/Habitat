/**
 * Storage-independent artifact engine.
 *
 * The contained adapter wrote to a local directory and the verifier read that directory. On Render
 * the directory is replaced with the instance, so "verified" could be true at completion and false
 * one restart later. This module separates *what an artifact is* from *where the bytes live*:
 *
 *   - a backend contract (put/get/has/remove/health) that a durable store can implement later;
 *   - a local filesystem backend for development and tests, clearly not production durability;
 *   - content-addressed identities, so two writes of the same bytes are one object;
 *   - a task- and objective-bound manifest, so an artifact cannot be replayed for other work;
 *   - integrity verification on every read, not only at write time.
 *
 * The store reports its own availability state instead of pretending a missing backend is fine:
 * `ready`, `degraded`, or `unavailable`. Nothing here claims durability that the backend does not
 * provide; `durable: true` is only ever set by a backend that can survive instance replacement.
 */

import { createHash } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const ARTIFACT_STORE_STATES = Object.freeze(["ready", "degraded", "unavailable"]);

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function artifactObjectiveDigest(objective) {
  return sha256Hex(String(objective || "").trim());
}

const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

function cleanName(value, fallback = "result.txt") {
  const name = String(value || "").trim() || fallback;
  if (!FILE_NAME.test(name) || name === "." || name === ".." || name.includes("..")) return null;
  return name;
}

/**
 * Local filesystem backend. Layout is content addressed: sha256/<aa>/<digest> for bytes, and
 * manifests/<taskId>.json for the binding. `durable` is false on purpose - a container filesystem
 * is not durable across instance replacement, and calling it durable is how a false green happens.
 */
export function createLocalFsBackend({ root, maxBytes = 65_536 } = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new Error("artifact store requires an absolute backend root.");
  }
  const resolvedRoot = path.resolve(root);
  const base = resolvedRoot + path.sep;

  function resolveKey(key) {
    const file = path.resolve(resolvedRoot, String(key || ""));
    if (!file.startsWith(base)) throw new Error("artifact key escapes the backend root.");
    return file;
  }

  // Walk every existing path component below the root and refuse symlinks. This stops both
  // pre-existing symlink escapes and a symlinked file at the final component from being followed.
  async function assertNoSymlinkComponents(file) {
    const relative = path.relative(resolvedRoot, file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("artifact key escapes the backend root.");
    }
    let current = resolvedRoot;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) throw new Error("artifact path contains a symlink.");
      } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
      }
    }
  }

  async function assertParentWithinRoot(file) {
    const realRoot = await realpath(resolvedRoot);
    const realParent = await realpath(path.dirname(file));
    if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
      throw new Error("artifact parent escapes the backend root.");
    }
  }

  async function prepareWritePath(file) {
    await mkdir(resolvedRoot, { recursive: true });
    await assertNoSymlinkComponents(file);
    await mkdir(path.dirname(file), { recursive: true });
    await assertParentWithinRoot(file);
    await assertNoSymlinkComponents(file);
  }

  async function readResolved(file) {
    await assertNoSymlinkComponents(file);
    const realRoot = await realpath(resolvedRoot);
    const realFile = await realpath(file);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      throw new Error("artifact path escapes the backend root.");
    }
    return readFile(realFile);
  }

  async function put(key, bytes) {
    const file = resolveKey(key);
    if (bytes.length > maxBytes) return { ok: false, code: "too_large", bytes: bytes.length };
    await prepareWritePath(file);
    const tmp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(16).slice(2);
    await writeFile(tmp, bytes, { flag: "wx" });
    await rename(tmp, file);
    return { ok: true, key, bytes: bytes.length };
  }

  async function get(key) {
    try {
      return { ok: true, bytes: await readResolved(resolveKey(key)) };
    } catch (error) {
      return { ok: false, code: error?.code === "ENOENT" ? "missing" : "unreadable", error: String(error?.code || error?.message || error) };
    }
  }

  async function has(key) {
    try {
      const file = resolveKey(key);
      await assertNoSymlinkComponents(file);
      const realRoot = await realpath(resolvedRoot);
      const realFile = await realpath(file);
      return realFile === realRoot || realFile.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  }

  /**
   * Atomic first-writer-wins create. `link` fails with EEXIST instead of replacing an existing
   * object, so two concurrent writers cannot overwrite the same manifest. The temporary file is
   * always removed, and a failed link never leaves a partial object at the final key.
   */
  async function putIfAbsent(key, bytes) {
    const file = resolveKey(key);
    if (bytes.length > maxBytes) return { ok: false, code: "too_large", bytes: bytes.length };
    await prepareWritePath(file);
    const tmp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(16).slice(2);
    await writeFile(tmp, bytes, { flag: "wx" });
    try {
      await link(tmp, file);
      return { ok: true, key, bytes: bytes.length, created: true };
    } catch (error) {
      if (error?.code === "EEXIST") return { ok: true, key, bytes: bytes.length, created: false };
      throw error;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async function remove(key) {
    try {
      const file = resolveKey(key);
      await assertNoSymlinkComponents(file);
      await rm(file, { force: true });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "remove_failed", error: String(error?.code || error?.message || error) };
    }
  }

  async function health() {
    try {
      await mkdir(resolvedRoot, { recursive: true });
      const probe = path.join(resolvedRoot, ".health-" + process.pid);
      await writeFile(probe, "ok");
      await rm(probe, { force: true });
      return { state: "ready", durable: false, detail: "local filesystem; not durable across instance replacement" };
    } catch (error) {
      return { state: "unavailable", durable: false, detail: String(error?.code || error) };
    }
  }

  return { name: "local-fs", durable: false, put, putIfAbsent, get, has, remove, health, root };
}

export function createArtifactStore({ backend, maxBytes = 65_536, now = () => new Date() } = {}) {
  if (!backend || typeof backend.put !== "function" || typeof backend.get !== "function") {
    throw new Error("artifact store requires a backend implementing put/get/has/remove/health.");
  }

  function objectKey(digest) {
    return "sha256/" + digest.slice(0, 2) + "/" + digest;
  }

  function manifestKey(taskId) {
    return "manifests/" + taskId + ".json";
  }

  function contentTypeFor(fileName, contentType) {
    const declared = String(contentType || "").trim().toLowerCase();
    if (declared) return declared;
    if (/\.json$/i.test(fileName)) return "application/json";
    if (/\.md$/i.test(fileName)) return "text/markdown";
    return "text/plain";
  }

  async function put({ taskId, objective, name, content, contentType = null } = {}) {
    const id = String(taskId || "").trim();
    if (!TASK_ID.test(id)) return { ok: false, code: "invalid_task_id" };
    const fileName = cleanName(name);
    if (!fileName) return { ok: false, code: "invalid_name" };
    if (typeof content !== "string" || !content.length) return { ok: false, code: "invalid_content" };
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > maxBytes) return { ok: false, code: "too_large", bytes: bytes.length };

    const digest = sha256Hex(bytes);
    const key = objectKey(digest);
    // Always call the backend. Content addressing makes identical writes idempotent, and the backend
    // is the only component that can decide whether an existing object needs chunk repair or is an
    // immutable conflict. A local `has()` shortcut would skip that repair and could return success
    // over incomplete bytes.
    let written;
    try {
      written = await backend.put(key, bytes);
    } catch (error) {
      return { ok: false, code: "write_failed", detail: String(error?.message || error).slice(0, 160) };
    }
    if (!written.ok) return { ok: false, code: written.code || "write_failed", detail: written.detail };

    const readBack = await backend.get(key);
    if (!readBack.ok || sha256Hex(readBack.bytes) !== digest) {
      return { ok: false, code: "write_unverified", error: "bytes on the backend do not match the digest" };
    }

    const manifest = {
      taskId: id,
      objectiveSha256: artifactObjectiveDigest(objective),
      name: fileName,
      artifactId: digest,
      key,
      contentType: contentTypeFor(fileName, contentType),
      sha256: digest,
      bytes: bytes.length,
      backend: backend.name || "unknown",
      durable: backend.durable === true
      // Deliberately no wall-clock field: the manifest must be byte-identical for identical writes,
      // otherwise two concurrent writers race the same key with different bytes. Creation time lives
      // on the durable object row (`created_at`), not in a hash-bound manifest.
    };

    // A task's output is immutable. The binding is created with a first-writer-wins operation:
    // a conditional insert on D1, an atomic link on the local backend. Retrying the same bytes is
    // idempotent, and a different payload is an explicit conflict that never replaces the winner.
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
    let storedManifest;
    try {
      storedManifest = typeof backend.putIfAbsent === "function"
        ? await backend.putIfAbsent(manifestKey(id), manifestBytes)
        : await backend.put(manifestKey(id), manifestBytes);
    } catch (error) {
      return { ok: false, code: "manifest_write_failed", detail: String(error?.message || error).slice(0, 160) };
    }
    if (!storedManifest.ok) {
      if (storedManifest.code === "artifact_conflict" && typeof backend.cleanupUnreferencedObject === "function") {
        await backend.cleanupUnreferencedObject(key);
      }
      return {
        ok: false,
        code: storedManifest.code || "manifest_write_failed",
        detail: storedManifest.detail
      };
    }
    if (storedManifest.created === false) {
      const existing = await backend.get(manifestKey(id));
      if (!existing.ok) return { ok: false, code: "manifest_write_failed", detail: "binding exists but cannot be read" };
      if (!existing.bytes.equals(manifestBytes)) {
        let winner = null;
        try { winner = JSON.parse(existing.bytes.toString("utf8")); } catch { winner = null; }
        // The losing concurrent writer may have stored content bytes before discovering the
        // existing binding. Reclaim them only if no manifest references that content object.
        if (typeof backend.cleanupUnreferencedObject === "function") {
          await backend.cleanupUnreferencedObject(key);
        }
        return {
          ok: false,
          code: "artifact_conflict",
          detail: "this task already has a different immutable artifact binding",
          winner: winner ? { taskId: winner.taskId, sha256: winner.sha256, objectKey: winner.key } : null
        };
      }
      return { ok: true, reused: true, manifest, evidence: ["artifact:" + key + "#sha256:" + digest + "#bytes:" + bytes.length] };
    }
    return { ok: true, reused: written.reused === true, manifest, evidence: ["artifact:" + key + "#sha256:" + digest + "#bytes:" + bytes.length] };
  }

  async function manifest({ taskId } = {}) {
    const id = String(taskId || "").trim();
    if (!TASK_ID.test(id)) return { ok: false, code: "invalid_task_id" };
    const read = await backend.get(manifestKey(id));
    if (!read.ok) return { ok: false, code: read.code || "missing" };
    try {
      const parsed = JSON.parse(read.bytes.toString("utf8"));
      if (!parsed || typeof parsed !== "object") return { ok: false, code: "manifest_invalid" };
      return { ok: true, manifest: parsed };
    } catch {
      return { ok: false, code: "manifest_invalid" };
    }
  }

  async function get({ artifactId, taskId = null } = {}) {
    const id = String(artifactId || "").trim();
    if (!/^[a-f0-9]{64}$/.test(id)) return { ok: false, code: "invalid_artifact_id" };
    // Ownership is a property of the task binding, not of the digest. A caller that names a task
    // may only read the artifact that task is bound to.
    if (taskId) {
      const bound = await manifest({ taskId });
      if (!bound.ok) return { ok: false, code: "manifest_missing" };
      if (String(bound.manifest.sha256 || bound.manifest.artifactId) !== id) {
        return { ok: false, code: "artifact_not_owned" };
      }
    }
    const read = await backend.get(objectKey(id));
    if (!read.ok) return { ok: false, code: read.code || "unreadable" };
    const actual = sha256Hex(read.bytes);
    if (actual !== id) return { ok: false, code: "corrupt", expected: id, actual };
    return { ok: true, bytes: read.bytes, text: read.bytes.toString("utf8"), digest: actual, length: read.bytes.length };
  }

  /**
   * Re-derive everything that matters from the backend alone. No parameter of the verdict comes from
   * the process that produced the artifact, so this is safe to run after a restart.
   */
  async function verify({ taskId, objective, artifactId } = {}) {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok: ok === true, detail: String(detail || "").slice(0, 240) });
    const id = String(taskId || "").trim();
    add("task_id.valid", TASK_ID.test(id), id);
    if (!TASK_ID.test(id)) return { verified: false, checks, reason: "invalid task id" };

    const manifestRead = await backend.get(manifestKey(id));
    if (!manifestRead.ok) {
      add("manifest.present", false, manifestRead.code || "missing");
      return { verified: false, checks, reason: "manifest missing" };
    }
    let manifest;
    try {
      manifest = JSON.parse(manifestRead.bytes.toString("utf8"));
    } catch {
      add("manifest.parse", false, "unreadable json");
      return { verified: false, checks, reason: "manifest unreadable" };
    }
    add("manifest.present", true, "read from backend");
    add("manifest.task", manifest.taskId === id, manifest.taskId);
    add("manifest.objective", manifest.objectiveSha256 === artifactObjectiveDigest(objective), "objective digest compared");
    add("manifest.digest_well_formed", /^[a-f0-9]{64}$/.test(String(manifest.sha256 || "")), String(manifest.sha256 || "").slice(0, 12));

    const artifact = await get({ artifactId: artifactId || manifest.artifactId });
    if (!artifact.ok) {
      add("artifact.retrievable", false, artifact.code || "missing");
      return { verified: false, checks, reason: "artifact " + (artifact.code || "missing") };
    }
    add("artifact.retrievable", true, artifact.length + " bytes");
    add("artifact.digest", artifact.digest === manifest.sha256, artifact.digest === manifest.sha256 ? "matches manifest" : "differs from manifest");
    add("artifact.bytes", artifact.length === Number(manifest.bytes), artifact.length + " vs " + manifest.bytes);
    add("artifact.name", cleanName(manifest.name) === manifest.name, manifest.name);

    const failed = checks.filter(check => check.ok === false);
    return {
      verified: failed.length === 0,
      checks,
      reason: failed.length === 0 ? "artifact and manifest match on the backend" : failed.map(check => check.name).join(", "),
      artifactId: manifest.sha256,
      durable: manifest.durable === true
    };
  }

  async function remove({ artifactId }) {
    const id = String(artifactId || "").trim();
    if (!/^[a-f0-9]{64}$/.test(id)) return { ok: false, code: "invalid_artifact_id" };
    // Object removal only: the manifest stays so a missing artifact is reported as missing rather
    // than as a task that never produced one.
    return backend.remove(objectKey(id));
  }

  async function locate({ artifactId }) {
    const id = String(artifactId || "").trim();
    if (!/^[a-f0-9]{64}$/.test(id)) return { ok: false, code: "invalid_artifact_id" };
    return { ok: true, key: objectKey(id) };
  }

  return {
    put,
    get,
    verify,
    manifest,
    remove,
    locate,
    health: () => backend.health(),
    limits: { maxBytes },
    // The single durability contract: only a backend that survives instance replacement is
    // authoritative. A local filesystem store is usable, but it is never durable.
    durable: backend.durable === true,
    authoritative: backend.durable === true ? String(backend.name || "unknown") : null,
    backend: { name: backend.name, durable: backend.durable === true, raw: backend }
  };
}

/** Reusable in-memory backend, for tests that must not touch a filesystem. */
export function createMemoryBackend({ name = "memory-test", durable = false } = {}) {
  const objects = new Map();
  return {
    name,
    durable,
    async put(key, bytes) { objects.set(key, Buffer.from(bytes)); return { ok: true, key, bytes: bytes.length }; },
    async putIfAbsent(key, bytes) {
      if (objects.has(key)) return { ok: true, key, bytes: bytes.length, created: false };
      objects.set(key, Buffer.from(bytes));
      return { ok: true, key, bytes: bytes.length, created: true };
    },
    async get(key) { return objects.has(key) ? { ok: true, bytes: Buffer.from(objects.get(key)) } : { ok: false, code: "missing" }; },
    async has(key) { return objects.has(key); },
    async remove(key) { objects.delete(key); return { ok: true }; },
    async health() { return { state: "ready", durable, detail: "in-memory test backend" }; }
  };
}
