# Small-business website delivery template

A four-page, dependency-free static site that can be built, checked and previewed locally, then
handed to a host only after the owner approves publishing. This is the first-revenue deliverable:
one brief in, one folder out, no paid service and no build toolchain.

This template is **not** an existing customer demo. It ships with `site.config.json`, a clearly
labelled sample brief (`Sample Trade Co`) used to prove the generator works.

## Build

```bash
node scripts/build-business-site.mjs templates/small-business-site/site.config.json dist/business-site
```

Then open `dist/business-site/index.html` in a browser. Nothing is published by this command.

## What "done" means

`node --test tests/business-site-template.test.mjs` proves:

- The brief is complete (business name, trade, area, phone, email, at least one named service).
- A phone number that cannot be dialled, or a malformed email, is refused rather than rendered.
- Every page has a viewport tag, exactly one `h1`, a title, a description and a `tel:` link.
- The contact page has a real form and a `mailto:` fallback.
- No `{{PLACEHOLDER}}` survives a build, no internal link points at a missing file, and the delivery
  stays under the page-weight budget.
- A build writes five static files to the output directory.

## Delivery process

1. **Research** — confirm the services, service area, licence/insurance facts and the photos the
   customer will supply. Facts come from the customer, never invented.
2. **Brief** — copy `site.config.json`, fill it in, and run the build. A validation error means the
   brief is not ready, not that the generator is broken.
3. **Draft** — build into `dist/<customer>/` and preview locally. No hosting, no domain, no publish.
4. **Review** — the customer reads the exact wording and supplies photos. Their approval is recorded
   in writing before anything becomes public.
5. **Approval gates** — publishing, buying a domain, changing DNS, adding analytics or sending the
   site to third parties are each a separate owner approval. This repository never performs them.
6. **Delivery** — upload the built folder to the host the customer owns, verify HTTPS and the contact
   form, then hand over repo, host, domain and analytics access.
7. **Support** — the fix window starts at launch; the care plan is optional.

## Deliberate limits

- No analytics, cookies, trackers, chat widgets or third-party embeds are included.
- No page claims a certification, review or job the customer has not supplied evidence for.
- The generator does not upload, deploy, buy or publish anything. Publishing is an owner action.

## Extending it

Add a service page only when the brief lists that service; keep one `h1` per page and one call to
action above the fold. Anything that needs a server (accounts, booking, payments) is out of scope for
this package and gets quoted separately.
