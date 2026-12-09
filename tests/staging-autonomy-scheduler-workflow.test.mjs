import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const workflow = await readFile(new URL("../.github/workflows/habitat-staging-autonomy-scheduler.yml", import.meta.url), "utf8");

test("recurring scheduler stays explicitly gated and avoids runner allocation while disabled", () => {
  assert.match(workflow, /schedule:\s*\n\s+- cron:/);
  assert.match(workflow, /if: \$\{\{ github\.event_name != 'schedule' \|\| vars\.HABITAT_STAGING_AUTONOMY_TICK_ENABLED == 'true' \}\}/);
  assert.match(workflow, /ENABLED: \$\{\{ vars\.HABITAT_STAGING_AUTONOMY_TICK_ENABLED \}\}/);
  assert.match(workflow, /if \[\[ "\$ENABLED" != "true" \]\]/);
  assert.match(workflow, /Recurring staging scheduler remains disabled by owner gate/);
});

test("manual dispatch requires exact confirmation and the same disabled-by-default gate", () => {
  assert.match(workflow, /CONFIRM: \$\{\{ inputs\.confirm \}\}/);
  assert.match(workflow, /\$CONFIRM" != "STAGING_TICK" \|\| "\$ENABLED" != "true"/);
  assert.match(workflow, /No tick sent: require confirm=STAGING_TICK/);
});

test("scheduler calls remain pinned to staging and serialize one bounded tick", () => {
  assert.match(workflow, /BASE="https:\/\/habitat-staging-e3ie\.onrender\.com"/);
  assert.match(workflow, /group: habitat-staging-autonomy-scheduler/);
  assert.match(workflow, /timeout-minutes: 4/);
  assert.match(workflow, /Send exactly one bounded staging scheduler tick/);
  assert.doesNotMatch(workflow, /habitat-1-szzd\.onrender\.com/);
  assert.doesNotMatch(workflow, /migrations?:|deploys?:/i);
});
