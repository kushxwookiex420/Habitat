import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = relative => readFileSync(path.join(ROOT, relative), "utf8");

test("M446: staging blueprint uses the runtime guard environment and staging database only", () => {
  const blueprint = read("render.staging.yaml");
  assert.match(blueprint, /- key: HABITAT_ENVIRONMENT\n\s+value: staging/);
  assert.match(blueprint, /- key: HABITAT_D1_DATABASE_ID\n\s+value: 0fdf1ac9-65a3-4e83-8042-f3fa52282068/);
  assert.equal(blueprint.includes("3a906029-bc64-4e2a-b648-163e34a2d502"), false, "staging blueprint must not contain the production database id");
  assert.match(blueprint, /branch: staging\/integration/);
  assert.match(blueprint, /autoDeploy: false/);
  assert.match(blueprint, /- key: NEXUS_RUNTIME_ENABLED\n\s+value: "false"/);
  assert.match(blueprint, /habitat-1-szzd/);
});

test("M446: scheduler activation checklist uses mounted control routes and owner device headers", () => {
  const checklist = read("docs/SCHEDULER_ACTIVATION_CHECKLIST.md");
  const controlRoutes = read("ax-control-routes.mjs");
  for (const route of ["/ax/command/control/scheduler", "/ax/command/control/stop", "/ax/command/control/pause", "/ax/command/control/resume"]) {
    assert.ok(controlRoutes.includes(route), "mounted route missing from ax-control-routes.mjs: " + route);
    assert.ok(checklist.includes(route), "checklist does not name mounted route: " + route);
  }
  assert.ok(controlRoutes.includes("/ax/command/cockpit"), "cockpit route missing from ax-control-routes.mjs");
  assert.ok(checklist.includes("/ax/command/cockpit"), "checklist does not name the cockpit read route");
  assert.equal(checklist.includes("/ax/command/scheduler/configure"), false, "checklist still names an unmounted scheduler route");
  assert.equal(checklist.includes("/ax/command/control\""), false, "checklist still names an unmounted control read route");
  assert.ok(checklist.includes("x-owner-device-id"), "owner device header is missing from consequential control examples");
  assert.ok(checklist.includes("x-owner-device-token"), "owner device token header is missing from consequential control examples");
});

test("M446: owner staging checklist retains the staging identity and production warning", () => {
  const checklist = read("docs/STAGING_OWNER_CHECKLIST.md");
  assert.ok(checklist.includes("HABITAT_ENVIRONMENT"));
  assert.ok(checklist.includes("HABITAT_D1_DATABASE_ID=0fdf1ac9-65a3-4e83-8042-f3fa52282068"));
  assert.ok(checklist.includes("https://habitat-staging-e3ie.onrender.com"));
  assert.ok(checklist.includes("habitat-1-szzd"));
});
