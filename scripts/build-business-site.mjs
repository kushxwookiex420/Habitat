#!/usr/bin/env node
/**
 * Small-business sample website generator (Mission 073, Milestone E).
 *
 * One JSON brief in, one static site out. Zero dependencies, no network, no build tool. The output is
 * plain HTML, one stylesheet and one small script, so it can be opened from disk, served by any host,
 * or zipped and handed over. Nothing here publishes, submits a form, calls a tracker or loads an
 * external asset.
 *
 * Sample content only: every brief under samples/ describes a fictional example business and the
 * rendered pages say so. Do not put a real customer's name, logo or claim in a brief without written
 * permission from that customer.
 *
 * Usage:
 *   node scripts/build-business-site.mjs                 # build every samples/<slug>/brief.json into dist/<slug>/
 *   node scripts/build-business-site.mjs --out DIR       # build into another directory
 *   node scripts/build-business-site.mjs samples/<slug>  # build one sample only
 *
 * The manifest (dist/manifest.json) lists every emitted file with its sha256 and byte size, so a
 * hand-off can be checked without trusting the generator's own log.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SAMPLES_DIR = path.join(ROOT, "samples");

const REQUIRED_FIELDS = ["slug", "businessName", "trade", "area", "phone", "email", "services", "about"];

/** Themes are data, not code: a new sample gets its own palette without touching the renderer. */
const THEMES = {
  classic: {
    accent: "#b45309",
    accentInk: "#ffffff",
    ink: "#151515",
    paper: "#fffdf9",
    surface: "#fff4e6",
    line: "#eadfd2",
    radius: "0.5rem",
    heading: "'Iowan Old Style', 'Palatino Linotype', Georgia, serif"
  },
  editorial: {
    accent: "#166534",
    accentInk: "#f7fee7",
    ink: "#0b1f16",
    paper: "#f7f5ef",
    surface: "#e4efe6",
    line: "#cbd8ce",
    radius: "0",
    heading: "'Helvetica Neue', Arial, system-ui, sans-serif"
  }
};

export function validateBrief(brief = {}) {
  const errors = [];
  for (const field of REQUIRED_FIELDS) {
    const value = brief[field];
    if (Array.isArray(value) ? value.length === 0 : !String(value ?? "").trim()) errors.push(field + " is required");
  }
  if (brief.slug && !/^[a-z0-9][a-z0-9-]*$/.test(String(brief.slug))) errors.push("slug must be lower-case letters, digits and single hyphens");
  const phone = String(brief.phone ?? "").replace(/[^\d+]/g, "");
  if (phone && (phone.length < 8 || phone.length > 16)) errors.push("phone must contain 8-16 digits");
  if (brief.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(brief.email))) errors.push("email is not a valid address");
  if (brief.theme && !THEMES[brief.theme]) errors.push("theme must be one of: " + Object.keys(THEMES).join(", "));
  if (brief.layout && !["classic", "editorial"].includes(brief.layout)) errors.push("layout must be classic or editorial");
  for (const service of brief.services ?? []) {
    if (!String(service?.name ?? "").trim()) errors.push("every service needs a name");
  }
  return { ok: errors.length === 0, errors };
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function telHref(phone) {
  return "tel:" + String(phone).replace(/[^\d+]/g, "");
}

function initials(name) {
  return String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join("");
}

function nav(active, sections) {
  return sections
    .map(([id, label]) => '<a href="#' + id + '"' + (id === active ? ' aria-current="true"' : "") + ">" + esc(label) + "</a>")
    .join("");
}

function header(brief, theme) {
  return [
    '<a class="skip" href="#main">Skip to main content</a>',
    '<header class="site-header">',
    '  <div class="wrap header-inner">',
    '    <a class="brand" href="#top" aria-label="' + esc(brief.businessName) + ' home">',
    '      <span class="brand-mark" aria-hidden="true">' + esc(initials(brief.businessName)) + "</span>",
    "      <span>" + esc(brief.businessName) + "</span>",
    "    </a>",
    '    <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="site-nav">Menu</button>',
    '    <nav id="site-nav" class="site-nav" aria-label="Sections">' + nav("", []) + "</nav>",
    "  </div>",
    "</header>"
  ].join("\n");
}

