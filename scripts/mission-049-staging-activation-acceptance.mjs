#!/usr/bin/env node
/**
 * Mission 049: staging activation guard acceptance.
 *
 * Verifies the *permissions* around staging activation without activating anything. Every check is
 * either a static property of a committed workflow/script or a local, offline invocation of the
 * authorization gate. Nothing here dispatches a workflow, opens a network connection, applies a
 * migration, writes a D1 row, deploys or enables recurring execution.
 *
 * What is proven:
 *  - migration 0032 and the general staging migration can only be started by an owner dispatch with
 *    the exact confirmation phrase from staging/integration;
 *  - the gate refuses a non-owner, a wrong phrase, a malformed target and a target equal to production;
 *  - no boundary value is ever printed;
 *  - no workflow can apply SQL on a schedule, and every remaining push path is an explicit one-file
 *    owner request (or read-only verification);
 *  - the application does not run DDL or migrations at startup;
 *  - the staging scheduler workflows are owner-gated, staging-pinned and cannot reach production.
 *
 * Usage: node scripts/mission-049-staging-activation-acceptance.mjs
 */

import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CONFIRMATION, evaluateStagingGate } from "./staging-d1-0032-gate.mjs";

const ROOT = process.cwd();
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const NOW = () => new Date().toISOString();
const checks = [];
function push(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: ok ? undefined : detail });
}

async function workflow(name) {
  return readFile(path.join(WORKFLOWS, name), "utf8");
}

/** The trigger block, so a workflow body can never be mistaken for a trigger. */
function triggerBlock(text) {
  const match = /^on:\s*$([\s\S]*?)^permissions:/m.exec(text);
  return match ? "on:\n" + match[1] : "";
}

function hasTrigger(text, name) {
  return new RegExp("^\\s{0,4}" + name + ":", "m").test(triggerBlock(text));
}

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "a".repeat(32);

