import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const WORKFLOW_DIR = new URL("../.github/workflows/", import.meta.url);
const ARTIFACT_WORKFLOWS = ["artifact_001.yml", "artifact_002.yml", "artifact_003.yml"];
const PRODUCTION_URL = "https://habitat-1-szzd.onrender.com";

function read(name) {
  return readFileSync(new URL(name, WORKFLOW_DIR), "utf8").replace(/\r\n/g, "\n");
}

test("the artifact workflows have no automatic trigger, including workflow_call", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name);
    assert.equal(/^\s{2}push:/m.test(text), false, `${name} must not have a push trigger`);
    assert.equal(/^\s{2}workflow_call:/m.test(text), false, `${name} must not be reusable by another workflow`);
    assert.match(text, /workflow_dispatch:/, `${name} must stay manually runnable`);
  }
});

test("the artifact workflows target staging through a variable, never the production host", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name);
    assert.equal(text.includes(PRODUCTION_URL), false, `${name} must not hardcode the production URL`);
    assert.match(text, /HABITAT_CONTENT_BASE_URL: \$\{\{ vars\.HABITAT_CONTENT_BASE_URL \}\}/, `${name} must read the target from a repository variable`);
    assert.match(text, /Require a staging content target/, `${name} must fail closed when the target is missing or production`);
    assert.match(text, /refusing to run against the production host/, `${name} must refuse the production host explicitly`);
  }
});

test("the staging check runs before any content call and the credential is required", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name);
    const stagingCheck = text.indexOf("Require a staging content target");
    const credentialCheck = text.indexOf("Require the content API credential");
    const firstContentCall = text.indexOf("/content/jobs");
    assert.ok(stagingCheck >= 0 && credentialCheck >= 0, `${name} must check the target and the credential`);
    assert.ok(stagingCheck < firstContentCall, `${name} must verify the target before calling the content API`);
    assert.ok(credentialCheck < firstContentCall, `${name} must require the credential before calling the content API`);
  }
});

test("every content POST carries the owner credential", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name);
    const contentPosts = (text.match(/\/content\/jobs/g) || []).length;
    const authHeaders = (text.match(/authorization: Bearer \$\{\{ secrets\.HABITAT_CONTENT_API_TOKEN \}\}/g) || []).length;
    assert.ok(contentPosts > 0, `${name} should still call the content API for manual runs`);
    assert.ok(authHeaders >= contentPosts, `${name}: ${authHeaders} auth headers for ${contentPosts} content calls`);
  }
});

test("no push-triggered workflow writes to the content API", () => {
  const offenders = [];
  for (const name of readdirSync(WORKFLOW_DIR).filter(file => file.endsWith(".yml"))) {
    const text = read(name);
    if (!/^\s{2}push:/m.test(text)) continue;
    // A push may never create jobs or drive stages; a read-only status probe that asserts the guard
    // is allowed (habitat-live-smoke checks 401 without a credential).
    const writes = text.match(/curl[^\n]*-X POST[^\n]*\/content\//g) || [];
    if (writes.length) offenders.push(name);
  }
  assert.deepEqual(offenders, [], "these push-triggered workflows POST to the content API: " + offenders.join(", "));
});
