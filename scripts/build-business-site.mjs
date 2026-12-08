#!/usr/bin/env node
/**
 * Small-business website generator.
 *
 * One JSON brief in, a static site out. No dependencies, no paid service, no network: the point is a
 * delivery that can be built, checked and previewed locally, then handed to a host only after the
 * owner approves publishing.
 *
 * Usage: node scripts/build-business-site.mjs <config.json> [outDir]
 * The module also exports `validateBrief` and `renderSite` so the build can be tested without a CLI.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REQUIRED = ["businessName", "trade", "area", "phone", "services", "email"];
const PLACEHOLDER = /\{\{[A-Z0-9_]+\}\}/;

export function validateBrief(brief = {}) {
  const errors = [];
  for (const key of REQUIRED) {
    const value = brief[key];
    if (Array.isArray(value) ? value.length === 0 : !String(value || "").trim()) errors.push(key + " is required");
  }
  const phone = String(brief.phone || "").replace(/[^\d+]/g, "");
  if (phone && (phone.length < 8 || phone.length > 16)) errors.push("phone must contain 8-16 digits");
  if (brief.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(brief.email))) errors.push("email is not a valid address");
  for (const service of brief.services || []) {
    if (!String(service?.name || "").trim()) errors.push("every service needs a name");
  }
  return { ok: errors.length === 0, errors };
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function shell({ brief, title, description, body, active }) {
  const nav = [
    ["index.html", "Home"],
    ["services.html", "Services"],
    ["contact.html", "Contact"],
    ["privacy.html", "Privacy"]
  ].map(([href, label]) => '<a href="' + href + '"' + (href === active ? ' aria-current="page"' : "") + ">" + label + "</a>").join("");
  const tel = "tel:" + String(brief.phone).replace(/[^\d+]/g, "");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>" + esc(title) + "</title>",
    '<meta name="description" content="' + esc(description) + '">',
    '<link rel="stylesheet" href="assets/styles.css">',
    "</head>",
    "<body>",
    '<header class="bar"><strong>' + esc(brief.businessName) + '</strong><nav>' + nav + "</nav></header>",
    '<main id="main">' + body + "</main>",
    '<footer class="bar"><span>' + esc(brief.businessName) + " — " + esc(brief.area) + "</span>",
    '<a class="cta" href="' + tel + '">Call ' + esc(brief.phone) + "</a></footer>",
    "</body>",
    "</html>",
    ""
  ].join("\n");
}

const CSS = [
  ":root{--ink:#111;--paper:#fff;--accent:#b45309;--muted:#555}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--ink);background:var(--paper)}",
  "main{max-width:44rem;margin:0 auto;padding:2rem 1rem}",
  ".bar{display:flex;gap:1rem;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:.75rem 1rem;border-bottom:1px solid #e5e5e5}",
  "footer.bar{border-top:1px solid #e5e5e5;border-bottom:0;margin-top:3rem}",
  "nav a{margin-right:.75rem;color:var(--accent)}",
  ".cta{display:inline-block;padding:.7rem 1rem;background:var(--accent);color:#fff;text-decoration:none;border-radius:.35rem;font-weight:600}",
  "h1{line-height:1.2;font-size:1.8rem}",
  ".card{border:1px solid #e5e5e5;border-radius:.5rem;padding:1rem;margin:1rem 0}",
  ".muted{color:var(--muted)}",
  "label{display:block;margin:.5rem 0 .25rem}",
  "input,textarea{width:100%;padding:.5rem;border:1px solid #ccc;border-radius:.25rem;font:inherit}",
  "@media (prefers-reduced-motion:no-preference){a{transition:opacity .15s}}"
].join("\n");

export function renderSite(brief) {
  const check = validateBrief(brief);
  if (!check.ok) throw new Error("invalid brief: " + check.errors.join("; "));
  const tel = "tel:" + String(brief.phone).replace(/[^\d+]/g, "");
  const services = brief.services.map(service =>
    '<li><strong>' + esc(service.name) + "</strong>" + (service.detail ? " — " + esc(service.detail) : "") + "</li>"
  ).join("");

  const home = shell({
    brief,
    active: "index.html",
    title: brief.businessName + " — " + brief.trade + " in " + brief.area,
    description: esc(brief.trade) + " in " + esc(brief.area) + ". Call " + esc(brief.phone) + " for a quote.",
    body: [
      "<h1>" + esc(brief.trade) + " in " + esc(brief.area) + "</h1>",
      '<p class="muted">' + esc(brief.tagline || "Local, licensed and on time.") + "</p>",
      '<p><a class="cta" href="' + tel + '">Call ' + esc(brief.phone) + "</a></p>",
      "<h2>What we do</h2>",
      "<ul>" + services + "</ul>",
      brief.abn ? '<p class="muted">ABN ' + esc(brief.abn) + (brief.licence ? " · Licence " + esc(brief.licence) : "") + "</p>" : ""
    ].join("\n")
  });

  const servicesPage = shell({
    brief,
    active: "services.html",
    title: "Services — " + brief.businessName,
    description: "Services offered by " + esc(brief.businessName) + " in " + esc(brief.area) + ".",
    body: "<h1>Services</h1><ul>" + services + "</ul>" +
      '<p><a class="cta" href="' + tel + '">Call ' + esc(brief.phone) + "</a></p>"
  });

  const contact = shell({
    brief,
    active: "contact.html",
    title: "Contact — " + brief.businessName,
    description: "Contact " + esc(brief.businessName) + " in " + esc(brief.area) + ".",
    body: [
      "<h1>Contact</h1>",
      "<p>Call <a href=\"" + tel + "\">" + esc(brief.phone) + "</a> or email <a href=\"mailto:" + esc(brief.email) + "\">" + esc(brief.email) + "</a>.</p>",
      '<form method="post" action="' + esc(brief.formEndpoint || "#") + '">',
      '<label for="name">Name</label><input id="name" name="name" autocomplete="name" required>',
      '<label for="phone">Phone</label><input id="phone" name="phone" type="tel" autocomplete="tel" required>',
      '<label for="message">What do you need?</label><textarea id="message" name="message" rows="4" required></textarea>',
      '<p><button class="cta" type="submit">Send</button></p>',
      "</form>",
      '<p class="muted">Service area: ' + esc(brief.area) + ".</p>"
    ].join("\n")
  });

  const privacy = shell({
    brief,
    active: "privacy.html",
    title: "Privacy — " + brief.businessName,
    description: "How " + esc(brief.businessName) + " handles enquiry details.",
    body: [
      "<h1>Privacy</h1>",
      "<p>This site collects only the name, phone number and message you submit, and uses them to reply to your enquiry.</p>",
      "<p>No analytics, advertising or third-party tracking is installed. Ask " + esc(brief.email) + " to have your details removed.</p>"
    ].join("\n")
  });

  return {
    "index.html": home,
    "services.html": servicesPage,
    "contact.html": contact,
    "privacy.html": privacy,
    "assets/styles.css": CSS + "\n"
  };
}

/** Structural checks a delivery must pass before it is shown to a customer. */
export function inspectSite(files) {
  const problems = [];
  const names = Object.keys(files);
  for (const [name, content] of Object.entries(files)) {
    if (PLACEHOLDER.test(content)) problems.push(name + " still contains a template placeholder");
    for (const match of content.matchAll(/(?:href|src)="([^"#:]+\.(?:html|css))"/g)) {
      if (!names.includes(match[1]) && match[1] !== "assets/styles.css") problems.push(name + " links to a missing file: " + match[1]);
    }
    if (name.endsWith(".html")) {
      if (!/<title>[^<]{5,}<\/title>/.test(content)) problems.push(name + " needs a title");
      if (!/<meta name="description" content="[^"]{10,}"/.test(content)) problems.push(name + " needs a description");
      if (!/<h1>/.test(content)) problems.push(name + " needs exactly one h1");
      if (!/name="viewport"/.test(content)) problems.push(name + " needs a viewport meta tag");
    }
  }
  const total = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
  if (total > 1_500_000) problems.push("page weight " + total + " bytes exceeds the 1.5 MB budget");
  return { ok: problems.length === 0, problems, totalBytes: total };
}

export async function buildSite(configPath, outDir) {
  const { readFile } = await import("node:fs/promises");
  const brief = JSON.parse(await readFile(configPath, "utf8"));
  const files = renderSite(brief);
  const check = inspectSite(files);
  if (!check.ok) throw new Error("site did not pass inspection: " + check.problems.join("; "));
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(outDir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return { outDir, files: Object.keys(files), totalBytes: check.totalBytes };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const [configPath, outDir = "dist/business-site"] = process.argv.slice(2);
  if (!configPath) {
    console.error("usage: node scripts/build-business-site.mjs <config.json> [outDir]");
    process.exit(2);
  }
  buildSite(configPath, outDir)
    .then(result => {
      console.log("built " + result.files.length + " files into " + result.outDir + " (" + result.totalBytes + " bytes)");
    })
    .catch(error => {
      console.error(String(error?.message || error));
      process.exit(1);
    });
}
