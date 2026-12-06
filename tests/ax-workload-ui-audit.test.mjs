import test from "node:test";
import assert from "node:assert/strict";
import {
  UI_AUDIT_ADAPTER,
  UI_AUDIT_CHECKS,
  UI_AUDIT_INPUT_FIELDS,
  UI_AUDIT_DEFAULT_IDEMPOTENCY_KEY,
  auditControlCenterHtml,
  validateUiAuditInput,
  createUiAuditAdapter,
  uiAuditWorkload,
  uiAuditTask
} from "../ax-workload-ui-audit.mjs";
import {
  buildReadOnlyNexusAdapters,
  READ_ONLY_ADAPTER_NAMES,
  READ_ONLY_ADAPTER_SPECS
} from "../nexus-adapter-registration.mjs";
import { renderControlCenter } from "../control-center.mjs";
import { validateWorkload } from "../ax-workloads.mjs";
import { createNexusWorker } from "../nexus-runtime.mjs";

/**
 * The audit is pure and in-process. These tests prove the rules against the real rendered page and
 * against fixtures, without a browser, network or deployment.
 */

function goodHtml() {
  return [
    "<!doctype html><html lang=\"en\"><head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">",
    "<meta name=\"theme-color\" content=\"#04070e\">",
    "<title>Habitat Ax</title>",
    "<style>.btn{min-height:46px}.x:focus-visible{outline:2px solid}@media(prefers-reduced-motion:reduce){.b{opacity:.3}}</style>",
    "</head><body>",
    "<h1>Control center</h1>",
    "<canvas id=\"ax-avatar\" aria-hidden=\"true\" aria-describedby=\"ax-avatar-desc\"></canvas>",
    "<p id=\"ax-avatar-desc\" class=\"sr-only\">Decorative holographic face; state is described in the status card.</p>",
    "<label for=\"t\">Token</label><input id=\"t\" type=\"password\">",
    "<button type=\"button\">Connect</button>",
    "<button type=\"button\" aria-label=\"Pause execution\"><svg></svg></button>",
    "<script src=\"/control/app.js\"></script>",
    "<p>Version 1.0.0</p>",
    "</body></html>"
  ].join("");
}

function badHtml() {
  return [
    "<!doctype html><html><head>",
    "<title></title>",
    "<style>.tiny{min-height:12px}</style>",
    "</head><body>",
    "<h1></h1><h1>Second</h1>",
    "<canvas aria-hidden=\"true\"></canvas>",
    "<input type=\"text\">",
    "<button type=\"button\"><svg></svg></button>",
    "<script src=\"https://cdn.example.com/app.js\"></script>",
    "<p>HABITAT_D1_API_TOKEN=abc</p>",
    "</body></html>"
  ].join("");
}

test("the real rendered control-center page is audited on every check and passes the core rules", () => {
  const html = renderControlCenter({ version: "test" });
  const audit = auditControlCenterHtml(html);
  assert.equal(audit.checks.length, UI_AUDIT_CHECKS.length);
  assert.deepEqual(audit.checks.map(check => check.id), [...UI_AUDIT_CHECKS]);
  for (const id of ["html_lang", "viewport_fit", "theme_color", "document_title", "single_h1", "no_external_assets", "no_inline_secrets", "labeled_controls", "touch_targets", "reduced_motion", "focus_visible"]) {
    const check = audit.checks.find(item => item.id === id);
    assert.ok(check, id + " was audited");
    assert.equal(check.ok, true, id + ": " + check.detail);
  }
  // The decorative canvas is reported whether or not it has a text alternative yet. A missing
  // alternative is a real finding, not a reason to hide the check.
  const graphics = audit.checks.find(item => item.id === "graphics_text_alternative");
  assert.ok(graphics);
  if (!graphics.ok) assert.ok(audit.findings.includes("ui:fix:graphics_text_alternative:1 decorative canvas(es) without a text alternative"));
  assert.match(audit.summary, /^UI audit: \d+\/12 checks passed/);
});

test("a compliant fixture passes every check; a broken fixture fails exactly the broken rules", () => {
  const good = auditControlCenterHtml(goodHtml());
  assert.equal(good.failed, 0, JSON.stringify(good.checks.filter(check => !check.ok)));
  assert.deepEqual(good.findings, []);

  const bad = auditControlCenterHtml(badHtml());
  const failed = bad.checks.filter(check => !check.ok).map(check => check.id);
  for (const id of ["html_lang", "viewport_fit", "theme_color", "document_title", "single_h1", "no_external_assets", "no_inline_secrets", "labeled_controls", "touch_targets", "reduced_motion", "focus_visible", "graphics_text_alternative"]) {
    assert.ok(failed.includes(id), id + " should fail on the broken fixture");
  }
  assert.ok(bad.findings.length > 0);
  assert.match(bad.findings[0], /^ui:fix:/);
});

test("the audit is deterministic and findings respect the ceiling", () => {
  const first = auditControlCenterHtml(badHtml(), { maxFindings: 20 });
  const second = auditControlCenterHtml(badHtml(), { maxFindings: 20 });
  assert.deepEqual(first, second);
  const bounded = auditControlCenterHtml(badHtml(), { maxFindings: 2 });
  assert.ok(bounded.findings.length <= 2);
  assert.equal(bounded.checks.length, first.checks.length, "the ceiling never hides checks");
});

