import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveAgentWorkerConfig } from "../scripts/habitat-agent-worker.mjs";

const WORKFLOW = readFileSync(
  new URL("../.github/workflows/habitat-agent-worker.yml", import.meta.url),
  "utf8"
);

test("the workflow never hardcodes provider execution on", () => {
  assert.equal(
    /HABITAT_PROVIDER_EXECUTION_ENABLED:\s*["']true["']/.test(WORKFLOW),
    false,
    "the activation flag must not be a literal true in the workflow"
  );
});

test("the workflow reads the owner variable with a false default", () => {
  assert.match(
    WORKFLOW,
    /HABITAT_PROVIDER_EXECUTION_ENABLED:\s*\$\{\{\s*vars\.HABITAT_PROVIDER_EXECUTION_ENABLED\s*\|\|\s*'false'\s*\}\}/
  );
});

test("the worker job is gated on the owner variable for every trigger", () => {
  const job = WORKFLOW.match(/jobs:\s*\n\s*worker:\s*\n\s*if:\s*(.+)/);
  assert.ok(job, "the worker job must carry an explicit if condition");
  assert.match(job[1], /vars\.HABITAT_PROVIDER_EXECUTION_ENABLED\s*==\s*'true'/);
});

test("missing activation refuses before a provider is built", () => {
  const config = resolveAgentWorkerConfig({});
  assert.equal(config.ok, false);
  assert.equal(config.code, "agent_worker_configuration_incomplete");
  assert.ok(config.missing.includes("HABITAT_PROVIDER_EXECUTION_ENABLED=true"));
});

test("false activation refuses", () => {
  const config = resolveAgentWorkerConfig({ HABITAT_PROVIDER_EXECUTION_ENABLED: "false" });
  assert.equal(config.ok, false);
  assert.equal(config.code, "agent_worker_configuration_incomplete");
  assert.ok(config.missing.includes("HABITAT_PROVIDER_EXECUTION_ENABLED=true"));
});

test("true activation is necessary but not sufficient", () => {
  const config = resolveAgentWorkerConfig({ HABITAT_PROVIDER_EXECUTION_ENABLED: "true" });
  assert.equal(config.ok, false);
  assert.equal(config.code, "agent_worker_configuration_incomplete");
  assert.equal(config.missing.includes("HABITAT_PROVIDER_EXECUTION_ENABLED=true"), false);
  assert.ok(config.missing.includes("HABITAT_WORKER_TOKEN"));
  assert.ok(config.missing.includes("HABITAT_AGENT_PROVIDER"));
});

test("an enabled flag still refuses when the provider credential is absent", () => {
  const config = resolveAgentWorkerConfig({
    HABITAT_PROVIDER_EXECUTION_ENABLED: "true",
    HABITAT_AGENT_PROVIDER: "openhands"
  });
  assert.equal(config.ok, false);
  assert.equal(config.code, "agent_worker_configuration_incomplete");
  assert.ok(config.missing.includes("HABITAT_OPENHANDS_BASE_URL"));
  assert.ok(config.missing.includes("HABITAT_OPENHANDS_API_KEY"));
});
