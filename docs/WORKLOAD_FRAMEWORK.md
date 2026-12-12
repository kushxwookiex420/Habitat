# Productive workload framework

`ax-workloads.mjs` turns a business objective into a bounded, reviewable plan. It is deliberately
**not** an executor: planning is pure, produces the admission body the command API would accept, lists
the approvals the owner would have to grant, and names the external actions that must stay blocked.

## What a workload is

```js
import { defineWorkload, planWorkload, requiresApproval } from "../ax-workloads.mjs";

const created = defineWorkload({
  kind: "website_analysis",
  objective: "Analyse the assigned public page and report structure and content gaps. Read only.",
  inputs: { url: "https://example.com" },
  requiredEvidence: ["findings_summary", "page_evidence"],
  economics: {
    expectedRevenueMinor: 0,
    expectedCostMinor: 0,
    currency: "USD",
    assumptions: ["No revenue is recorded before a delivered, verified result exists."]
  }
});

const plan = planWorkload(created.workload);
```

A plan contains:

| Field | Meaning |
|---|---|
| `workloadId` | deterministic id (`wl_` + hash of kind/objective/idempotency key) |
| `executionReady` | `false` for every shipped workload today |
| `blockers[]` | why it cannot run, in machine codes (`no_bounded_adapter`, `approval_kind_unavailable`) |
| `admission` | `{ objective, role, adapter, input, idempotencyKey, riskClass }` — the exact command-API shape |
| `approvals[]` | owner approvals required, each with the existing approval `kind` |
| `blockedExternalActions[]` | every declared external action, `blocked: true`, with its reason |
| `unmappedActions[]` | actions with no approval kind, which therefore cannot be authorised today |
| `economics` | a labelled **estimate** (see `ECONOMICS.md`) |
| `externalActionsPerformed` | always `[]` — planning performs nothing |

## The eight kinds

`research`, `lead_qualification`, `website_analysis`, `draft_creation`, `product_analysis`,
`listing_analysis`, `profit_calculation`, `workflow_tracking`.

`WORKLOAD_LIBRARY` ships one definition per kind. Every shipped definition:

- declares **no** external action, so `requiresApproval()` is `false`;
- declares **no** adapter, so a plan reports `executionReady: false` with `no_bounded_adapter`;
- carries a zero-value estimate with an explicit assumption rather than invented numbers.

Why no adapter: the bounded executor mounts only `repo.inspect`, `task.inspect` and `runtime.health`.
There is no research, drafting or analysis adapter yet, so claiming these workloads can run would be
false. They can be defined, reviewed, priced and approved — not executed.

## Approval rules

- `requiresApproval(workload)` is `true` exactly when `externalActions` is non-empty.
- A workload that declares external actions **must** be `consequential_external` or
  `destructive_irreversible`; declaring them while claiming `read_only` is refused
  (`risk_class_inconsistent`).
- Each external action maps to an existing approval kind (`ax-approval-gate.mjs`), never to an invented
  one:

| Action | Approval kind |
|---|---|
| `publish`, `listing_change` | `publish` |
| `purchase` | `purchase` |
| `transfer` | `transfer` |
| `install` | `install` |
| `oauth_connection` | `oauth_connection` |
| `outreach`, `account_change` | **none** → `unmappedActions`, stays blocked |

- An action with no approval kind cannot be approved. It is reported, not silently downgraded.
- Nothing in this module approves anything. Approval state lives only in the approval gate.

## Adding a workload

1. Pick a kind from `WORKLOAD_KINDS`, or extend the vocabulary deliberately (it is frozen).
2. Write a deterministic, read-only-style objective: what to inspect, what to return, what not to do.
3. Declare only scalar inputs (`lower_snake_case` keys, ≤ 24 keys, strings ≤ 500 chars, finite numbers,
   booleans). No secrets, no personal data, no URLs with credentials.
4. Declare the evidence that closes it (`requiredEvidence`) so completion cannot be asserted without it.
5. Record economics as an estimate with assumptions (`ECONOMICS.md`).
6. Leave `adapter` unset unless a purpose-built read-only adapter exists; a plan then honestly reports
   `executionReady: false`.
7. If the workload would touch the outside world, declare `externalActions` — and expect it to stay
   blocked until the owner approves.

## Hard limits

- No shell, arbitrary network, filesystem, browser or provider call is reachable from this module.
- No spending, publishing, outreach, listing change or purchase is implemented anywhere here.
- Unknown fields, kinds, adapters, action kinds and malformed inputs are refused, not ignored.
- Planning is pure and deterministic (clock injected), so a plan can be re-derived and audited.

## Honest status

| Claim | Status |
|---|---|
| Workload definitions, validation, economics and approval planning | implemented and unit-tested |
| External actions executed | **not implemented, by design** |
| Workload executed by the tick | **not possible yet** — no adapter exists |
| Owner approval of a workload's external action | possible through the existing approval gate; not wired into this planner as a state machine |