function footer(brief, theme) {
  return [
    '<footer class="site-footer">',
    '  <div class="wrap footer-inner">',
    "    <p><strong>" + esc(brief.businessName) + "</strong> — " + esc(brief.trade) + " in " + esc(brief.area) + ".</p>",
    '    <p class="muted">Sample website. The business, the contact details and the prices shown are illustrative demo content, not a real offer.</p>',
    '    <p class="muted"><a href="' + telHref(brief.phone) + '">' + esc(brief.phone) + "</a> · <span>" + esc(brief.email) + "</span></p>",
    "  </div>",
    "</footer>"
  ].join("\n");
}

function styles(theme, layout) {
  const t = THEMES[theme] || THEMES.classic;
  const split = layout === "editorial";
  return [
    "/* Generated by scripts/build-business-site.mjs. No external fonts, no imports, no trackers. */",
    ":root{--accent:" + t.accent + ";--accent-ink:" + t.accentInk + ";--ink:" + t.ink + ";--paper:" + t.paper + ";--surface:" + t.surface + ";--line:" + t.line + ";--radius:" + t.radius + ";--heading:" + t.heading + "}",
    "*,*::before,*::after{box-sizing:border-box}",
    "html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}",
    "body{margin:0;font:16px/1.65 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:var(--ink);background:var(--paper)}",
    "h1,h2,h3{font-family:var(--heading);line-height:1.15;margin:0 0 .6em}",
    "h1{font-size:clamp(2rem,6vw,3.4rem);letter-spacing:-.02em}",
    "h2{font-size:clamp(1.4rem,3.4vw,2rem)}",
    "h3{font-size:1.1rem}",
    "p{margin:0 0 1rem}",
    "a{color:var(--accent)}",
    "a:hover{text-decoration-thickness:2px}",
    "a:focus-visible,button:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:2px}",
    ".wrap{width:100%;max-width:68rem;margin:0 auto;padding:0 1.15rem}",
    ".skip{position:absolute;left:-999px;top:0;background:var(--ink);color:var(--paper);padding:.7rem 1rem;z-index:10}",
    ".skip:focus{left:1rem;top:1rem}",
    ".site-header{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--paper) 92%,transparent);border-bottom:1px solid var(--line);backdrop-filter:blur(6px)}",
    ".header-inner{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:4rem;flex-wrap:wrap}",
    ".brand{display:inline-flex;align-items:center;gap:.65rem;font-weight:700;text-decoration:none;color:var(--ink)}",
    ".brand-mark{display:grid;place-items:center;width:2.2rem;height:2.2rem;border-radius:50%;background:var(--accent);color:var(--accent-ink);font-size:.85rem;letter-spacing:.04em}",
    ".site-nav{display:flex;gap:1rem;flex-wrap:wrap}",
    ".site-nav a{text-decoration:none;color:var(--ink);font-weight:600;padding:.35rem 0}",
    ".site-nav a[aria-current='true']{border-bottom:2px solid var(--accent)}",
    ".nav-toggle{display:none;font:inherit;font-weight:600;padding:.5rem .8rem;border:1px solid var(--line);background:var(--surface);border-radius:var(--radius);color:var(--ink)}",
    "main{display:block}",
    ".hero{padding:clamp(2.5rem,8vw,5rem) 0 clamp(2rem,5vw,3.5rem);border-bottom:1px solid var(--line)}",
    ".hero-inner{display:grid;gap:2rem}",
    ".eyebrow{margin:0 0 .8rem;font-size:.8rem;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}",
    ".lede{font-size:clamp(1.05rem,2.2vw,1.25rem);max-width:38ch;color:color-mix(in srgb,var(--ink) 78%,transparent)}",
    ".actions{display:flex;gap:.75rem;flex-wrap:wrap;margin-top:1.4rem}",
    ".button{display:inline-block;padding:.8rem 1.15rem;border-radius:var(--radius);background:var(--accent);color:var(--accent-ink);text-decoration:none;font-weight:700}",
    ".button.secondary{background:transparent;color:var(--ink);border:1px solid var(--line)}",
    ".hero-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:1.2rem}",
    ".hero-card h2{font-size:1rem;text-transform:uppercase;letter-spacing:.1em}",
    ".hero-card ul{margin:0;padding-left:1.1rem}",
    ".section{padding:clamp(2.2rem,6vw,4rem) 0;border-bottom:1px solid var(--line)}",
    ".section:last-of-type{border-bottom:0}",
    ".grid{display:grid;gap:1rem}",
    ".card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:1.15rem}",
    ".card p:last-child{margin-bottom:0}",
    ".price{font-weight:700;color:var(--accent)}",
    ".about{display:grid;gap:1.4rem}",
    ".facts{margin:0;padding:0;list-style:none;display:grid;gap:.55rem}",
    ".facts li{display:flex;gap:.6rem;align-items:flex-start}",
    ".facts li::before{content:'';flex:0 0 auto;width:.5rem;height:.5rem;margin-top:.55rem;border-radius:50%;background:var(--accent)}",
    ".notice{border-left:4px solid var(--accent);background:var(--surface);padding:1rem 1.1rem;border-radius:0 var(--radius) var(--radius) 0}",
    ".muted{color:color-mix(in srgb,var(--ink) 62%,transparent);font-size:.92rem}",
    ".site-footer{padding:2rem 0 3rem;background:var(--surface)}",
    ".footer-inner p:last-child{margin-bottom:0}",
    // Phone and email links inside running text were 17px tall on a phone: below a comfortable tap
    // target. They stay inline in flow but get a full 44px hit area.
    "a[href^='tel:'],a[href^='mailto:']{display:inline-flex;align-items:center;min-height:44px}",
    "@media (min-width:44rem){.hero-inner{grid-template-columns:1.4fr 1fr;align-items:start}.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.about{grid-template-columns:1.2fr 1fr}}",
    "@media (min-width:64rem){" + (split ? ".hero-inner{grid-template-columns:1.15fr .85fr}.hero h1{font-size:clamp(3rem,5vw,4.6rem)}.grid{grid-template-columns:repeat(3,minmax(0,1fr))}" : ".grid{grid-template-columns:repeat(3,minmax(0,1fr))}") + "}",
    "@media (max-width:43.99rem){.nav-toggle{display:inline-block}.site-nav{display:none;width:100%;flex-direction:column;gap:.25rem;padding-bottom:.6rem}.site-nav[data-open='true']{display:flex}}",
    "@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{animation:none!important;transition:none!important}}",
    "@media print{.site-header,.nav-toggle,.actions,.skip{display:none}body{background:#fff;color:#000}}"
  ].join("\n") + "\n";
}