async function run() {
  // ── 1. Migration 0032 is owner-dispatched, confirmed and non-production ───────────────
  {
    const text = await workflow("staging-d1-0032-artifacts.yml");
    const triggers = triggerBlock(text);
    push("migration0032.manualDispatchOnly",
      hasTrigger(text, "workflow_dispatch") &&
      !hasTrigger(text, "push") && !hasTrigger(text, "schedule") && !hasTrigger(text, "pull_request"),
      { triggers });
    push("migration0032.exactConfirmation",
      /confirm:/.test(text) && /apply-0032-staging/.test(text) &&
      /scripts\/staging-d1-0032-gate\.mjs/.test(text),
      { hasGate: /staging-d1-0032-gate/.test(text) });
    push("migration0032.stagingBranchOnly",
      /if:\s*github\.ref == 'refs\/heads\/staging\/integration'/.test(text),
      { checked: "job ref condition" });
    push("migration0032.nonProductionIdentity",
      /HABITAT_STAGING_D1_DATABASE_ID/.test(text) && /HABITAT_D1_DATABASE_ID/.test(text) &&
      /productionIdDiffers == true/.test(text) &&
      /staging database id missing or equals production; refusing probe/.test(text),
      { checked: "identity, production difference and probe refusal" });
    push("migration0032.scopedTo0032",
      /STAGING_MIGRATE_FROM: "0032"/.test(text) && /STAGING_MIGRATE_EXPECT: "0032_ax_artifacts\.sql"/.test(text),
      { checked: "scope pinned to exactly 0032" });
  }

  // ── 2. The general migration is now manual-only too (regression for the push trigger) ──
  {
    const text = await workflow("staging-migrate.yml");
    push("migrationGeneral.manualDispatchOnly",
      hasTrigger(text, "workflow_dispatch") &&
      !hasTrigger(text, "push") && !hasTrigger(text, "schedule") && !hasTrigger(text, "pull_request") &&
      /apply-staging-migrations/.test(text),
      { triggers: triggerBlock(text) });
    push("migrationGeneral.ownerAndNonProduction",
      /only the repository owner may apply staging migrations/.test(text) &&
      /staging target is missing or equals production/.test(text),
      { checked: "owner and non-production guard" });
  }

  // ── 3. Authorization gate behaves correctly and leaks nothing ─────────────────────────
  {
    const base = { ACTOR: "kushxwookiex420", OWNER: "kushxwookiex420", CONFIRM: CONFIRMATION, TARGET: UUID_A, PRODUCTION: UUID_B, ACCOUNT, TOKEN: "super-secret-token-value" };
    const authorized = evaluateStagingGate(base);
    const nonOwner = evaluateStagingGate({ ...base, ACTOR: "someone-else" });
    const wrongPhrase = evaluateStagingGate({ ...base, CONFIRM: "apply-0032-staging " });
    const prefixPhrase = evaluateStagingGate({ ...base, CONFIRM: "apply" });
    const sameDatabase = evaluateStagingGate({ ...base, TARGET: UUID_B });
    const malformed = evaluateStagingGate({ ...base, TARGET: "not-a-uuid" });
    const noToken = evaluateStagingGate({ ...base, TOKEN: "" });

    push("gate.authorizedOwnerExecute",
      authorized.ok === true && authorized.execute === true && authorized.code === "authorized",
      { authorized });
    push("gate.nonOwnerRefused",
      nonOwner.ok === false && nonOwner.execute === false && nonOwner.code === "owner_dispatch_required",
      { nonOwner });
    push("gate.phraseMustBeExact",
      wrongPhrase.ok === true && wrongPhrase.execute === false && wrongPhrase.code === "confirmation_required" &&
      prefixPhrase.execute === false,
      { wrongPhrase, prefixPhrase });
    push("gate.productionRefused",
      sameDatabase.ok === false && sameDatabase.execute === false &&
      sameDatabase.reasons.includes("staging_target_equals_production"),
      { sameDatabase });
    push("gate.malformedTargetRefused",
      malformed.ok === false && malformed.reasons.includes("staging_database_id_missing_or_malformed"),
      { malformed });
    push("gate.missingCredentialRefused",
      noToken.ok === false && noToken.reasons.includes("d1_api_token_missing"),
      { noToken });

    // Run the real entry point with a secret in the environment and prove it is not printed.
    const secret = "token-must-never-appear-9f2c";
    const output = execFileSync(process.execPath, [path.join(ROOT, "scripts", "staging-d1-0032-gate.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, ...base, TOKEN: secret, GITHUB_OUTPUT: "" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    try {
      execFileSync(process.execPath, [path.join(ROOT, "scripts", "staging-d1-0032-gate.mjs")], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, ...base, TARGET: UUID_B, TOKEN: secret },
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      stderr = String(error.stderr || "");
    }
    push("gate.neverPrintsCredential",
      !output.includes(secret) && !stderr.includes(secret) && !output.includes(UUID_A) && !stderr.includes(secret),
      { leakedInStdout: output.includes(secret), leakedInStderr: stderr.includes(secret) });
  }

  // ── 4. No workflow can apply SQL on a schedule or on an ordinary push ────────────────
  {
    const names = (await readdir(WORKFLOWS)).filter((name) => name.endsWith(".yml"));
    const sqlWorkflows = [];
    const scheduled = [];
    const unscopedPush = [];
    for (const name of names) {
      const text = await workflow(name);
      const appliesSql = /staging-migrate\.mjs/.test(text) || /migrations\//.test(text) || /wrangler\s+d1\s+execute/.test(text);
      if (!appliesSql) continue;
      sqlWorkflows.push(name);
      if (hasTrigger(text, "schedule")) scheduled.push(name);
      if (hasTrigger(text, "push")) {
        const triggers = triggerBlock(text);
        const pathScoped = /^\s{4,}paths:/m.test(triggers);
        const requestFile = /\.request/.test(triggers);
        const readOnlyVerify = name === "d1-staging-verify.yml" &&
          /--mode "\$\{\{ inputs\.mode \|\| 'verify' \}\}"/.test(text);
        if (!pathScoped || !(requestFile || readOnlyVerify)) unscopedPush.push(name);
      }
    }
    push("workflows.noScheduledSql", scheduled.length === 0, { scheduled });
    push("workflows.pushPathsAreScopedRequests", unscopedPush.length === 0, { unscopedPush, sqlWorkflows });
  }

  // ── 5. Startup performs no DDL and never runs a migration ───────────────────────────
  {
    const server = await readFile(path.join(ROOT, "server.mjs"), "utf8");
    const ddl = /CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+INDEX/i.test(server);
    push("startup.noDdl", ddl === false, { serverHasDdl: ddl });

    const candidates = [];
    for (const name of await readdir(ROOT)) {
      if (!name.endsWith(".mjs") || name.startsWith(".")) continue;
      const text = await readFile(path.join(ROOT, name), "utf8").catch(() => "");
      if (/staging-migrate/.test(text) && !/^scripts\//.test(name)) candidates.push(name);
    }
    push("startup.noAutomaticMigration",
      candidates.length === 0 && !/staging-migrate/.test(server),
      { importers: candidates });
  }

  // ── 6. Staging scheduler workflows are owner-gated and staging-pinned ───────────────
  {
    const recurring = await workflow("staging-scheduler-recurring.yml");
    const health = await workflow("staging-scheduler-health.yml");
    push("scheduler.recurringOwnerGated",
      /vars\.HABITAT_STAGING_SCHEDULER_ENABLED/.test(recurring) &&
      /\$SCHEDULER_ENABLED" != "true"/.test(recurring) &&
      /CONFIRM:-\}" != "tick"/.test(recurring),
      { checked: "repository variable and exact manual confirmation" });
    push("scheduler.stagingOnlyTarget",
      /https:\/\/habitat-staging-e3ie\.onrender\.com/.test(recurring) &&
      !/NEXUS_RUNTIME_ENABLED:\s*["']?(true|1)/i.test(recurring) &&
      /production/.test(recurring),
      { checked: "staging host, production refusal, runtime flag untouched" });
    push("scheduler.databaseIsolationChecked",
      /HABITAT_STAGING_D1_DATABASE_ID/.test(recurring) && /HABITAT_D1_DATABASE_ID/.test(recurring) &&
      /!=\s*"\$\{prod,,\}"/.test(recurring),
      { checked: "staging database differs from production" });
    push("scheduler.healthIsGatedAndMonitored",
      /if:\s*vars\.HABITAT_STAGING_SCHEDULER_ENABLED == 'true'/.test(health) &&
      /ref: staging\/integration/.test(health) &&
      /SCHEDULER_MAX_AGE_MS/.test(health) && /SCHEDULER_SUCCESS_MAX_AGE_MS/.test(health),
      { checked: "owner gate, pinned checkout, staleness thresholds" });
  }

  const report = {
    at: NOW(),
    mission: "049",
    mode: "static workflow/script properties plus offline authorization-gate invocations",
    dispatched: false,
    migrated: false,
    deployed: false,
    recurringEnabled: false,
    networkCalls: false,
    liveD1: false,
    checks,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length
  };
  const evidenceDir = path.join(ROOT, ".scratch", "mission-049");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(path.join(evidenceDir, "activation-guards.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  for (const check of checks) {
    console.log((check.ok ? "ok   " : "FAIL ") + check.name + (check.ok ? "" : " — " + JSON.stringify(check.detail).slice(0, 400)));
  }
  console.log("\n" + report.passed + "/" + checks.length + " checks passed");
  if (report.failed > 0) process.exitCode = 1;
}

await run();
