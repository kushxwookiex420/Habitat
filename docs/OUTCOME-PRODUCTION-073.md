# Outcome production — sample small-business websites (Mission 073, Milestone E)

**Status: implemented, built and tested locally. Nothing is published. No customer exists. No money was
spent.** Every number in the opportunity section is an estimate and is labelled as one.

## 1. What exists

| Piece | Path | What it does |
|---|---|---|
| Generator | `scripts/build-business-site.mjs` | Reads `samples/<slug>/brief.json`, renders `index.html`, `styles.css` and `app.js`, writes `dist/<slug>/` and `dist/manifest.json` with a sha256 and byte size per file. Zero dependencies, no network. |
| Sample 1 | `samples/harbor-plumbing/brief.json` | Plumbing and drain repair. `classic` theme, `classic` layout: warm paper, serif headings, two-column hero. |
| Sample 2 | `samples/juniper-rye/brief.json` | Neighbourhood bakery and coffee bar. `editorial` theme, `editorial` layout: cool paper, green accent, sans headings, oversized display type, square corners, three-column service grid. |
| Verification | `tests/mission-073-outcome-sites.test.mjs` | Four `node:test` cases that build into a temp directory and check the output, not the renderer's intentions. |
| Build commands | `package.json` | `npm run site:build`, `npm run site:test`. No dependency was added or changed. |

Output is a plain static site: open `dist/<slug>/index.html` from disk, or serve the folder. There is no
form that submits, no analytics, no cookie, no external font, script, image or stylesheet.

## 2. What each page contains

- Semantic landmarks: `header`, `nav`, `main`, `section`, `article`, `aside`, `footer`.
- A skip link that becomes visible on focus, and `main` as its target.
- Exactly one `h1`, then `h2` per section and `h3` per service card.
- `<html lang="en">`, `<meta name="viewport" content="width=device-width, initial-scale=1">`,
  `<meta name="description">`, Open Graph `og:type`, `og:title`, `og:description`, `og:locale`,
  `theme-color` and `robots: noindex` (sample pages must not be indexed if someone ever hosts one).
- Mobile-first CSS: one column by default, two at 44 rem, three at 64 rem; a menu button below 44 rem that
  needs `app.js` only to open, never to read content; `prefers-reduced-motion` and print rules.
- Visible focus outlines on every link and button; colour pairs chosen for readable contrast.
- A footer statement that the page is sample content, repeated in the contact section, which has no form.
- Every price is prefixed "Example" and every service description is worded as an example.

## 3. The reusable workflow: add a sample in six steps

1. Create `samples/<slug>/` where `<slug>` is lower-case letters, digits and hyphens, and the folder name
   must equal the `slug` field.
2. Copy an existing `brief.json` and edit: `businessName`, `trade`, `area`, `phone`, `email`, `services[]`
   (`name`, `detail`, and an optional `price` that must be worded as an example), `about`, `tagline`,
   `headline`, `hours`, `availability`.
3. Choose `theme` (`classic` or `editorial`) and `layout` (`classic` or `editorial`). A new theme is a small
   object in `THEMES`; no renderer change is needed.
4. Run `npm run site:build`. The manifest lists every file with its digest.
5. Run `npm run site:test`. It fails on a broken internal link, a missing alt, a second `h1`, a missing
   `lang` or viewport, any external `http(s)` reference, a remote `url()` or `@import`, or a digest that
   does not match the bytes.
6. Open `dist/<slug>/index.html` and check it by eye at phone width and desktop width. The automated checks
   cannot judge taste.

Real customer work adds two steps before publishing: the owner approves the copy, and the customer
supplies the claims (insurance, certifications, years, reviews) in writing. The template never invents
them.

## 4. What was verified, and how