function script() {
  return [
    "// Generated by scripts/build-business-site.mjs. Small, dependency-free enhancement only:",
    "// the menu toggle and the current year. The page is complete and readable without it.",
    "(function () {",
    '  var toggle = document.querySelector(".nav-toggle");',
    '  var nav = document.getElementById("site-nav");',
    "  if (toggle && nav) {",
    '    toggle.addEventListener("click", function () {',
    '      var open = nav.getAttribute("data-open") === "true";',
    '      nav.setAttribute("data-open", open ? "false" : "true");',
    '      toggle.setAttribute("aria-expanded", open ? "false" : "true");',
    "    });",
    '    nav.addEventListener("click", function (event) {',
    '      if (event.target && event.target.tagName === "A") {',
    '        nav.setAttribute("data-open", "false");',
    '        toggle.setAttribute("aria-expanded", "false");',
    "      }",
    "    });",
    "  }",
    '  var year = document.querySelectorAll("[data-year]");',
    "  for (var i = 0; i < year.length; i += 1) year[i].textContent = String(new Date().getFullYear());",
    "})();"
  ].join("\n") + "\n";
}

export function renderPage(brief) {
  const check = validateBrief(brief);
  if (!check.ok) throw new Error("invalid brief: " + check.errors.join("; "));
  const theme = brief.theme || "classic";
  const layout = brief.layout || "classic";
  const sections = [
    ["services", "Services"],
    ["about", "About"],
    ["contact", "Contact"]
  ];
  const serviceCards = brief.services.map((service, index) => [
    '<article class="card">',
    "  <h3>" + esc(service.name) + "</h3>",
    "  <p>" + esc(service.detail) + "</p>",
    service.price ? '  <p class="price">' + esc(service.price) + ' <span class="muted">(example)</span></p>' : "",
    "</article>"
  ].join("\n")).join("\n      ");

  const og = [
    '<meta property="og:type" content="website">',
    '<meta property="og:title" content="' + esc(brief.businessName) + " — " + esc(brief.trade) + '">',
    '<meta property="og:description" content="' + esc(brief.tagline) + '">',
    '<meta property="og:locale" content="en_GB">',
    '<meta name="theme-color" content="' + THEMES[theme].accent + '">',
    '<meta name="robots" content="noindex">'
  ].join("\n");

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>" + esc(brief.businessName) + " — " + esc(brief.trade) + " in " + esc(brief.area) + "</title>",
    '<meta name="description" content="' + esc(brief.trade + " in " + brief.area + ". " + brief.tagline) + '">',
    og,
    '<link rel="stylesheet" href="styles.css">',
    '<script src="app.js" defer></script>',
    "</head>",
    "<body>",
    header(brief, theme),
    '<main id="main">',
    '  <section class="hero" id="top">',
    '    <div class="wrap hero-inner">',
    "      <div>",
    '        <p class="eyebrow">Sample website</p>',
    "        <h1>" + esc(brief.headline || brief.trade + " in " + brief.area) + "</h1>",
    '        <p class="lede">' + esc(brief.tagline) + "</p>",
    '        <div class="actions">',
    '          <a class="button" href="#contact">Get a quote</a>',
    '          <a class="button secondary" href="' + telHref(brief.phone) + '">Call ' + esc(brief.phone) + "</a>",
    "        </div>",
    "      </div>",
    '      <aside class="hero-card" aria-label="At a glance">',
    "        <h2>At a glance</h2>",
    "        <ul>",
    '          <li>' + esc(brief.area) + " and nearby areas</li>",
    '          <li>' + esc(brief.hours || "Weekdays and Saturday mornings") + "</li>",
    '          <li>' + esc(brief.availability || "Free quotes by phone") + "</li>",
    "        </ul>",
    "      </aside>",
    "    </div>",
    "  </section>",
    '  <section class="section" id="services">',
    '    <div class="wrap">',
    "      <h2>Services</h2>",
    '      <p class="muted">Example services and example price guides for this demo business.</p>',
    '      <div class="grid">',
    "      " + serviceCards,
    "      </div>",
    "    </div>",
    "  </section>",
    '  <section class="section" id="about">',
    '    <div class="wrap about">',
    "      <div>",
    "        <h2>About " + esc(brief.businessName) + "</h2>",
    "        <p>" + esc(brief.about) + "</p>",
    '        <p class="notice">This page is a sample produced by a generator. It is not a live business listing, and it makes no claim about real customers, ratings or certifications.</p>',
    "      </div>",
    "      <div>",
    '        <h3>How a job works</h3>',
    '        <ul class="facts">',
    "          <li>Describe the problem by phone or in the contact section.</li>",
    "          <li>Get an example quote and a visit window.</li>",
    "          <li>Approve the work before it starts.</li>",
    "        </ul>",
    "      </div>",
    "    </div>",
    "  </section>",
    '  <section class="section" id="contact">',
    '    <div class="wrap">',
    "      <h2>Contact</h2>",
    '      <p>This demo has no working form: nothing is sent, stored or emailed from this page.</p>',
    '      <ul class="facts">',
    "        <li>Phone: <a href=\"" + telHref(brief.phone) + "\">" + esc(brief.phone) + "</a></li>",
    "        <li>Email (placeholder): " + esc(brief.email) + "</li>",
    "        <li>Area: " + esc(brief.area) + "</li>",
    "      </ul>",
    '      <p class="muted">Generated sample content. Replace these details with the real business details only after the owner approves publishing.</p>',
    "    </div>",
    "  </section>",
    "</main>",
    footer(brief, theme),
    "</body>",
    "</html>",
    ""
  ].join("\n");

  return {
    "index.html": html,
    "styles.css": styles(theme, layout),
    "app.js": script()
  };
}

