import assert from "node:assert/strict";
import test from "node:test";

import { detectApprovals } from "../ax-mission-engine.mjs";

// The first live staging mission (msn_fa009a4aebd27afe54632891) parked at approval_required because its
// own constraints — "no deploy", "no spend" — matched the approval signals. A constraint that forbids an
// action must never be read as a request to allow it.

test("a read-only mission whose constraints forbid deploy and spend raises no approval", () => {
  const text = [
    "Analyse the repository tests tree and report deterministic evidence for the first staging mission",
    "The repository tests tree is analysed and its evidence is independently recomputed",
    "read-only",
    "no external action",
    "no deploy",
    "no spend"
  ].join(" ");
  assert.deepEqual(detectApprovals({ text }), []);
});

test("a plain request for a consequential action still raises its approval", () => {
  for (const [text, reason] of [
    ["Deploy the new health check to production.", "Deployment or production change"],
    ["Send the weekly summary email to the customer.", "Publishing or outbound communication"],
    ["Spend up to 20 dollars on the upgrade.", "Spending money"],
    ["Rotate the API credential tonight.", "Destructive or credential change"],
    ["Merge the feature branch into main.", "Merging to the protected branch"]
  ]) {
    const found = detectApprovals({ text });
    assert.equal(found.length, 1, text);
    assert.equal(found[0].reason, reason, text);
    assert.equal(found[0].status, "pending");
  }
});

test("a forbidden action does not hide a plain request for the same action", () => {
  const found = detectApprovals({ text: "no deploy to production, but deploy the staging service" });
  assert.deepEqual(found.map((item) => item.reason), ["Deployment or production change"]);
});

test("a negation only applies inside its own clause", () => {
  assert.deepEqual(detectApprovals({ text: "no deploy and no spend" }), []);
  const mixed = detectApprovals({ text: "no deploy; publish the summary" });
  assert.deepEqual(mixed.map((item) => item.reason), ["Publishing or outbound communication"]);
});

test("a negation word far from the signal does not suppress it", () => {
  const found = detectApprovals({ text: "There is no reason to wait: deploy the change now" });
  assert.deepEqual(found.map((item) => item.reason), ["Deployment or production change"]);
});
