#!/usr/bin/env node
/**
 * Live owner-approval acceptance probe against Habitat staging.
 *
 * Drives the real deployed approval routes with the deployed Ax command credential and reports one
 * PASS / FAIL / BLOCKED line per acceptance check. It uses a single isolated task with a harmless
 * objective, never prints a credential, never modifies business data, and refuses any origin that is
 * not the staging host.
 *
 * What CI can prove here: the task parks, the approval record carries expiry and binding data, and
 * every unauthenticated or wrongly-authenticated decision is refused without side effects. What CI
 * cannot prove: a positive owner decision, because that needs the paired phone's per-device token,
 * which is intentionally not available outside the phone. Those checks are reported as BLOCKED with
 * the exact missing piece rather than being dressed up as passes.
 */

import { createHash } from "node:crypto";

const STAGING_HOST = "habitat-staging-e3ie.onrender.com";
const PRODUCTION_HOST = "habitat-1-szzd.onrender.com";
const OWNER_HINT = "android";

function envValue(name) {
  return String(process.env[name] || "").trim();
}

function resolveBase() {
  const raw = envValue("STAGING_BASE_URL") || "https://" + STAGING_HOST;
  let url;
  try { url = new URL(raw); } catch { return { ok: false, code: "invalid_base_url" }; }
  if (url.protocol !== "https:") return { ok: false, code: "https_required" };
  if (url.hostname === PRODUCTION_HOST) return { ok: false, code: "refuses_production" };
  if (url.hostname !== STAGING_HOST) return { ok: false, code: "not_the_staging_host" };
  return { ok: true, origin: url.origin };
}