/** The nav is filled after the page exists, so the anchors always match real section ids. */
function withNav(html, labels) {
  return html.replace('<nav id="site-nav" class="site-nav" aria-label="Sections"></nav>',
    '<nav id="site-nav" class="site-nav" aria-label="Sections">' + nav("", labels) + "</nav>");
}

export function renderSite(brief) {
  const files = renderPage(brief);
  files["index.html"] = withNav(files["index.html"], [["services", "Services"], ["about", "About"], ["contact", "Contact"]]);
  return files;
}

export function digest(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function loadBriefs(filter = null) {
  const entries = await readdir(SAMPLES_DIR, { withFileTypes: true });
  const briefs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (filter && entry.name !== filter) continue;
    const file = path.join(SAMPLES_DIR, entry.name, "brief.json");
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const brief = JSON.parse(raw);
    if (brief.slug !== entry.name) throw new Error(file + ": slug must match its directory name");
    briefs.push({ dir: entry.name, brief });
  }
  briefs.sort((a, b) => a.dir.localeCompare(b.dir));
  return briefs;
}

export async function buildAll({ outDir = path.join(ROOT, "dist"), filter = null, clean = true } = {}) {
  const briefs = await loadBriefs(filter);
  if (briefs.length === 0) throw new Error("no samples found under samples/*/brief.json");
  if (clean) await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const manifest = { schemaVersion: 1, generatedAt: new Date().toISOString(), outDir: path.relative(ROOT, outDir) || ".", sites: [] };
  for (const { dir, brief } of briefs) {
    const files = renderSite(brief);
    const siteDir = path.join(outDir, dir);
    await mkdir(path.join(siteDir), { recursive: true });
    const written = [];
    for (const name of Object.keys(files).sort()) {
      await writeFile(path.join(siteDir, name), files[name], "utf8");
      written.push({ path: dir + "/" + name, bytes: Buffer.byteLength(files[name], "utf8"), sha256: digest(files[name]) });
    }
    manifest.sites.push({ slug: brief.slug, businessName: brief.businessName, theme: brief.theme || "classic", layout: brief.layout || "classic", files: written });
  }
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

async function main(argv) {
  const args = argv.slice(2);
  const outIndex = args.indexOf("--out");
  const outDir = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : path.join(ROOT, "dist");
  const filterIndex = args.findIndex((arg) => arg.startsWith("samples/"));
  const filter = filterIndex >= 0 ? path.basename(args[filterIndex].replace(/\/$/, "")) : null;
  const manifest = await buildAll({ outDir, filter });
  const fileCount = manifest.sites.reduce((sum, site) => sum + site.files.length, 0);
  for (const site of manifest.sites) {
    console.log("built " + site.slug + " (" + site.theme + "/" + site.layout + "): " + site.files.map((file) => file.path).join(", "));
  }
  console.log("manifest: " + path.relative(ROOT, path.join(outDir, "manifest.json")) + " — " + manifest.sites.length + " site(s), " + fileCount + " file(s)");
  console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv).catch((error) => {
    console.error("build failed: " + (error?.message || error));
    process.exitCode = 1;
  });
}
