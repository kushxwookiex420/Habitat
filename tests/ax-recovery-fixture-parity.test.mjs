import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const PRODUCTION = readFileSync(new URL("../ax-task-recovery.mjs", import.meta.url), "utf8");
const FIXTURE = readFileSync(new URL("./support/recovery-storage.mjs", import.meta.url), "utf8");

function bodyOf(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, name + " is missing");
  const open = source.indexOf(") {", start) + 2;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error("unterminated " + name);
}

const productionBody = bodyOf(PRODUCTION, "createD1TaskRecoveryStorage");
const fixtureBody = bodyOf(FIXTURE, "createD1TaskRecoveryStorage");
// The only permitted difference is the clock source. Production has no clock input at all; the test
// fixture keeps its clock so focused tests can fix and move time. Replace that one seam, then the
// whole storage body must match byte for byte. Any other edit still fails parity.
const parityBody = fixtureBody
  .replace("({ query, now = () => Date.now() } = {})", "({ query } = {})")
  .replace('  if (typeof now !== "function") throw new Error("task recovery storage needs a clock");\n', "")
  .replaceAll("Number(now())", "Number(trustedNow())");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const normalize = (value) => value
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\n]*/g, "")
  .replace(/\s+/g, " ")
  .trim();

function sqlLiterals(body) {
  const found = [];
  for (const match of body.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const text = match[1];
    if (/\b(SELECT|INSERT|UPDATE|DELETE|RETURNING|EXISTS|WHERE|VALUES|JOIN)\b/i.test(text)) {
      found.push(text.replace(/\s+/g, " ").trim());
    }
  }
  return found.sort();
}

test("M111-PARITY-01 the test storage body matches production byte for byte outside the clock seam", () => {
  // This is deliberately exact: the fixture exists only to mirror this one private function. Any
  // edit, including a predicate or a return-shape edit, fails here until both sides are updated.
  // The single allowed difference is the test-only clock source.
  assert.notEqual(parityBody, fixtureBody, "the clock seam replacement did not apply");
  assert.equal(digest(parityBody), digest(productionBody));
});

test("M111-PARITY-02 every SQL literal and predicate fragment matches between production and fixture", () => {
  const production = sqlLiterals(productionBody);
  const fixture = sqlLiterals(fixtureBody);
  assert.deepEqual(fixture, production);
  assert.ok(production.length >= 20, "the SQL contract unexpectedly shrank");
  assert.ok(production.some((text) => /RETURNING/i.test(text)), "finalization RETURNING clause is missing");
  assert.ok(production.some((text) => /state = 'blocked' AND attempts = 1/i.test(text)), "task compare-and-set is missing");
  assert.ok(productionBody.includes('unexpiredTimestamp("approval_expires_at")'), "expiry predicate is missing");
  assert.ok(production.some((text) => /SET approval_id = \?/i.test(text)), "approval replacement is missing");
  assert.ok(production.some((text) => /status = 'failed'/i.test(text)), "fail transition is missing");
});

test("M111-PARITY-03 the normalized storage logic hash is stable for the current contract", () => {
  // Kept separately from the exact byte check so a reviewer can see whether a drift was only
  // formatting (same normalized hash) or semantic (different normalized hash).
  assert.equal(digest(normalize(parityBody)), digest(normalize(productionBody)));
});
