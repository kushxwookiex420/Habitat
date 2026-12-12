import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildAll, digest, renderSite, validateBrief, loadBriefs } from "../scripts/build-business-site.mjs";

/**
 * Mission 073, Milestone E — the sample sites are deliverables, so they are verified like code.
 *
 * The checks are deliberately literal: a broken internal link, a missing alt, a second h1, a missing
 * lang, a missing viewport or any external resource reference fails the build. The manifest digests
 * are recomputed from the written bytes, so the manifest cannot claim a file it did not write.
 */

const HREF = /\b(?:href|src)\s*=\s*"([^"]*)"/gi;

function readAttrList(html) {
  const values = [];
  let match;
  while ((match = HREF.exec(html)) !== null) values.push(match[1]);
  return values;
}

function isInternal(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^(?:[a-z][a-z0-9+.-]*:)/i.test(text)) return false; // http:, https:, mailto:, tel:, data:
  return true;
}

test("the two samples cover different business types, themes and layouts", async () => {
  const briefs = await loadBriefs();
  assert.equal(briefs.length, 2, "exactly two samples: one workflow, two unrelated looks");
  const [first, second] = briefs;
  assert.notEqual(first.brief.slug, second.brief.slug);
  assert.notEqual(first.brief.theme, second.brief.theme, "the palette differs");
  assert.notEqual(first.brief.layout, second.brief.layout, "the layout differs");
  assert.notEqual(first.brief.trade, second.brief.trade, "the business type differs");
  for (const { brief } of briefs) assert.deepEqual(validateBrief(brief), { ok: true, errors: [] });
});

test("invalid briefs are refused before anything is written", () => {
  const bad = validateBrief({ slug: "Bad Slug", businessName: "", phone: "12", email: "nope", services: [{}] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((error) => error.includes("slug")));
  assert.ok(bad.errors.some((error) => error.includes("businessName")));
  assert.ok(bad.errors.some((error) => error.includes("phone")));
  assert.ok(bad.errors.some((error) => error.includes("email")));
  assert.throws(() => renderSite({ slug: "x" }), /invalid brief/);
});

test("a built sample is complete, self-contained and linked correctly", async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "habitat-sites-"));
  try {
    const manifest = await buildAll({ outDir });
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.sites.length, 2);
    assert.ok(manifest.sites.every((site) => site.files.length >= 3), "each site emits html, css and js");

    for (const site of manifest.sites) {
      const siteDir = path.join(outDir, site.slug);
      const names = (await readdir(siteDir)).sort();
      assert.deepEqual(names, ["app.js", "index.html", "styles.css"], site.slug + " has exactly the expected files");

      const html = await readFile(path.join(siteDir, "index.html"), "utf8");
      const css = await readFile(path.join(siteDir, "styles.css"), "utf8");

      assert.match(html, /^<!doctype html>/i, "doctype");
      assert.match(html, /<html lang="en">/, "lang attribute");
      assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/, "viewport meta");
      assert.match(html, /<meta name="description" content="[^"]+">/, "meta description");
      assert.match(html, /<meta property="og:title" content="[^"]+">/, "Open Graph tags");
      assert.match(html, /<meta property="og:description" content="[^"]+">/, "Open Graph description");
      assert.match(html, /class="skip" href="#main"/, "skip link");
      assert.match(html, /<main id="main">/, "skip link target");

      const h1 = [...html.matchAll(/<h1[\s>]/gi)];
      assert.equal(h1.length, 1, site.slug + " has exactly one h1");
      for (const id of ["services", "about", "contact"]) assert.match(html, new RegExp('id="' + id + '"'), site.slug + " has the " + id + " section");

      // Any image must carry alt text. The generator emits no external images at all.
      for (const tag of html.match(/<img\b[^>]*>/gi) || []) assert.match(tag, /\balt="/, "every img has alt: " + tag);

      // Every internal href/src resolves to a real file in the same site directory.
      for (const value of readAttrList(html)) {
        if (!isInternal(value)) {
          assert.ok(!/^https?:/i.test(value), site.slug + " must not reference an external resource: " + value);
          continue;
        }
        if (value.startsWith("#")) {
          const id = value.slice(1);
          assert.ok(new RegExp('id="' + id + '"').test(html), site.slug + " anchor #" + id + " exists");
          continue;
        }
        const target = value.split(/[?#]/)[0];
        const info = await stat(path.join(siteDir, target)).catch(() => null);
        assert.ok(info && info.isFile(), site.slug + " internal link target exists: " + value);
      }
      assert.equal(/url\(\s*['"]?https?:/i.test(css), false, "no remote url() in the stylesheet");
      assert.equal(/@import/.test(css), false, "no @import in the stylesheet");

      // Digests in the manifest match the bytes that were written.
      for (const file of site.files) {
        const bytes = await readFile(path.join(outDir, file.path));
        const expected = createHash("sha256").update(bytes).digest("hex");
        assert.equal(file.sha256, expected, file.path + " digest matches its bytes");
        assert.equal(file.bytes, bytes.length);
      }
    }

    const written = JSON.parse(await readFile(path.join(outDir, "manifest.json"), "utf8"));
    assert.deepEqual(written.sites.map((site) => site.slug), manifest.sites.map((site) => site.slug));
    assert.ok(written.sites.every((site) => site.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256))), "every manifest entry carries a sha256");
    assert.equal(digest("abc"), createHash("sha256").update("abc").digest("hex"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("the page needs no script to be readable: content is in the HTML", async () => {
  const briefs = await loadBriefs();
  for (const { brief } of briefs) {
    const html = renderSite(brief)["index.html"];
    const escapedName = brief.businessName.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    assert.ok(html.includes(escapedName), "the business name is rendered (HTML-escaped)");
    assert.match(html, /<a class="button" href="#contact">Get a quote<\/a>/);
    assert.match(html, /no working form/, "the contact placeholder says it sends nothing");
    assert.equal(/<form\b/i.test(html), false, "no form that could submit anywhere");
    assert.equal(/<iframe\b/i.test(html), false);
  }
});
