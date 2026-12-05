import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const WORKFLOW_DIR = new URL("../.github/workflows/", import.meta.url);
const ARTIFACT_WORKFLOWS = ["artifact_001.yml", "artifact_002.yml", "artifact_003.yml"];

function read(name) {
  return readFileSync(new URL(name, WORKFLOW_DIR), "utf8");
}

test("the artifact workflows no longer start on a push", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name).replace(/\r\n/g, "\n");
    // A top-level `push:` key is exactly two spaces of indentation under `on:`.
    assert.equal(/^\s{2}push:/m.test(text), false, `${name} must not have a push trigger`);
    assert.match(text, /workflow_dispatch:/, `${name} must stay manually runnable`);
  }
});

test("the artifact workflows send the content credential on every content POST", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name);
    assert.match(text, /secrets\.HABITAT_CONTENT_API_TOKEN/, `${name} must use the content credential`);
    const contentPosts = (text.match(/onrender\.com\/content\/jobs/g) || []).length;
    const authHeaders = (text.match(/authorization: Bearer \$\{\{ secrets\.HABITAT_CONTENT_API_TOKEN \}\}/g) || []).length;
    assert.ok(contentPosts > 0, `${name} should still call the content API for manual runs`);
    assert.ok(authHeaders >= contentPosts, `${name}: ${authHeaders} auth headers for ${contentPosts} content calls`);
  }
});

test("no workflow triggers production content work from a push to main", () => {
  const offenders = [];
  for (const name of readdirSync(WORKFLOW_DIR).filter(file => file.endsWith(".yml"))) {
    const text = read(name).replace(/\r\n/g, "\n");
    if (!/^\s{2}push:/m.test(text)) continue;
    if (!/onrender\.com\/content\//.test(text)) continue;
    offenders.push(name);
  }
  assert.deepEqual(offenders, [], "these workflows push-trigger production content calls: " + offenders.join(", "));
});

test("the content credential is required before any production content step", () => {
  for (const name of ARTIFACT_WORKFLOWS) {
    const text = read(name);
    const precondition = text.indexOf("Require the content API credential");
    const firstContentCall = text.indexOf("onrender.com/content/");
    assert.ok(precondition >= 0, `${name} must check for the credential`);
    assert.ok(precondition < firstContentCall, `${name} must require the credential before calling the content API`);
  }
});
