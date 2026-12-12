import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIRMATION, evaluateStagingGate } from "../scripts/staging-d1-0032-gate.mjs";

const STAGING = "11111111-1111-4111-8111-111111111111";
const PRODUCTION = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "a".repeat(32);
const GATE = fileURLToPath(new URL("../scripts/staging-d1-0032-gate.mjs", import.meta.url));

function env(overrides = {}) {
  return {
    CONFIRM: CONFIRMATION,
    ACTOR: "kushxwookiex420",
    OWNER: "kushxwookiex420",
    TARGET: STAGING,
    PRODUCTION,
    ACCOUNT,
    TOKEN: "test-token-not-a-credential",
    ...overrides
  };
}

test("an exact owner confirmation and a distinct staging target authorize the gate", () => {
  const result = evaluateStagingGate(env());
  assert.deepEqual(result, { ok: true, execute: true, code: "authorized", reasons: [] });
});

test("only the repository owner may dispatch the migration", () => {
  for (const overrides of [{ ACTOR: "someone-else" }, { ACTOR: "" }, { OWNER: "" }]) {
    const result = evaluateStagingGate(env(overrides));
    assert.equal(result.ok, false);
    assert.equal(result.execute, false);
    assert.equal(result.code, "owner_dispatch_required");
  }
});

test("a missing or wrong confirmation performs no database work", () => {
  for (const confirm of ["", "apply-0032", "apply-0032-staging ", "APPLY-0032-STAGING"]) {
    const result = evaluateStagingGate(env({ CONFIRM: confirm }));
    assert.equal(result.ok, true);
    assert.equal(result.execute, false);
    assert.equal(result.code, "confirmation_required");
  }
});

test("the production database identity is always rejected", () => {
  const same = evaluateStagingGate(env({ TARGET: PRODUCTION }));
  assert.equal(same.ok, false);
  assert.equal(same.execute, false);
  assert.equal(same.code, "staging_target_equals_production");
  assert.ok(same.reasons.includes("staging_target_equals_production"));

  const casing = evaluateStagingGate(env({ TARGET: STAGING.toUpperCase(), PRODUCTION: STAGING.toUpperCase() }));
  assert.equal(casing.ok, false);
  assert.ok(casing.reasons.includes("staging_target_equals_production"));
});

test("missing or malformed identity and credentials fail closed", () => {
  const cases = [
    [{ TARGET: "" }, "staging_database_id_missing_or_malformed"],
    [{ PRODUCTION: "not-a-uuid" }, "production_database_id_missing_or_malformed"],
    [{ ACCOUNT: "short" }, "cloudflare_account_id_missing_or_malformed"],
    [{ TOKEN: "" }, "d1_api_token_missing"]
  ];
  for (const [overrides, code] of cases) {
    const result = evaluateStagingGate(env(overrides));
    assert.equal(result.ok, false, code);
    assert.equal(result.execute, false, code);
    assert.equal(result.code, code);
  }
});

test("the gate script emits only execute=false and never prints identity or credentials", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "habitat-gate-"));
  const output = path.join(dir, "github-output");
  const secret = "do-not-print-this-token";
  try {
    const wrong = spawnSync(process.execPath, [GATE], {
      env: { ...env({ CONFIRM: "wrong", TOKEN: secret }), GITHUB_OUTPUT: output },
      encoding: "utf8"
    });
    assert.equal(wrong.status, 0);
    assert.match(readFileSync(output, "utf8"), /^execute=false$/m);
    assert.doesNotMatch(wrong.stdout + wrong.stderr, new RegExp(secret));
    assert.doesNotMatch(wrong.stdout + wrong.stderr, new RegExp(STAGING));

    const refused = spawnSync(process.execPath, [GATE], {
      env: { ...env({ TARGET: PRODUCTION, TOKEN: secret }), GITHUB_OUTPUT: output },
      encoding: "utf8"
    });
    assert.equal(refused.status, 1);
    assert.match(readFileSync(output, "utf8"), /^execute=false$/m);
    assert.match(refused.stderr, /staging_target_equals_production/);
    assert.doesNotMatch(refused.stdout + refused.stderr, new RegExp(secret));
    assert.doesNotMatch(refused.stdout + refused.stderr, new RegExp(PRODUCTION));

    const accepted = spawnSync(process.execPath, [GATE], {
      env: { ...env(), GITHUB_OUTPUT: output },
      encoding: "utf8"
    });
    assert.equal(accepted.status, 0);
    assert.match(readFileSync(output, "utf8"), /^execute=true$/m);
    assert.doesNotMatch(accepted.stdout + accepted.stderr, new RegExp(secret));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate module contains no network or D1 client path", () => {
  const source = readFileSync(GATE, "utf8");
  assert.doesNotMatch(source, /fetch\s*\(/);
  assert.doesNotMatch(source, /https?:\/\//);
  assert.doesNotMatch(source, /d1\/database/);
  assert.doesNotMatch(source, /cloudflare\.com/);
});