| Check | Result |
|---|---|
| `node scripts/build-business-site.mjs` | exit 0. Printed: `built harbor-plumbing (classic/classic)`, `built juniper-rye (editorial/editorial)`, `manifest: dist/manifest.json — 2 site(s), 6 file(s)` |
| `node --test tests/mission-073-outcome-sites.test.mjs` | 4 tests, 4 pass, 0 fail |
| Required files per site | exactly `app.js`, `index.html`, `styles.css` |
| Internal links and anchors | every `href`/`src` resolves inside the site, every `#anchor` has a matching `id` |
| Images | no `<img>` without `alt`; the generator emits no image files at all |
| Structure | one `h1`, `lang`, viewport, description, Open Graph, skip link and its target |
| External references | none in HTML or CSS; `@import` absent |
| Manifest | 2 sites, 6 files, every entry has a 64-hex sha256 and byte size; digests recomputed from the written bytes |
| No submit path | no `<form>`, no `<iframe>`; the contact section states that nothing is sent |

Sizes from the real build: `index.html` 5,708 B and 5,687 B; `styles.css` 4,622 B and 4,698 B; `app.js`
961 B (shared). The full site is roughly 11 KB before compression.

Not verified: no browser rendering pass was run in this session, so "looks right" is not claimed. The
market claims in section 5 are estimates from general reasoning, not from a survey.

## 5. Opportunity report (estimates only)

### What a small business is buying

A one-page site does not exist for its own sake. It replaces a Facebook page or a dead template with
something a caller can read on a phone in ten seconds: what the business does, where, whether it covers
their area, and one obvious way to call. That is the whole product.

### Effort (estimates, in hours)

| Step | Estimate | Notes |
|---|---|---|
| Brief call and copy collection | 1.0–2.0 | The customer's facts, not design. This is the step that makes the site honest. |
| Brief JSON and first build | 0.5 | Mostly data entry now that the generator exists. |
| Theme and layout adjustment | 1.0–3.0 | Small palette and type changes are fast; a genuinely new look is design work. |
| Accessibility, link and responsive pass | 0.5 | Automated checks plus a phone-width look. |
| Customer review round | 0.5–1.0 | One round is included; more rounds are the main scope risk. |
| Hand-off and hosting | 0.5 | Static hosting, domain or subdomain, no server. |
| **Total per site** | **4.0–7.5** | Falls toward the low end for repeat customers and toward the high end for a new visual direction. |

### Price (assumptions, not a quotation)

- Assumption A: the buyer is a one-person or two-person trade or food business with no site, or a broken one.
- Assumption B: the buyer values a fast, clear, phone-first page and does not need a booking engine.
- Assumption C: hosting can be static and cheap, so no monthly platform fee is needed.

With those assumptions, a **one-off build of £250–£600** is plausible for 4–7.5 hours of work at an
effective £40–£90 per hour, which is a normal range for small local web work in the UK. A **care plan of
£10–£25 per month** for hosting, small text changes and a yearly check is plausible but is a separate
promise and needs a written scope.

These are reasoning-based estimates, not measured sales. No customer has been asked.

### Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Copy supplied late or vaguely | Effort doubles, launch slips | Fixed brief form, one review round written into the scope |
| Customer wants a booking or payment flow | Out of scope for a static page | Say no early, or quote it separately as a project |
| Claims that cannot be verified (insurance, certifications) | Legal and trust risk | The customer supplies them in writing; the template omits them otherwise |
| Design taste mismatch | Rework | Show two directions (this repo has two) before building |
| Hosting and DNS handled by the customer | Launch blocks | Offer a subdomain first, move the domain later |
| Perceived as "AI-generated" and therefore cheap | Price pressure | Sell the copy, the checks and the hand-off, not the generator |
| Sample pages indexed by mistake | Confusion with a real business | `robots: noindex`, a visible sample banner, and a different `.test` email domain |

### Next useful step (needs owner approval, not done)

Pick one real local business that the owner already knows, ask permission to build a page from public
facts, and run the six-step workflow end to end with a real brief. That is the only way to replace these
estimates with measured effort. Publishing, contacting prospects and taking payment all need explicit
owner approval and are outside this milestone.