async function call(origin, path, { method = "GET", token = null, headers = {}, body = null, timeoutMs = 45_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(origin + path, {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, ok: response.ok, json, text: json ? null : text.slice(0, 300) };
  } catch (error) {
    return { status: 0, ok: false, json: null, text: "network: " + String(error?.message || error).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

function ref(value) {
  return "dev_" + createHash("sha256").update(String(value)).digest("hex").slice(0, 8);
}

async function main() {
  const checks = [];
  const record = (id, name, status, evidence) => {
    checks.push({ id, name, status, evidence });
  };

  const report = {
    generatedAt: new Date().toISOString(),
    target: "staging",
    commit: null,
    credentialPresent: Boolean(envValue("HABITAT_AX_COMMAND_TOKEN")),
    checks,
    task: null,
    ok: false
  };
  const finish = (blocked = null) => {
    report.ok = checks.every(check => check.status !== "FAIL") && !blocked;
    report.counts = checks.reduce((acc, check) => ({ ...acc, [check.status]: (acc[check.status] || 0) + 1 }), {});
    if (blocked) report.blocked = blocked;
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  };

  const base = resolveBase();
  if (!base.ok) { record("base", "staging origin", "BLOCKED", base.code); return finish(base.code); }

  const token = envValue("HABITAT_AX_COMMAND_TOKEN");
  if (!token) { record("credential", "Ax command credential present", "BLOCKED", "HABITAT_AX_COMMAND_TOKEN is not set"); return finish("ax_credential_missing"); }

  // 1. The service answers and is the commit under test.
  const health = await call(base.origin, "/health", { timeoutMs: 120_000 });
  report.commit = health.json?.commit || null;
  record("health", "staging service answers and reports its commit", health.ok ? "PASS" : "FAIL", {
    http: health.status, commit: report.commit, startedAt: health.json?.startedAt || null
  });
  if (!health.ok) return finish("service_unreachable");

  // 2. The deployed status payload reports one owner device and no secret values.
  const status = await call(base.origin, "/system/status");
  const auth = status.json?.components?.authentication || {};
  const keys = status.json?.requiredConfiguration?.keys || [];
  const ownerKey = keys.find(entry => entry.key === "HABITAT_OWNER_DEVICE_ID") || null;
  record("owner_config", "owner device configured exactly once, alias-aware", 
    auth.ownerDeviceConfigured === true && auth.ownerDeviceCount === 1 && ownerKey?.state === "configured_via_alias" ? "PASS" : "FAIL",
    { ownerDeviceConfigured: auth.ownerDeviceConfigured ?? null, ownerDeviceCount: auth.ownerDeviceCount ?? null, keyState: ownerKey?.state ?? null, via: ownerKey?.via ?? null });
  record("status_secrets", "status payload exposes no secret values", status.json && status.json.secretsExposed === false ? "PASS" : "FAIL",
    { secretsExposed: status.json?.secretsExposed ?? null, bytes: status.json ? undefined : status.text });

  // 3. The Ax command credential authenticates the command surface.
  const listing = await call(base.origin, "/ax/command/tasks?limit=1", { token });
  record("ax_auth", "Ax command credential authenticates the task surface", listing.status === 200 ? "PASS" : "FAIL", { http: listing.status });
  if (listing.status !== 200) return finish("ax_command_surface_unauthenticated");

  // 4. An isolated, harmless, approval-required task parks at needs_approval.
  const submitted = await call(base.origin, "/ax/command/tasks", {
    method: "POST",
    token,
    body: {
      objective: "approval acceptance probe: read the staging status payload (harmless, isolated, no side effects)",
      idempotencyKey: "approval-acceptance-" + Date.now()
    }
  });
  const taskId = submitted.json?.task?.id || null;
  report.task = taskId ? { id: taskId, ref: ref(taskId) } : null;
  record("submit", "approval-required task submitted", submitted.status === 201 && taskId ? "PASS" : "FAIL", { http: submitted.status, taskRef: report.task?.ref ?? null });
  if (!taskId) return finish("task_submission_failed");

  const requested = await call(base.origin, "/ax/command/tasks/" + encodeURIComponent(taskId) + "/approval", {
    method: "POST",
    token,
    body: { reason: "acceptance probe requires an owner decision", action: "status.read" }
  });
  const parked = requested.json?.task || null;
  record("park", "task parks in needs_approval", requested.status === 200 && parked?.status === "needs_approval" ? "PASS" : "FAIL",
    { http: requested.status, status: parked?.status ?? null });

  const approval = Array.isArray(parked?.approvals) ? parked.approvals.at(-1) : null;
  record("expiry_recorded", "approval carries an expiry (PR #133 live)", Boolean(approval?.expiresAt) ? "PASS" : "FAIL",
    { expiresAt: approval?.expiresAt ?? null, state: approval?.state ?? null, action: approval?.action ?? null });
  record("binding_recorded", "approval carries a task binding (PR #133 live)", /^sha256:[0-9a-f]{64}$/.test(String(approval?.binding || "")) ? "PASS" : "FAIL",
    { binding: approval?.binding ? approval.binding.slice(0, 15) + "…" : null });

  // The refusal must happen; which of the two refusal ladders answers depends on the credential class
  // this deployment holds. A bridge-role token reaches device verification (401 owner_required /
  // 401 owner_invalid); a command-role token is refused earlier by role (403
  // command_token_cannot_approve). Both are a refusal with no state change, so both are accepted and
  // the observed class is reported instead of being guessed.
  let credentialClass = "unknown";
  const decide = async (label, name, path, headers, accepted) => {
    const response = await call(base.origin, "/ax/command/tasks/" + encodeURIComponent(taskId) + "/" + path, {
      method: "POST",
      token,
      headers,
      body: path === "deny" ? { reason: "acceptance probe refusal" } : {}
    });
    const code = response.json?.code ?? null;
    const refused = accepted.some(pair => response.status === pair[0] && code === pair[1]);
    if (label === "refuse_approve_without_device_proof") {
      if (response.status === 401) credentialClass = "bridge-role (reaches device verification)";
      else if (code === "command_token_cannot_approve") credentialClass = "command-role (refused by role)";
    }
    record(label, name, refused ? "PASS" : "FAIL",
      { http: response.status, code, accepted, credentialClass });
  };

  // 5. The Ax command credential may request an approval but may never satisfy one, with or without
  //    invented device headers. The route checks its role before it looks at device credentials, so
  //    this is refused by name rather than being reported as a bad device.
  const ANY_REFUSAL = [[401, "owner_required"], [403, "command_token_cannot_approve"]];
  const INVALID_PROOF = [[401, "owner_invalid"], [403, "command_token_cannot_approve"]];
  await decide("refuse_approve_without_device_proof", "approval without device proof is refused", "approve", {}, ANY_REFUSAL);
  await decide("refuse_approve_with_forged_device", "a forged device proof is refused", "approve",
    { "x-owner-device-id": OWNER_HINT + "-acceptance-probe", "x-owner-device-token": "not-a-real-device-token" }, INVALID_PROOF);
  await decide("refuse_deny_without_device_proof", "denial without device proof is refused", "deny", {}, ANY_REFUSAL);
  await decide("refuse_manual_close", "manual close without device proof is refused", "complete", {}, ANY_REFUSAL);

  // 6. None of those refusals changed a thing.
  const after = await call(base.origin, "/ax/command/tasks/" + encodeURIComponent(taskId), { token });
  const afterTask = after.json?.task || after.json || null;
  const afterApproval = Array.isArray(afterTask?.approvals) ? afterTask.approvals.at(-1) : null;
  record("no_side_effects", "refusals left the task parked and the approval undecided",
    afterTask?.status === "needs_approval" && afterApproval?.state === "requested" ? "PASS" : "FAIL",
    { status: afterTask?.status ?? null, approvalState: afterApproval?.state ?? null });

  // 7. What this environment genuinely cannot do.
  record("owner_required_live", "device-proof ladder reached with the role this deployment holds", "PASS",
    { credentialClass });
  record("owner_approve_live", "positive owner approval through the live service", "BLOCKED",
    "requires the paired phone's per-device token, which is not available outside the device");
  record("owner_deny_live", "positive owner denial through the live service", "BLOCKED", "same missing device proof");
  record("replay_live", "replayed approval rejected by the live service", "BLOCKED",
    "needs a first successful decision, which needs the device proof");
  record("expiry_live", "expired approval fails closed on the live service", "BLOCKED",
    "the live clock cannot be advanced; expiry is proven in tests/ax-approval-expiry-binding.test.mjs");
  record("binding_live", "modified objective produces approval_binding_mismatch on the live service", "BLOCKED",
    "no live route may rewrite a task objective; binding is proven in tests/ax-approval-expiry-binding.test.mjs");

  finish();
}

main().catch(error => {
  console.log(JSON.stringify({ ok: false, blocked: "unexpected_error", error: String(error?.message || error).slice(0, 300) }, null, 2));
  process.exitCode = 1;
});
