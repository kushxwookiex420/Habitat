# Workload economics — estimates only

Every economics object produced by `ax-workloads.mjs` is an **estimate**. It is labelled
`{ estimate: true, basis: "estimate" }` and carries a disclaimer. No field in this repository records
actual revenue, an invoice, a payout or a booking.

## The shape

```js
import { economics } from "../ax-workloads.mjs";

economics({
  expectedRevenueMinor: 10000,   // integer minor units, e.g. cents
  expectedCostMinor: 4000,
  currency: "USD",
  assumptions: ["Price taken from the current public listing.", "Excludes payment fees."]
});
// {
//   estimate: true, basis: "estimate", currency: "USD",
//   expectedRevenueMinor: 10000, expectedCostMinor: 4000,
//   expectedMarginMinor: 6000, marginPercent: 60,
//   assumptions: [...],
//   disclaimer: "Planning estimate only. Not revenue, not a quote and not a guarantee."
// }
```

| Field | Rule |
|---|---|
| `expectedRevenueMinor` | non-negative integer, ≤ 100,000,000 minor units (1,000,000 units) |
| `expectedCostMinor` | same |
| `currency` | three uppercase letters |
| `assumptions` | ≤ 12 strings, each ≤ 300 characters, none empty |
| `marginPercent` | `(revenue − cost) / revenue × 100`, one decimal; **`null` when revenue is 0** |

Refusals: `economics_amount_invalid` (negative or fractional), `economics_amount_absurd` (above the
ceiling), `economics_currency_invalid`, `economics_assumptions_invalid`.

Zero revenue yields `marginPercent: null` on purpose: a margin against zero revenue is undefined, and
printing `-Infinity` or `100` would be a lie.

## Rules for recording numbers

1. **Never call an estimate revenue.** Use "expected revenue (estimate)" in any UI, report or message.
2. **Never sum estimates into an actual.** Estimated and actual figures must never share a column.
3. **Every number needs its assumption.** A price without a source is an assumption; say so.
4. **Costs include the boring ones**: payment fees, hosting, model quota, shipping, refunds. If a cost
   is unknown, the assumption must say it is excluded.
5. **Free-only first.** Workflows that need a paid service are out of scope until the owner approves
   the spend through the approval gate (`purchase`, `subscription`, `api_credit`, `transfer`).
6. **No currency conversion.** One currency per estimate; mixing currencies is refused by review.
7. **Actuals, when they exist later,** belong in the cost ledger (`d1-ax-cost-ledger-repository.mjs`)
   with a source document — not in a workload estimate.

## Worked example (illustrative, not a projection)

| Line | Minor units | Note |
|---|---|---|
| Expected revenue | 10,000 | one deliverable at the current public price |
| Expected cost | 4,000 | free-tier hosting only; model quota assumed zero |
| Expected margin | 6,000 | 60.0% |

This is a planning example. It is not a forecast, a quote or a record of money received.

## Where economics appear

- `planWorkload()` → `plan.economics` (always an estimate).
- `WORKLOAD_LIBRARY` → zero-value estimates with the assumption that no revenue exists before a
  verified delivered result.
- Cockpit/reporting surfaces must render the `estimate: true` label next to any figure.

## What is still missing

- No actual-revenue source is connected.
- No margin is verified against a real payout.
- No cost is booked automatically; the cost ledger is written by explicit, approved flows.
