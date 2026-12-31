#!/usr/bin/env node
/**
 * Owner-side signing helper for a scheduler overrun acknowledgement.
 *
 * This is a local CLI, never a server endpoint. It reads a scheduler status JSON document, builds
 * the exact acknowledgement statement with the shared pure helper, signs it with the owner's existing
 * HMAC key (same environment variables as the server verifier), and prints only the public POST body
 * for `POST /ax/command/scheduler/overrun/acknowledge`:
 *
 *   node scripts/owner-ack-sign.mjs --status status.json --device-id android-... [--out body.json]
 *
 * The key is read only from HABITAT_OWNER_ATTESTATION_KEY or HABITAT_OWNER_ATTESTATION_KEYS. No key,
 * secret, token or MAC is logged; the MAC is part of the public attestation envelope by design.
 * The CLI never calls the network, never stores a key and never consumes a nonce. The server verifies
 * the signature and consumes the nonce once in D1; the bounded scheduler rechecks the bound proof.
 * `--out` writes atomically through a same-directory temporary file and enforces mode 0600 on both
 * new and existing target files.
 *
 * Exit codes: 0 signed; 1 status/not-applicable refusal; 2 usage, configuration or signing failure.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ownerVerifierFromEnv } from "../ax-owner-attestation.mjs";
import {
  ACK_TTL_MS,
  acknowledgementFields,
  acknowledgementStatement,
  factsFromStatus
} from "../ax-scheduler-overrun-ack.mjs";

const MAX_STATUS_BYTES = 1024 * 1024;
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

function fail(exitCode, code, error) {
  return { ok: false, exitCode, code, error: error || code };
}

function parseArguments(argv) {
  const parsed = { status: null, deviceId: null, out: null };
  const seen = new Set();
  const takeValue = (index, name) => {
    const value = argv[index + 1];
    if (value === undefined || String(value).startsWith("--")) {
      return { ok: false, code: "missing_argument_value", error: name + " requires a value." };
    }
    return { ok: true, value: String(value) };
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === "--status" || arg === "--device-id" || arg === "--out") {
      if (seen.has(arg)) return { ok: false, code: "duplicate_argument", error: arg + " was supplied more than once." };
      seen.add(arg);
      const next = takeValue(index, arg);
      if (!next.ok) return next;
      if (arg === "--status") parsed.status = next.value;
      if (arg === "--device-id") parsed.deviceId = next.value;
      if (arg === "--out") parsed.out = next.value;
      index += 1;
      continue;
    }
    // Deliberately do not echo an unknown argument: it may contain a pasted secret.
    return { ok: false, code: "unknown_argument", error: "Unknown argument. Use --status, --device-id and optional --out only." };
  }
  if (!parsed.status) return { ok: false, code: "status_required", error: "--status <path|-> is required." };
  if (!parsed.deviceId) return { ok: false, code: "device_id_required", error: "--device-id is required." };
  if (!DEVICE_ID_RE.test(parsed.deviceId)) {
    return { ok: false, code: "invalid_device_id", error: "--device-id must be 1-120 characters of letters, digits, dot, underscore, colon or hyphen." };
  }
  return { ok: true, ...parsed };
}

function readStatusText(pathValue, readStdin) {
  try {
    const text = pathValue === "-" ? String(readStdin() ?? "") : readFileSync(resolve(pathValue), "utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_STATUS_BYTES) {
      return { ok: false, code: "status_too_large", error: "The status document exceeds 1 MiB." };
    }
    return { ok: true, text };
  } catch {
    return { ok: false, code: "status_unreadable", error: "The status document could not be read." };
  }
}

/**
 * Write the body through a same-directory temporary file with mode 0600, then rename it over the
 * target. The rename is atomic on the same filesystem. Existing target files are replaced with a
 * new 0600 file, so a previous looser mode cannot survive. Temporary files are removed on error.
 */
function writeOutputFile(targetPath, content) {
  const directory = dirname(targetPath);
  const tempPath = join(
    directory,
    "." + basename(targetPath) + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp"
  );
  let fd = null;
  let tempExists = false;
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    tempExists = true;
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
      fd = null;
    }
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
    tempExists = false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    if (tempExists) {
      try { unlinkSync(tempPath); } catch {}
    }
  }
}

/**
 * Testable entry point. Returns the public body in `body` and never includes the key in its result.
 */
