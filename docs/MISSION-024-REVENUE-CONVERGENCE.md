# Mission 024 — revenue convergence

Habitat must move toward useful work, not only toward more safety work. This note names the smallest
zero-cost, no-outreach step that can produce a legitimate customer deliverable, and the exact boundary
around it.

Verified revenue today: **zero**. No customers, no payouts, no settlements. Nothing below changes that.

## The smallest useful deliverable

One short product video, rendered locally from the existing catalog, with a manifest that states its
bytes, duration, picture format and SHA-256. That file is a real deliverable a merchant could receive.
It is not a customer sale, and this plan does not contact anyone.

Why this one:

- The pipeline exists: `product-demo-renderer.mjs`, `product-image-video.mjs`, `overlay-text.mjs`,
  `visual-qa.mjs`, `scripts/render-droppilot-product-picture-videos.mjs`.
- It was already proven once on 2026-11-24: 892,530 bytes, 12.000 s, 1080×1920 H.264, SHA-256
  `e3891bc0…`, `Product-picture videos verified: 1/1`, `publishStatus: not_published`.
- It costs nothing. It uses the local ffmpeg build and the local catalog snapshot.
- It has no external side effect: no publish, no message, no purchase, no subscription.

## Bounded demonstration run

| Field | Value |
| --- | --- |
| Input | one entry from `data/droppilot-active-product-video-manifest.json` |
| Command | `node scripts/render-droppilot-product-picture-videos.mjs` against a scratch output directory |
| Network | none required for the render; the catalog snapshot is on disk |
| Spend | $0 |
| Output | one MP4 plus its QA report |
| Expected evidence | path, bytes, duration, picture format, SHA-256, `VISUAL_PASS`, `publishStatus: not_published` |
| Timeout | 600 s |
| Stop | any QA failure, any publish call, any upload, any spend |
| Rollback | delete the scratch output directory |

The run proves the productive step works. It does not prove demand, and it is not revenue.

## What must stay off

- No publishing to any platform.
- No message to any prospect, merchant or platform.
- No purchase, subscription or paid plan.
- No ad spend.
- No revenue figure in the ledger without a settlement document. The ledger module already refuses
  unevidenced rows.

## The gap between this and revenue

| Step | Status |
| --- | --- |
| Produce one verified video | Ready, $0, proven once |
| Decide who the deliverable is for | Not decided |
| Agree terms with one merchant | Needs owner outreach, out of scope here |
| Deliver and get paid | Needs a merchant relationship and a payment path |

So the honest statement is: Habitat can produce the deliverable today at zero cost, and it has no
customer and no revenue path that is approved to run. The next useful step is the bounded render above,
then an owner decision about one merchant conversation.

## Order of work

1. Finish the staging acceptance sequence in `docs/MISSION-024-STAGING-ACCEPTANCE.md`. That proves the
   task path works under supervision.
2. Run the bounded local render. That proves the productive path still works.
3. Stop and ask the owner which single merchant conversation, if any, to have. No outreach runs before
   that answer.
