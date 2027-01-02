/**
 * `workload.ui_audit` — the second useful, zero-cost Habitat workload.
 *
 * It renders the real control-center page in-process (the same `renderControlCenter` the server uses)
 * and audits those bytes for mobile, accessibility and secret-hygiene facts. It performs no HTTP
 * request, opens no browser, runs no command, writes nothing and spends nothing, so it is registered
 * with the same read-only adapter policy as `repo.inspect` and `workload.repo_health`.
 *
 * Design rules:
 *  - Input is a closed schema (`maxFindings` only). Unknown fields are refused, not ignored.
 *  - One render, one pass over the string: bounded work, no recursion, no clock in the evidence.
 *  - A failing audit is a *finding*, not an execution failure. Blockers are reserved for a renderer
 *    that threw or invalid input.
 *  - The check function is exported and pure so fixtures can prove each rule independently.
 */

import { renderControlCenter } from "./control-center.mjs";

export const UI_AUDIT_ADAPTER = "workload.ui_audit";
export const UI_AUDIT_WORKLOAD_KIND = "workflow_tracking";
export const UI_AUDIT_DEFAULT_IDEMPOTENCY_KEY = "workload.ui_audit:v1";
export const UI_AUDIT_MAX_FINDINGS = 20;
export const UI_AUDIT_INPUT_FIELDS = Object.freeze(["maxFindings"]);

export const UI_AUDIT_CHECKS = Object.freeze([
  "html_lang",
  "viewport_fit",
  "theme_color",
  "document_title",
  "single_h1",
  "no_external_assets",
  "no_inline_secrets",
  "labeled_controls",
  "touch_targets",
  "reduced_motion",
  "focus_visible",
  "graphics_text_alternative"
]);

const DEFAULT_MAX_FINDINGS = 10;