export function runOwnerAckSign({
  argv = process.argv.slice(2),
  env = process.env,
  now = () => Date.now(),
  readStdin = () => readFileSync(0, "utf8"),
  writeStdout = text => process.stdout.write(text),
  writeStderr = text => process.stderr.write(text)
} = {}) {
  const args = parseArguments(argv);
  if (!args.ok) {
    writeStderr("owner-ack-sign refused: " + args.code + "\n");
    return fail(2, args.code, args.error);
  }
  const statusDoc = readStatusText(args.status, readStdin);
  if (!statusDoc.ok) {
    writeStderr("owner-ack-sign refused: " + statusDoc.code + "\n");
    return fail(1, statusDoc.code, statusDoc.error);
  }
  let status;
  try {
    status = JSON.parse(statusDoc.text);
  } catch {
    writeStderr("owner-ack-sign refused: status_invalid_json\n");
    return fail(1, "status_invalid_json", "The status document is not valid JSON.");
  }
  const facts = factsFromStatus(status);
  if (!facts.ok) {
    writeStderr("owner-ack-sign refused: " + facts.code + "\n");
    return fail(1, facts.code, "The status document does not prove an over-budget scheduler run.");
  }
  if (facts.overrun !== true) {
    writeStderr("owner-ack-sign refused: overrun_ack_not_applicable\n");
    return fail(1, "overrun_ack_not_applicable", "The latest scheduler run is not over budget; no signature was made.");
  }

  let statement;
  try {
    statement = acknowledgementStatement({
      previousRunId: facts.previousRunId,
      previousStartedAt: facts.previousStartedAt,
      previousFinishedAt: facts.previousFinishedAt,
      maxTickDurationMs: facts.maxTickDurationMs,
      ownerDeviceId: args.deviceId
    });
  } catch {
    writeStderr("owner-ack-sign refused: scheduler_status_malformed\n");
    return fail(1, "scheduler_status_malformed", "The overrun facts are incomplete; no signature was made.");
  }

  const verifier = ownerVerifierFromEnv({ env, now, ttlMs: ACK_TTL_MS });
  if (!verifier || verifier.configured !== true) {
    writeStderr("owner-ack-sign refused: owner_attestation_not_configured\n");
    return fail(2, "owner_attestation_not_configured", "Owner signing key is not configured in the environment.");
  }
  const fields = acknowledgementFields({ previousRunId: facts.previousRunId, statement });
  const signed = verifier.sign(fields);
  if (!signed?.ok || !signed.attestation) {
    const code = String(signed?.code || "owner_sign_failed");
    writeStderr("owner-ack-sign refused: " + code + "\n");
    return fail(2, code, "The owner signature could not be made.");
  }
  // Self-check with the same key before printing: catches a malformed keyring or field mismatch
  // without spending any replay nonce. The server still performs the authoritative verification.
  const selfCheck = verifier.verify(fields, signed.attestation, { ttl: ACK_TTL_MS, consumeReplay: false });
  if (!selfCheck?.ok) {
    const code = String(selfCheck?.code || "owner_sign_self_check_failed");
    writeStderr("owner-ack-sign refused: " + code + "\n");
    return fail(2, code, "The signed attestation did not pass the local self-check.");
  }

  const body = { acknowledgeOverrun: true, attestation: signed.attestation };
  const serialized = JSON.stringify(body, null, 2) + "\n";
  if (args.out) {
    try {
      writeOutputFile(resolve(args.out), serialized);
    } catch {
      writeStderr("owner-ack-sign refused: output_unwritable\n");
      return fail(2, "output_unwritable", "The output file could not be written.");
    }
  }
  writeStdout(serialized);
  const issuedMs = Date.parse(signed.attestation.issuedAt);
  const expiresAt = new Date(issuedMs + ACK_TTL_MS).toISOString();
  writeStderr(
    "Signed overrun acknowledgement for run " + facts.previousRunId + " (" + facts.durationMs + "ms > " +
    facts.maxTickDurationMs + "ms), device " + args.deviceId + ", expires " + expiresAt + ".\n" +
    "POST the JSON body to /ax/command/scheduler/overrun/acknowledge with the paired owner device headers. No nonce was consumed.\n"
  );
  return { ok: true, exitCode: 0, code: null, body, expiresAt };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const result = runOwnerAckSign();
  if (!result.ok && result.error) process.stderr.write(result.error + "\n");
  process.exitCode = result.ok ? 0 : result.exitCode;
}
