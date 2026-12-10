import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkWorkerTarget, STAGING_BASE_URL } from "../scripts/habitat-worker-preflight.mjs";

const workflow = readFileSync(new URL("../.github/workflows/habitat-task-worker.yml", import.meta.url), "utf8");

test("a complete staging target passes", () => {
  const result = checkWorkerTarget({ base: STAGING_BASE_URL + "/", token: "axg_example" });
  assert.equal(result.ok, true);
  assert.equal(result.base, STAGING_BASE_URL);
});

test("a missing base URL fails", () => {
  const result = checkWorkerTarget({ base: "", token: "axg_example" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_base_url_missing");
});

test("a missing token fails", () => {
  const result = checkWorkerTarget({ base: STAGING_BASE_URL, token: "  " });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_token_missing");
});

test("any other host fails, including a look-alike", () => {
  for (const base of [
    "https://habitat-1-szzd.onrender.com",
    "https://habitat-staging-e3ie.onrender.com.evil.example",
    "http://habitat-staging-e3ie.onrender.com"
  ]) {
    const result = checkWorkerTarget({ base, token: "axg_example" });
    assert.equal(result.ok, false, base);
    assert.equal(result.code, "worker_host_not_staging");
  }
});

test("the workflow fails visibly instead of skipping green", () => {
  assert.match(workflow, /node scripts\/habitat-worker-preflight\.mjs/);
  assert.doesNotMatch(workflow, /owner secrets are not set/);
  assert.doesNotMatch(workflow, /scheduled worker skipped/);
  assert.match(workflow, /set -euo pipefail/);
});

test("the workflow keeps redaction and the staging checkout", () => {
  const script = readFileSync(new URL("../scripts/habitat-worker-preflight.mjs", import.meta.url), "utf8");
  assert.match(workflow, /ref: staging\/integration/);
  assert.match(workflow, /=\[redacted\]/);
  assert.match(script, /https:\/\/habitat-staging-e3ie\.onrender\.com/);
});