test("input is a closed schema", () => {
  assert.equal(validateUiAuditInput({}).ok, true);
  assert.equal(validateUiAuditInput({ maxFindings: 5 }).maxFindings, 5);
  assert.equal(validateUiAuditInput({ path: "x" }).code, "input_unknown_field");
  assert.equal(validateUiAuditInput({ maxFindings: 0 }).code, "input_max_findings_invalid");
  assert.equal(validateUiAuditInput({ maxFindings: 21 }).code, "input_max_findings_invalid");
  assert.equal(validateUiAuditInput(null).ok, false);
  assert.deepEqual([...UI_AUDIT_INPUT_FIELDS], ["maxFindings"]);
});

test("the adapter returns evidence and findings, and refuses bad input", async () => {
  const adapter = createUiAuditAdapter({ render: () => badHtml() })[UI_AUDIT_ADAPTER];
  const result = await adapter({ input: { maxFindings: 4 } }, {});
  assert.equal(result.ok, true);
  assert.equal(result.blockers.length, 0);
  assert.ok(result.decisions.length > 0 && result.decisions.length <= 4);
  assert.ok(result.evidence.some(line => line === "ui:fail:html_lang"));
  assert.match(result.summary, /UI audit:/);

  const refused = await adapter({ input: { path: "/etc/passwd" } }, {});
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.blockers, ["unknown fields: path"]);

  const aborted = await adapter({ input: {} }, { signal: { aborted: true } });
  assert.equal(aborted.ok, false);
  assert.deepEqual(aborted.blockers, ["aborted"]);
});

test("a renderer failure is a blocker, never a fabricated report", async () => {
  const throwing = createUiAuditAdapter({ render: () => { throw new Error("boom"); } })[UI_AUDIT_ADAPTER];
  const failed = await throwing({ input: {} }, {});
  assert.equal(failed.ok, false);
  assert.match(failed.error, /ui_render_failed: boom/);
  assert.deepEqual(failed.blockers, ["ui_render_failed"]);

  const empty = createUiAuditAdapter({ render: () => "" })[UI_AUDIT_ADAPTER];
  const blank = await empty({ input: {} }, {});
  assert.equal(blank.ok, false);
  assert.deepEqual(blank.blockers, ["ui_render_empty"]);
});

test("the adapter performs no network I/O", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network is not allowed"); };
  try {
    const adapter = createUiAuditAdapter({ render: () => goodHtml() })[UI_AUDIT_ADAPTER];
    const result = await adapter({ input: {} }, {});
    assert.equal(result.ok, true);
  } finally {
    globalThis.fetch = original;
  }
});

test("the workload definition validates against the existing contract", () => {
  const validation = validateWorkload(uiAuditWorkload());
  assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  assert.equal(validation.workload.adapter, UI_AUDIT_ADAPTER);
  assert.equal(validation.workload.riskClass, "read_only");
  assert.deepEqual(validation.workload.externalActions, []);
  assert.equal(validation.workload.economics.estimate, true);
  assert.equal(validation.workload.economics.expectedRevenueMinor, 0);
  assert.equal(validation.workload.economics.expectedCostMinor, 0);
});

test("the task body matches the command API and is idempotent", () => {
  const body = uiAuditTask({ maxFindings: 3 });
  assert.equal(body.adapter, UI_AUDIT_ADAPTER);
  assert.equal(body.role, "ax");
  assert.deepEqual(body.input, { maxFindings: 3 });
  assert.equal(body.idempotencyKey, UI_AUDIT_DEFAULT_IDEMPOTENCY_KEY);
  assert.equal(uiAuditTask().idempotencyKey, UI_AUDIT_DEFAULT_IDEMPOTENCY_KEY);
});

test("registration adds the audit without disturbing the existing adapters", () => {
  assert.ok(READ_ONLY_ADAPTER_NAMES.includes(UI_AUDIT_ADAPTER));
  for (const name of ["repo.inspect", "task.inspect", "runtime.health", "workload.repo_health"]) {
    assert.ok(READ_ONLY_ADAPTER_NAMES.includes(name), name + " is still registered");
  }
  const spec = READ_ONLY_ADAPTER_SPECS[UI_AUDIT_ADAPTER];
  assert.ok(spec);
  assert.deepEqual([...spec.inputFields], [...UI_AUDIT_INPUT_FIELDS]);
  assert.equal(spec.externalActions.includes("no browser"), true);

  const adapters = buildReadOnlyNexusAdapters({
    rootDir: process.cwd(),
    allowedPrefixes: ["*.mjs", "docs", "tests", "package.json"],
    taskRepository: { async get() { return null; } },
    d1Query: async () => [{ results: [] }]
  });
  assert.equal(typeof adapters[UI_AUDIT_ADAPTER], "function");
  assert.equal(Object.isFrozen(adapters), true);
  assert.deepEqual(Object.keys(adapters).sort(), [...READ_ONLY_ADAPTER_NAMES].sort());
});

test("a worker accepts the registered map", () => {
  const adapters = buildReadOnlyNexusAdapters({
    rootDir: process.cwd(),
    allowedPrefixes: ["*.mjs"],
    taskRepository: { async get() { return null; } },
    d1Query: async () => [{ results: [] }]
  });
  const worker = createNexusWorker({
    repository: { async get() { return null; }, async update() { return null; } },
    engine: {},
    query: async () => [{ results: [] }],
    adapters,
    log: { log() {}, warn() {}, error() {} }
  });
  assert.equal(typeof worker.workerId, "string");
  assert.equal(typeof worker.tick, "function");
});
