import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const recurring = readFileSync(new URL("../.github/workflows/staging-scheduler-recurring.yml", import.meta.url), "utf8");
const health = readFileSync(new URL("../.github/workflows/staging-scheduler-health.yml", import.meta.url), "utf8");

test("recurring scheduler remains owner-gated and staging-pinned", () => {
  assert.match(recurring, /schedule:\s*\n\s+- cron: "3,13,23,33,43,53 \* \* \* \*"/);
  assert.match(recurring, /SCHEDULER_ENABLED: \$\{\{ vars\.HABITAT_STAGING_SCHEDULER_ENABLED \}\}/);
  assert.match(recurring, /EVENT_ACTOR: \$\{\{ github\.actor \}\}/);
  assert.match(recurring, /REPOSITORY_OWNER: \$\{\{ github\.repository_owner \}\}/);
  assert.match(recurring, /EVENT_ACTOR,,.*REPOSITORY_OWNER,,/);
  assert.match(recurring, /Manual scheduler dispatch is restricted to the repository owner/);
  assert.match(recurring, /\$SCHEDULER_ENABLED" != "true"/);
  assert.match(recurring, /CONFIRM:-\}" != "tick"/);
  assert.match(recurring, /https:\/\/habitat-staging-e3ie\.onrender\.com/);
  assert.doesNotMatch(recurring, /habitat-1-szzd\.onrender\.com/);
  assert.match(recurring, /STAGING_DB: \$\{\{ vars\.HABITAT_STAGING_D1_DATABASE_ID \}\}/);
  assert.match(recurring, /PROD_DB: \$\{\{ vars\.HABITAT_D1_DATABASE_ID \}\}/);
  assert.match(recurring, /\[\[ "\$\{db,,\}" != "\$\{prod,,\}" \]\]/);
  assert.match(recurring, /\/ax\/command\/scheduler\/tick/);
  assert.match(recurring, /"acknowledgeOverrun":false/, "the scheduled tick never acknowledges an overrun");
  assert.doesNotMatch(recurring, /"acknowledgeOverrun":true/);
  assert.match(recurring, /No tick was sent\./, "a gated-off run says that no tick occurred");
  assert.match(recurring, /habitat_ax_scheduler_locks/, "migration 0033 fencing is checked before the tick");
  assert.doesNotMatch(recurring, /NEXUS_RUNTIME_ENABLED:\s*["']?(true|1)/i);
});

test("both scheduler schedules avoid round boundaries", () => {
  for (const text of [recurring, health]) {
    const match = text.match(/cron: "([^"]+)"/);
    assert.ok(match, "a schedule is required");
    for (const minute of match[1].split(" ")[0].split(",").map(Number)) {
      // Only the start of the hour is a documented high-load time; the other round boundaries are
      // avoided as a mitigation, not because GitHub documents them as peaks.
      assert.ok(![0, 15, 30, 45].includes(minute), "round boundary used: " + minute);
    }
  }
});

test("independent scheduler health is silent until the same owner gate is enabled", () => {
  assert.match(health, /workflow_run:\s*\n\s+workflows: \["Staging scheduler recurring tick"\]/);
  assert.match(health, /uses: actions\/checkout@v4\s+with:\s+ref: staging\/integration/);
  assert.match(health, /node scripts\/scheduler-health\.mjs/);
  assert.match(health, /if: vars\.HABITAT_STAGING_SCHEDULER_ENABLED == 'true'/);
  assert.match(health, /SCHEDULER_MAX_AGE_MS: "900000"/);
  assert.match(health, /SCHEDULER_SUCCESS_MAX_AGE_MS: "1500000"/);
});
