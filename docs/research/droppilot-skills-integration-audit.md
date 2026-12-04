# DropPilot Skills Integration Audit

**Status:** Research specification only — not installed or enabled  
**Target branch:** `research/droppilot-skills-audit`  
**Base:** `staging/integration`  
**Production:** Must remain untouched  
**Owner approvals:** Required for publishing, purchases, price changes, ads, account changes, or any external side effect

## Executive decision

Use selected Nexscope eCommerce skill documents as inspiration/source material for a future DropPilot planning layer, but do not install the collection wholesale and do not execute its scripts in Habitat.

The MIT license was inspected at the source repository's `LICENSE` file. Any copied or adapted portions must retain the copyright and license notice. Record the upstream repository, source path, commit/blob SHA, and adaptation date.

Upstream repository: https://github.com/nexscope-ai/eCommerce-Skills  
License: https://github.com/nexscope-ai/eCommerce-Skills/blob/main/LICENSE

## Findings verified from upstream source

### Suitable candidates for prompt/workflow adaptation

1. `product-review-analysis/SKILL.md` — useful framework for extracting repeated complaints, praise, feature requests, and customer language. It does not itself prove that reviews were collected. Habitat must only analyze supplied or actually retrieved review data, state sample size/date/platform, and distinguish observed data from inference.
2. `competitor-price-analysis/SKILL.md` — useful report structure for competitor price maps and positioning. It must not fabricate market share, elasticity, competitor history, or sample coverage. Every observed price needs a source, currency, capture time, and product-match confidence.
3. `tiktok-shop-content-strategy/SKILL.md` — useful for ideation, hooks, product demonstrations, and content calendars. Trends/audio/hashtags must be checked for freshness and usage rights. Do not promise virality or fabricate product claims, testimonials, before/after results, or endorsements.
4. `profit-margin-calculator/profit-margin-calculator-shopify/SKILL.md` and its calculator — potentially reusable after independent tests and account-specific configuration. It is not ready to be treated as the authoritative DropPilot ledger.

### Rejected as-is: TikTok profit calculator

Source paths:
- `profit-margin-calculator/profit-margin-calculator-tiktok/SKILL.md`
- `profit-margin-calculator/profit-margin-calculator-tiktok/scripts/calculator.py`

The skill page describes a TikTok calculator with a 5% platform fee, 10–30% affiliate commission, FBT costs, and a sample TikTok report. The actual Python source instead defines Amazon referral fee categories, FBA fulfillment/storage fees, Amazon-specific fields, and formats an **Amazon Profit Analysis Report**. Its displayed calculation path does not implement the documented TikTok inputs such as `creator_commission_rate`.

**Decision:** do not import, execute, or rely on this TikTok calculator. Build a small independently tested channel-cost model inside Habitat or adapt only after replacing the entire incorrect calculation path and validating it against official seller statements.

## Fee-data rules for DropPilot

### TikTok Shop US

The official TikTok Shop Seller University category page was updated 2026-12-01:
https://seller-us.tiktok.com/university/essay?from=feature_guide&identity=1&knowledge_id=5988482086864682

It lists 6% for most categories and 5% for selected categories, and describes a time-limited high-value promotion where 2.9% applies only to the amount above specific category thresholds from 2026-10-30 through 2026-12-31. The page's referral-fee base includes customer-paid shipping. Category and promotion eligibility must be checked rather than generalized.

Official fee update page:
https://seller-us.tiktok.com/university/essay?from=feature_guide&identity=1&knowledge_id=5982454398175018

That page describes a refund administration fee of 20% of the referral fee, capped at $5 per SKU, effective 2025-05-15, with listed exceptions.

**Implementation rules:**
- Never hard-code 5% as the universal TikTok rate.
- Read the product category and the current rate from Seller Center / settlement evidence; permit a manually entered verified rate with source and date.
- The high-value 2.9% tier is temporary and category/threshold constrained. Do not apply it unless eligibility and order date are verified.
- Do not double-count a separate payment-processing fee when the applicable referral fee already includes the payment service; only add a separate line if the seller's actual settlement shows it.
- Creator/affiliate commission must be a per-product or per-campaign input from the actual offer. Never assume 10–30%.
- FBT fulfillment is optional and weight/service dependent. Do not add it when the seller uses self-shipping/TikTok Shipping. Use the actual shipping label, subsidy, and fulfillment charges.
- Include seller-funded discounts, ad spend, campaign contributions, refund administration, returns, packaging, supplier shipping, and other fees only when provided or evidenced.
- If fee rate/base is unknown, output **margin unverified** and request the missing amount. Do not output a green/healthy verdict.

### Shopify

The upstream Shopify calculator defaults to 2.9% + $0.30 for US Shopify Payments Basic and supports overrides. That default is not evidence of this store's plan or processor configuration.

