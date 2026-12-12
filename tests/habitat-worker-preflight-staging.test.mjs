import test from "node:test";
import assert from "node:assert/strict";
import { checkWorkerTarget, STAGING_BASE_URL } from "../scripts/habitat-worker-preflight.mjs";

test("a complete staging target passes", () => {
  const result = checkWorkerTarget({ base: STAGING_BASE_URL + "/", token: "axg_example" });
  assert.equal(result.ok, true);
  assert.equal(result.base, STAGING_BASE_URL);
});

test("a missing base URL fails", () => {
  assert.equal(checkWorkerTarget({ base: "", token: "axg_example" }).code, "worker_base_url_missing");
});

test("a missing token fails", () => {
  assert.equal(checkWorkerTarget({ base: STAGING_BASE_URL, token: " " }).code, "worker_token_missing");
});

test("any other host fails, including a look-alike", () => {
  for (const base of [
    "https://habitat-1-szzd.onrender.com",
    "https://habitat-staging-e3ie.onrender.com.evil.example",
    "http://habitat-staging-e3ie.onrender.com"
  ]) {
    assert.equal(checkWorkerTarget({ base, token: "axg_example" }).code, "worker_host_not_staging", base);
  }
});
