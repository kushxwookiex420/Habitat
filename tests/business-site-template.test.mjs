import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSite, inspectSite, renderSite, validateBrief } from "../scripts/build-business-site.mjs";

const example = JSON.parse(
  await readFile(new URL("../templates/small-business-site/site.config.json", import.meta.url), "utf8")
);

function brief(overrides = {}) {
  return { ...example, ...overrides };
}

test("the example brief is a complete, valid brief", () => {
  const check = validateBrief(example);
  assert.equal(check.ok, true, check.errors.join("; "));
});

test("a brief missing required facts is refused instead of rendered with holes", () => {
  const missing = validateBrief({ businessName: "Only A Name" });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.includes("trade is required"));
  assert.ok(missing.errors.includes("phone is required"));
  assert.ok(missing.errors.includes("services is required"));

  assert.equal(validateBrief(brief({ phone: "12" })).ok, false, "a two-digit phone is not deliverable");
  assert.equal(validateBrief(brief({ email: "not-an-email" })).ok, false);
  assert.equal(validateBrief(brief({ services: [] })).ok, false);
  assert.equal(validateBrief(brief({ services: [{ detail: "no name" }] })).ok, false);
});

test("rendering produces the delivery set and passes its own inspection", () => {
  const files = renderSite(brief());
  assert.deepEqual(Object.keys(files).sort(), ["assets/styles.css", "contact.html", "index.html", "privacy.html", "services.html"]);
  const check = inspectSite(files);
  assert.equal(check.ok, true, check.problems.join("; "));
  assert.ok(check.totalBytes < 200_000, "a brochure site should stay well under the budget: " + check.totalBytes);
});

test("every page carries the trust signals a customer needs", () => {
  const files = renderSite(brief());
  for (const page of ["index.html", "services.html", "contact.html", "privacy.html"]) {
    const html = files[page];
    assert.match(html, /<meta name="viewport"/, page + " is mobile-ready");
    assert.equal((html.match(/<h1>/g) || []).length, 1, page + " has exactly one h1");
    assert.match(html, /<title>[^<]{5,}<\/title>/, page + " has a title");
    assert.match(html, /tel:\+15550100/, page + " offers a tappable phone number");
  }
  assert.match(files["contact.html"], /mailto:hello@example\.com/);
  assert.match(files["contact.html"], /<form method="post"/);
  assert.match(files["index.html"], /Switchboard upgrades/);
  assert.match(files["index.html"], /ABN 00 000 000 000/);
});

test("the inspector refuses a placeholder, a broken link and a missing title", () => {
  const broken = renderSite(brief());
  broken["index.html"] = broken["index.html"]
    .replace("</main>", '<a href="missing.html">x</a></main>')
    .replace(/<title>[^<]*<\/title>/, "")
    .replace("</h1>", " {{BUSINESS_NAME}}</h1>");
  const check = inspectSite(broken);
  assert.equal(check.ok, false);
  assert.ok(check.problems.some(p => p.includes("missing.html")));
  assert.ok(check.problems.some(p => p.includes("placeholder")));
  assert.ok(check.problems.some(p => p.includes("needs a title")));
});

test("a build writes a static site that can be previewed without a server-side runtime", async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "business-site-"));
  try {
    const result = await buildSite(new URL("../templates/small-business-site/site.config.json", import.meta.url), outDir);
    assert.equal(result.files.length, 5);
    assert.ok(existsSync(path.join(outDir, "index.html")));
    assert.ok(existsSync(path.join(outDir, "assets", "styles.css")));
    const index = await readFile(path.join(outDir, "index.html"), "utf8");
    assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(index), false, "no template token survives the build");
    assert.match(index, /Sample Trade Co/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