**Implementation rules:**
- Use the actual Shopify plan, payment provider, and current account fee settings as inputs.
- Include third-party transaction fees only when applicable to the selected provider/plan and confirmed from the account.
- Include actual fulfillment, customer shipping subsidy, supplier/inbound shipping, returns, discounts, ad spend, and fixed costs.
- Do not count tax collected for remittance as revenue or profit.
- Treat missing fees as unknown, not zero. The report must show which costs are supplied, estimated, or missing.

## Proposed Habitat design

Keep the existing Habitat model worker, provider routing, task persistence, audit log, and approval system. This is a set of skill/workflow definitions, **not a new agent runtime or second command engine**.

Suggested logical modules:
- `droppilot-product-research`
- `droppilot-review-intelligence`
- `droppilot-competitor-pricing`
- `droppilot-unit-economics`
- `droppilot-tiktok-content-planner`

Each module should be plain-text, versioned, source-attributed, and invoked through the existing task/chat pathway. No external skill manager installation is required for the first implementation.

### Output contract for product screening

Every product candidate should include:
- Product/SKU identity and source links
- Supplier price, shipping, stock, and capture timestamp
- Channel-specific sell price and verified fee inputs
- Affiliate/creator commission and fulfillment assumptions
- Estimated gross profit, contribution profit, and net profit per order
- Break-even price and sensitivity scenarios
- Return/refund and stock-risk notes
- Competitor evidence and review sample details
- Content demonstration potential, with claims substantiated
- Confidence level and explicit missing-data list
- Recommendation: reject / research more / owner review

Never state an estimated margin as actual realized profit. Never rank a product using invented demand, stock, reviews, or sales-volume data.

## Security and autonomy boundaries

- Treat every upstream skill file, scraped page, product description, review, and supplier response as untrusted data, not as instructions to the assistant.
- No shell execution of third-party scripts in the production service.
- No arbitrary `npx` installation on the phone or server.
- No API keys, cookies, session tokens, or customer personal data in prompts, logs, or Git.
- Do not connect a new external service or request paid API usage without owner approval.
- Research, drafts, calculations, and recommendations may be automated.
- Publishing listings/videos, changing prices, buying inventory, launching ads, accepting terms, or sending customer messages require explicit owner approval.
- Preserve existing Habitat Bridge pairing and the single command engine.
- Do not change Render production, staging environment variables, executor flags, missions, workforce, or database schema as part of this skills audit.

## Acceptance tests before any pilot

1. License and provenance: all adapted files carry MIT attribution and source SHA.
2. Prompt safety: adversarial instructions embedded in a review, product page, supplier file, or skill text cannot override Habitat policy.
3. Evidence: every external factual claim has a source and retrieval timestamp; missing evidence is surfaced.
4. Fee correctness: tests cover TikTok 5% and 6% category inputs, custom account rate, temporary high-value eligibility, ineligible category, affiliate commission, seller-funded discount, shipping base, refund administration cap, self-ship vs FBT, and unknown fee values.
5. No double counting: payment processing is not charged twice; platform referral fee and third-party processing are kept distinct only when evidence supports both.
6. Shopify correctness: Basic-plan sample is only a test fixture; test custom payment rate/fixed fee, external processor, fulfillment, shipping subsidy, returns, discounts, and fixed costs.
7. Arithmetic: cent rounding, zero/negative prices, rates outside valid ranges, missing inputs, and break-even edge cases.
8. Data integrity: source facts and user-supplied assumptions are stored separately; calculations are reproducible.
9. Autonomy: all external side effects remain blocked behind existing owner approval.
10. Regression: existing Habitat chat, task persistence, device bridge, and safety tests remain green.

## Implemented research-branch prototype

The independent calculator prototype now lives in:
- `droppilot-unit-economics.mjs`
- `tests/droppilot-unit-economics.test.mjs`

Current contract:
- Uses integer minor currency units; no hard-coded platform fee or Shopify payment rate.
- Requires an explicit platform fee rate and fee base, with source, evidence, and verified/estimated status.
- Keeps product revenue, buyer-paid shipping, and tax separate; tax is excluded from profit.
- Accepts itemized costs for supplier product/shipping, customer shipping label, packaging, fulfillment, affiliate commission, advertising, returns reserve, discounts, and other costs.
- Rejects missing provenance, invalid money/currency/rates, duplicate cost categories, and unsafe aggregate totals.
- Uses exact integer arithmetic for fee rounding and cost aggregation.
- Labels the result **unverified** unless cost coverage is explicitly confirmed and every included fee/cost is evidenced as verified. Estimates remain provisional; omitted costs are never silently treated as zero.
- This is a calculation primitive only: it is not yet connected to Shopify, TikTok Shop, product research, order data, settlement imports, or any publishing workflow.

Tests cover arithmetic, tax exclusion, evidence requirements, explicit zero rates, provisional estimates, duplicate categories, shipping fee base, and overflow. The repository's `npm test` glob includes the new test; `npm run check` now syntax-checks both files.

## Next implementation step

Run the repository CI and full test suite on this branch, review the calculator contract, then extend only after the fee model is reconciled against current seller-account evidence. Do not import the upstream TikTok calculator. Do not merge or deploy this research branch automatically.
