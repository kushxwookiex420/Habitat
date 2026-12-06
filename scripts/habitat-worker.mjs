#!/usr/bin/env node
/**
 * Live worker entry point for the scheduled GitHub Actions job.
 *
 * It talks to the deployed Habitat gateway over HTTPS only. It never runs a shell and never reads
 * task text as authority: the kind is matched against SUPPORTED_KINDS and anything else is blocked.
 *
 * NOTE: this path has not been executed against a deployment. The in-process worker in
 * ax-task-worker.mjs is the tested implementation; this file is the transport adapter, and the
 * workflow it powers fails closed until the owner provides the staging base URL and a
 * tasks:write token.
 */
const BASE = process.env.HABITAT_BASE_URL;
const TOKEN = process.env.HABITAT_WORKER_TOKEN;
const WORKER_ID = process.env.WORKER_ID || "worker-unidentified";
const REPO = process.env.HABITAT_GITHUB_REPO || "";

if (!BASE || !TOKEN) {
  console.error("configuration incomplete: HABITAT_BASE_URL and HABITAT_WORKER_TOKEN are required");
  process.exit(1);
}
if (!/^https:\/\//.test(BASE)) {
  console.error("configuration invalid: HABITAT_BASE_URL must be https");
  process.exit(1);
}

const call = async (path, body) => {
  const response = await fetch(BASE.replace(/\/$/, "") + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN, "x-ax-nonce": crypto.randomUUID(), "x-ax-timestamp": new Date().toISOString() },
    body: JSON.stringify(body || {})
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!response.ok) throw new Error("gateway " + response.status + " on " + path);
  return parsed || {};
};

const main = async () => {
  const claim = await call("/ax/v1/tasks/claim-next", { owner: WORKER_ID });
  if (!claim || !claim.taskId) { console.log(JSON.stringify({ status: "idle", code: claim && claim.code })); return; }
  const taskId = claim.taskId;
  const progress = (note) => call("/ax/v1/tasks/" + encodeURIComponent(taskId) + "/progress", { owner: WORKER_ID, note });
  const finish = (state, evidence) => call("/ax/v1/tasks/" + encodeURIComponent(taskId) + "/complete", { owner: WORKER_ID, state, evidence });

  const text = String(claim.directive || claim.task && claim.task.directive || "");
  const [kind, args] = text.replace(/^\/habitat-task\s*/i, "").trim().split(/\s+/);

  if (kind === "ci.status") {
    await progress("handler ci.status started");
    const response = await fetch("https://api.github.com/repos/" + REPO + "/actions/runs?head_sha=" + encodeURIComponent(args || "") + "&per_page=10", {
      headers: { accept: "application/vnd.github+json", "user-agent": "habitat-worker" }
    });
    const body = await response.json();
    const runs = (body.workflow_runs || []).filter((run) => String(run.head_sha).toLowerCase().startsWith(String(args || "").toLowerCase()));
    if (!runs.length) { await finish("failed", "ci.status: no runs matched " + (args || "(none)")); return; }
    const evidence = "ci.status " + args + ": " + runs.map((run) => run.name + "=" + (run.conclusion || run.status)).join(", ");
    await finish("completed", evidence);
    console.log(JSON.stringify({ status: "completed", taskId, evidence }));
    return;
  }

  // Everything else needs the SQL-side ledger or an agent runtime; block it honestly.
  await progress("unsupported task kind: " + (kind || "(none)"));
  console.log(JSON.stringify({ status: "blocked", taskId, kind: kind || null }));
};

main().catch((error) => { console.error("worker failed: " + String(error && error.message || error)); process.exit(1); });
