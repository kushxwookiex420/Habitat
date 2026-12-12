import assert from "node:assert/strict";
import test from "node:test";

import { selectVerifier } from "../ax-mission-engine.mjs";

const agent = (id, adapterId, capabilities = ["verification"]) => ({ id, adapterId, capabilities });

function workforceOf(agents) {
  return {
    agents: ({ capability } = {}) => agents.filter((item) => !capability || item.capabilities.includes(capability)),
    agent: (id) => agents.find((item) => item.id === id) || null
  };
}

const executors = { "eng.repo": async () => ({ ok: true }), "verifier.recompute": async () => ({ ok: true }) };

test("a configured verifier whose adapter is not mounted is not selected", () => {
  const workforce = workforceOf([
    agent("verifier.workforce", "habitat-verifier"),
    agent("worker-verifier", "verifier.recompute"),
    agent("worker-engineering", "eng.repo", ["engineering"])
  ]);
  const picked = selectVerifier({ workforce, executors, verifierAgentId: "verifier.workforce", exclude: "worker-engineering" });
  assert.equal(picked, "worker-verifier");
});

test("a mounted configured verifier is preferred", () => {
  const workforce = workforceOf([
    agent("verifier.a", "verifier.recompute"),
    agent("verifier.b", "verifier.recompute")
  ]);
  assert.equal(selectVerifier({ workforce, executors, verifierAgentId: "verifier.b", exclude: "worker-engineering" }), "verifier.b");
});

test("no mounted verification agent is a refusal, not the implementer", () => {
  const workforce = workforceOf([
    agent("verifier.workforce", "habitat-verifier"),
    agent("worker-engineering", "eng.repo", ["engineering"])
  ]);
  assert.equal(selectVerifier({ workforce, executors, verifierAgentId: "verifier.workforce", exclude: "worker-engineering" }), null);
});

test("the implementer is never chosen as its own verifier", () => {
  const workforce = workforceOf([agent("worker-verifier", "verifier.recompute")]);
  assert.equal(selectVerifier({ workforce, executors, verifierAgentId: "worker-verifier", exclude: "worker-verifier" }), null);
});
