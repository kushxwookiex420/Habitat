#!/usr/bin/env node
/**
 * Sign one recovery attestation with the owner key.
 *
 * The key is read from HABITAT_OWNER_ATTESTATION_KEY and never printed. The output is a short-lived,
 * single-use attestation for one exact statement; it is not a credential and cannot be reused after
 * the gateway consumes its nonce. Run this on the owner-controlled machine, not in CI.
 *
 *   node scripts/ax-recovery-sign.mjs --operation approve
 *   node scripts/ax-recovery-sign.mjs --operation apply --approval rcv_...
 */

import { pathToFileURL } from "node:url";
import { createOwnerAttestation, OWNER_ATTESTATION_KEY_ENV } from "../ax-owner-attestation.mjs";
import {
  approveStatement, applyStatement, attestationFields,
  RECOVERY_TASK_ID, RECOVERY_MISSION_ID, RECOVERY_COMMIT_SHA
} from "../ax-task-recovery.mjs";

export function buildRecoveryAttestation({ operation, approvalId = "", owner, taskId = RECOVERY_TASK_ID, missionId = RECOVERY_MISSION_ID, commit = RECOVERY_COMMIT_SHA } = {}) {
  if (!["approve", "apply"].includes(String(operation))) return { ok: false, code: "operation_required" };
  if (operation === "apply" && !approvalId) return { ok: false, code: "approval_id_required" };
  const statement = operation === "approve"
    ? approveStatement({ taskId, missionId, commit })
    : applyStatement({ taskId, missionId, commit, approvalId });
  const fields = attestationFields({ operation, taskId, missionId, commit, statement });
  const signed = owner.sign(fields);
  if (!signed.ok) return signed;
  return { ok: true, taskId, missionId, commit, operation, approvalId: approvalId || null, statement, attestation: signed.attestation };
}

function parseArgs(argv) {
  const args = { operation: "", approval: "" };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--operation") { args.operation = argv[index + 1] || ""; index += 1; }
    else if (argv[index] === "--approval") { args.approval = argv[index + 1] || ""; index += 1; }
  }
  return args;
}

async function main() {
  if (String(process.env.CI || "").trim()) {
    process.stderr.write(JSON.stringify({ ok: false, code: "refusing_to_sign_in_ci" }) + "\n");
    process.exitCode = 1;
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const owner = createOwnerAttestation({ secret: String(process.env[OWNER_ATTESTATION_KEY_ENV] || "").trim() });
  if (!owner.configured) {
    process.stderr.write(JSON.stringify({ ok: false, code: "owner_attestation_not_configured" }) + "\n");
    process.exitCode = 1;
    return;
  }
  const result = buildRecoveryAttestation({ operation: args.operation, approvalId: args.approval, owner });
  process.stdout.write(JSON.stringify(result) + "\n");
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({ ok: false, code: "unexpected_error" }) + "\n");
    process.exitCode = 1;
  });
}