function clean(value, max = 300) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function stripTags(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTextAlternative(html, canvasTags) {
  if (!canvasTags.length) return true;
  for (const tag of canvasTags) {
    if (/aria-label\s*=\s*["'][^"']+["']/i.test(tag)) return true;
    const describedBy = /aria-describedby\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (describedBy) {
      const id = describedBy[1].trim();
      if (id && new RegExp('id\\s*=\\s*["\\\']' + escapeRegExp(id) + '["\\\']', "i").test(html)) return true;
    }
  }
  // A visually-hidden description also counts: the visual is decorative, the text is the record.
  return /class\s*=\s*["'][^"']*(?:sr-only|visually-hidden)/i.test(html)
    || /role\s*=\s*["'](?:img|figure|note)["'][^>]*aria-label\s*=/i.test(html);
}

/**
 * Pure audit of one rendered page. Returns every check with pass/fail and a bounded finding list.
 * No throwing: a malformed string is simply audited as not matching.
 */
export function auditControlCenterHtml(html, { maxFindings = DEFAULT_MAX_FINDINGS } = {}) {
  const source = String(html ?? "");
  const findingsCeiling = Number.isInteger(maxFindings) ? Math.max(0, Math.min(UI_AUDIT_MAX_FINDINGS, maxFindings)) : DEFAULT_MAX_FINDINGS;
  const checks = [];
  const findings = [];

  const record = (id, ok, detail) => {
    checks.push({ id, ok, detail: clean(detail, 200) });
    if (!ok && findings.length < findingsCeiling) {
      findings.push("ui:fix:" + id + (detail ? ":" + clean(detail, 120) : ""));
    }
  };

  const lang = /<html\b[^>]*\blang\s*=\s*["']([^"']+)["']/i.exec(source);
  record("html_lang", Boolean(lang && lang[1].trim()), lang ? "lang=" + lang[1].trim() : "no lang attribute");

  const viewport = /<meta\b[^>]*name\s*=\s*["']viewport["'][^>]*>/i.exec(source);
  const viewportContent = viewport ? /content\s*=\s*["']([^"']*)["']/i.exec(viewport[0]) : null;
  record("viewport_fit", Boolean(viewportContent && /viewport-fit\s*=\s*cover/i.test(viewportContent[1])), "viewport-fit=cover");

  const theme = /<meta\b[^>]*name\s*=\s*["']theme-color["'][^>]*>/i.test(source);
  record("theme_color", theme, "theme-color meta");

  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  record("document_title", Boolean(title && stripTags(title[1]).length > 1), title ? stripTags(title[1]) : "no title");

  const h1Matches = [...source.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const headings = h1Matches.map(match => stripTags(match[1])).filter(Boolean);
  record("single_h1", h1Matches.length === 1 && headings.length === 1, h1Matches.length + " h1 element(s), " + headings.length + " with text");

  const externalAssets = [
    ...source.matchAll(/<(?:script|link|img|iframe|source)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\/[^"']*["']/gi),
    ...source.matchAll(/url\(\s*["']?https?:\/\/[^)"']+/gi)
  ];
  record("no_external_assets", externalAssets.length === 0, externalAssets.length + " external asset reference(s)");

  const secretPatterns = [
    /Bearer\s+[A-Za-z0-9._-]{12,}/,
    /ax_bridge_[A-Za-z0-9_-]{6,}/,
    /d1_api_token_/,
    /HABITAT_[A-Z0-9_]*(?:TOKEN|SECRET|KEY)\s*[:=]/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./
  ];
  const secretHits = secretPatterns.filter(pattern => pattern.test(source));
  record("no_inline_secrets", secretHits.length === 0, secretHits.length + " secret-shaped string(s)");

  const buttons = [...source.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)];
  const inputs = [...source.matchAll(/<input\b[^>]*>/gi)].map(match => match[0]);
  const unlabeledButtons = buttons.filter(match => {
    const label = stripTags(match[1]);
    return !/<button\b[^>]*aria-label\s*=\s*["'][^"']+/i.test(match[0]) && label.length === 0;
  });
  const unlabeledInputs = inputs.filter(tag => {
    if (/aria-label\s*=\s*["'][^"']+/i.test(tag) || /aria-labelledby\s*=\s*["'][^"']+/i.test(tag)) return false;
    const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!id) return true;
    return !new RegExp('<label\\b[^>]*\\bfor\\s*=\\s*["\\\']' + escapeRegExp(id[1]) + '["\\\']', "i").test(source);
  });
  record("labeled_controls", unlabeledButtons.length === 0 && unlabeledInputs.length === 0,
    unlabeledButtons.length + " unlabeled button(s), " + unlabeledInputs.length + " unlabeled input(s)");

  const heights = [...source.matchAll(/min-height\s*:\s*(\d+)px/gi)].map(match => Number(match[1])).filter(Number.isFinite);
  const largest = heights.length ? Math.max(...heights) : 0;
  record("touch_targets", largest >= 44, "largest min-height=" + largest + "px");

  record("reduced_motion", /prefers-reduced-motion\s*:\s*reduce/i.test(source), "prefers-reduced-motion: reduce");

  record("focus_visible", /:focus-visible/i.test(source), ":focus-visible outline");

  const canvases = [...source.matchAll(/<canvas\b[^>]*>/gi)].map(match => match[0]);
  const decorative = canvases.filter(tag => /aria-hidden\s*=\s*["']true["']/i.test(tag));
  record("graphics_text_alternative", hasTextAlternative(source, decorative),
    decorative.length + " decorative canvas(es) without a text alternative");

  const passed = checks.filter(check => check.ok).length;
  return {
    checks,
    findings,
    passed,
    failed: checks.length - passed,
    total: checks.length,
    summary: "UI audit: " + passed + "/" + checks.length + " checks passed (" + decorative.length + " decorative canvas)."
  };
}

/** Validate a `workload.ui_audit` task input. Unknown fields are refused. */
export function validateUiAuditInput(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "input_invalid", problems: ["input must be an object"] };
  }
  const unknown = Object.keys(input).filter(key => !UI_AUDIT_INPUT_FIELDS.includes(key));
  if (unknown.length) {
    return { ok: false, code: "input_unknown_field", problems: ["unknown fields: " + unknown.join(",")] };
  }
  const maxFindings = input.maxFindings === undefined ? DEFAULT_MAX_FINDINGS : input.maxFindings;
  if (!Number.isInteger(maxFindings) || maxFindings < 1 || maxFindings > UI_AUDIT_MAX_FINDINGS) {
    return { ok: false, code: "input_max_findings_invalid", problems: ["maxFindings must be an integer between 1 and " + UI_AUDIT_MAX_FINDINGS] };
  }
  return { ok: true, code: null, problems: [], maxFindings };
}

/**
 * Build the adapter map. Same contract as every other read-only adapter:
 * `async (task, { signal }) => ({ ok, summary, decisions, evidence, blockers })`.
 * `render` is injectable so a fixture can prove the failure path without a browser.
 */
export function createUiAuditAdapter({ version = "unknown", render = null } = {}) {
  const renderer = typeof render === "function" ? render : () => renderControlCenter({ version });

  const adapter = async (task = {}, context = {}) => {
    if (context?.signal?.aborted) return { ok: false, error: "aborted before the audit", blockers: ["aborted"] };
    const checked = validateUiAuditInput(task?.input || {});
    if (!checked.ok) return { ok: false, error: checked.code, blockers: checked.problems };

    let html;
    try {
      html = await renderer();
    } catch (error) {
      return { ok: false, error: "ui_render_failed: " + clean(error?.message || error, 160), blockers: ["ui_render_failed"] };
    }
    if (typeof html !== "string" || html.length < 64) {
      return { ok: false, error: "ui_render_empty", blockers: ["ui_render_empty"] };
    }

    const audit = auditControlCenterHtml(html, { maxFindings: checked.maxFindings });
    return {
      ok: true,
      summary: audit.summary,
      decisions: audit.findings,
      evidence: audit.checks.map(check => "ui:" + (check.ok ? "pass:" : "fail:") + check.id),
      blockers: []
    };
  };

  return Object.freeze({ [UI_AUDIT_ADAPTER]: adapter });
}

/** A workload definition that validates with the existing workload contract. */
export function uiAuditWorkload({ idempotencyKey = UI_AUDIT_DEFAULT_IDEMPOTENCY_KEY } = {}) {
  return Object.freeze({
    kind: UI_AUDIT_WORKLOAD_KIND,
    objective: "Audit Habitat's rendered control-center page for mobile, accessibility and secret-hygiene facts, with deterministic evidence.",
    inputs: { worked: "rendered control-center page", mode: "read_only" },
    adapter: UI_AUDIT_ADAPTER,
    role: "ax",
    riskClass: "read_only",
    externalActions: [],
    requiredEvidence: ["ui:pass:", "ui:fail:"],
    notes: "Renders the real page in-process; no browser, no network, no shell, no writes, no paid services.",
    missionId: null,
    idempotencyKey,
    economics: {
      estimate: true,
      basis: "estimate",
      currency: "USD",
      expectedRevenueMinor: 0,
      expectedCostMinor: 0,
      marginMinor: 0,
      marginPercent: 0,
      assumptions: ["renders in the existing Node process", "no browser automation and no paid service"]
    }
  });
}

/** The exact body `POST /ax/command/tasks` accepts, with a deterministic idempotency key. */
export function uiAuditTask({ idempotencyKey = UI_AUDIT_DEFAULT_IDEMPOTENCY_KEY, priority = 0, maxFindings } = {}) {
  return {
    objective: "Audit Habitat's rendered control-center page for mobile, accessibility and secret-hygiene facts, with deterministic evidence.",
    role: "ax",
    adapter: UI_AUDIT_ADAPTER,
    input: maxFindings === undefined ? {} : { maxFindings },
    idempotencyKey,
    priority
  };
}
