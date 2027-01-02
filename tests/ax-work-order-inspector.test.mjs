import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubInspector } from "../ax-work-order.mjs";

/**
 * The inspector is the independent half of verification, so it must be exercised without the network: a fake
 * fetch proves what it reads, that it only reads, and that it reports facts instead of throwing on a missing
 * commit. A 404 here has to become `commitExists: false`, because that is what makes a fabricated claim fail.
 */
const REPO = "kushxwookiex420/Habitat";
const SHA = "c".repeat(40);

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers });
    // Branch names arrive percent-encoded (`nexus%2Fdemo`); decode so the fake routes match what it asks.
    const path = decodeURIComponent(new URL(url).pathname);
    const hit = routes[path];
    if (!hit) return { ok: false, status: 404, async json() { return { message: "Not Found" }; } };
    return { ok: true, status: 200, async json() { return hit; } };
  };
  return { fetchImpl, calls };
}

const TOKEN = "ghp_" + "x".repeat(30);

test("the inspector reads only, and returns facts instead of trusting a claim", async () => {
  const { fetchImpl, calls } = fakeFetch({
    ["/repos/" + REPO + "/commits/" + SHA]: {
      sha: SHA,
      files: [{ filename: "docs/EVIDENCE.md", patch: "+ a harmless line" }]
    },
    ["/repos/" + REPO + "/git/ref/heads/nexus/ms002-demo"]: { object: { sha: SHA } },
    ["/repos/" + REPO + "/pulls/143"]: {
      number: 143,
      draft: true,
      head: { sha: SHA },
      base: { ref: "staging/integration" }
    },
    ["/repos/" + REPO + "/commits/" + SHA + "/check-runs"]: {
      check_runs: [{ name: "Habitat Build Test", status: "completed", conclusion: "success" }]
    }
  });
  const inspector = createGitHubInspector({ repo: REPO, token: TOKEN, fetchImpl });
  const facts = await inspector.inspect({
    branch: "nexus/ms002-demo",
    commitSha: SHA,
    prUrl: "https://github.com/" + REPO + "/pull/143",
    baseBranch: "staging/integration"
  });

  assert.equal(facts.commitExists, true);
  assert.equal(facts.commitSha, SHA);
  assert.equal(facts.branchHeadSha, SHA);
  assert.equal(facts.prExists, true);
  assert.equal(facts.prNumber, 143);
  assert.equal(facts.prDraft, true);
  assert.equal(facts.prBase, "staging/integration");
  assert.deepEqual(facts.changedPaths, ["docs/EVIDENCE.md"]);
  assert.equal(facts.ciConclusion, "success");
  assert.equal(facts.touchesProduction, false);
  assert.deepEqual(facts.secretFindings, []);

  assert.ok(calls.length >= 4);
  assert.ok(calls.every((call) => call.method === "GET"), "an inspector must never write");
  assert.ok(calls.every((call) => call.url.startsWith("https://api.github.com/")));
  assert.ok(calls.every((call) => call.headers.Authorization === "Bearer " + TOKEN));
});

test("a missing commit is a fact, not an exception", async () => {
  const { fetchImpl } = fakeFetch({});
  const inspector = createGitHubInspector({ repo: REPO, token: TOKEN, fetchImpl });
  const facts = await inspector.inspect({ branch: "nexus/none", commitSha: "d".repeat(40), prUrl: null, baseBranch: "staging/integration" });
  assert.equal(facts.commitExists, false);
  assert.equal(facts.commitSha, null);
  assert.equal(facts.prExists, false);
  assert.equal(facts.ciConclusion, "unknown");
});

test("a diff containing a credential is flagged, and production paths are noticed", async () => {
  const { fetchImpl } = fakeFetch({
    ["/repos/" + REPO + "/commits/" + SHA]: {
      sha: SHA,
      files: [
        { filename: "docs/LEAK.md", patch: "+ token = ghp_" + "a".repeat(36) },
        { filename: "render.yaml", patch: "+ service: production" }
      ]
    },
    ["/repos/" + REPO + "/git/ref/heads/nexus/x"]: { object: { sha: SHA } },
    ["/repos/" + REPO + "/commits/" + SHA + "/check-runs"]: { check_runs: [] }
  });
  const inspector = createGitHubInspector({ repo: REPO, token: TOKEN, fetchImpl });
  const facts = await inspector.inspect({ branch: "nexus/x", commitSha: SHA, prUrl: null, baseBranch: "staging/integration" });
  assert.deepEqual(facts.secretFindings, ["docs/LEAK.md"]);
  assert.equal(facts.touchesProduction, true);
  assert.equal(facts.ciConclusion, "none", "no check runs is reported as none, not success");
});

test("a failing check run is reported as failure, never as success", async () => {
  const { fetchImpl } = fakeFetch({
    ["/repos/" + REPO + "/commits/" + SHA]: { sha: SHA, files: [{ filename: "docs/a.md", patch: "+x" }] },
    ["/repos/" + REPO + "/git/ref/heads/nexus/y"]: { object: { sha: SHA } },
    ["/repos/" + REPO + "/commits/" + SHA + "/check-runs"]: {
      check_runs: [{ name: "Habitat Build Test", status: "completed", conclusion: "failure" }]
    }
  });
  const inspector = createGitHubInspector({ repo: REPO, token: TOKEN, fetchImpl });
  const facts = await inspector.inspect({ branch: "nexus/y", commitSha: SHA, prUrl: null, baseBranch: "staging/integration" });
  assert.equal(facts.ciConclusion, "failure");
});

test("an inspector refuses to exist without a token or a repo", () => {
  assert.throws(() => createGitHubInspector({ repo: REPO, token: "" }), /token/);
  assert.throws(() => createGitHubInspector({ repo: "not-a-repo", token: "x" }), /owner\/repo/);
});
