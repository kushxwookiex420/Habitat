# DropPilot Video Factory

## Decision

Komi Store is an app-discovery/installer, not a video engine or a hosted integration API. Do not install Komi Store on the Habitat server; it is useful on the owner's Android device for discovering release artifacts, but it does not make product videos.

Use the existing Habitat product-picture renderer first. It already uses the bundled `ffmpeg-static` and `ffprobe-static` packages, accepts a verified public Shopify catalog image, produces a 1080x1920 (9:16) 12-second MP4 with a slow zoom and factual overlays, and runs machine visual QA. It explicitly labels the output as an animated catalog-image showcase: it does not depict the product operating, has no audio track, and is never auto-published.

The separate product-demo renderer is for real product footage only. It requires direct HTTPS video files, confirmed commercial reuse permission for every source, at least two distinct supported product-action labels, a fact-checked voiceover, and visual QA. Action labels are not proof that the footage actually shows the action; human review remains required.

## Safety changes in this milestone

- The batch script now defaults to the approved Render staging origin: `https://habitat-staging-e3ie.onrender.com`.
- The script rejects production and every other host. It requires `HABITAT_AUTONOMOUS_SCHEDULER_TOKEN` and sends it only in the `x-habitat-scheduler-token` header to the authenticated staging renderer.
- The batch is capped at five products (default three), includes only active catalog records with positive total inventory and image/title/product URL, uses a price only from a fresh catalog snapshot with one unambiguous USD price, and never publishes.
- Output is written to a local output directory by the invoking runner. The renderer's own artifact storage is temporary and may be lost on instance restart.
- No product, inventory, price, order, payment, supplier, social-post, or publishing mutation is part of this workflow.

## Execution prerequisites

1. Staging must be deliberately deployed from the reviewed branch through the normal staging process. The staging service's auto-deploy is off; creating this branch does not deploy it.
2. Staging must have the product-picture renderer route and its FFmpeg/FFprobe/font capabilities ready.
3. A scheduler token must already exist in Habitat's secret configuration. Never paste it into chat, commit it, or log it.
4. Generate a fresh catalog manifest with product image URLs and current product data. Reject stale snapshots and do not feature out-of-stock products in any resulting campaign.
5. Run a small batch, inspect every MP4 on a phone, and review captions/claims before any separate publishing approval.

## $0 policy and next improvement

No paid AI video API, paid plan, cloud GPU, new Render resource, app subscription, or new infrastructure is authorized. Remotion was not selected: it is source-available under a proprietary license, and its current automation pricing can impose a $100/month minimum for users who do not qualify for its Free License. Browser-side rendering also has technical and telemetry constraints. Revisit only after legal eligibility and total cost are clear.

This first renderer is an inexpensive motion-graphics fallback, not generative image-to-video. The next enhancement should be a rights-cleared, original voice/music track generated locally or from an already-approved asset, followed by a QA gate. Do not use scraped supplier media or music without verified commercial reuse rights.
