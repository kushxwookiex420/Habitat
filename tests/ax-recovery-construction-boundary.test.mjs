import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as production from "../ax-task-recovery.mjs";
import * as adapter from "./support/recovery-service.mjs";

const root = new URL("../", import.meta.url);
const productionFiles = readdirSync(root)
  .filter((name) => name.endsWith(".mjs"))
  .map((name) => ({ name, text: readFileSync(new URL(name, root), "utf8") }));

test("M112-BOUNDARY-01 no production module imports test support", () => {
  const offenders = productionFiles.filter(({ text }) =>
    /(?:from|import)\s*["'][^"']*(?:^|\/)tests?\//m.test(text) ||
    /from\s*["']\.\/tests\//.test(text)
  );
  assert.deepEqual(offenders.map(({ name }) => name), []);
});

test("M112-BOUNDARY-02 production exports no storage constructor or test adapter", () => {
  assert.equal(typeof production.createTaskRecoveryService, "function");
  assert.equal(typeof production.createD1TaskRecoveryStorage, "undefined");
  assert.equal(typeof adapter.createTaskRecoveryService, "function");
  assert.deepEqual(
    Object.keys(production).filter((key) => /storage|adapter/i.test(key)),
    []
  );
});

test("M112-BOUNDARY-03 the production constructor rejects every caller-supplied dependency", () => {
  const query = async () => [];
  assert.throws(() => production.createTaskRecoveryService({ query, storage: {} }), /caller-provided storage/);
  assert.throws(() => production.createTaskRecoveryService({ query, ciVerifier: async () => ({}) }), /caller-provided CI verifier/);
  assert.throws(() => production.createTaskRecoveryService({ query, ownerVerifier: {} }), /caller-provided authorization/);
  assert.throws(() => production.createTaskRecoveryService({ query, nonceStore: {} }), /caller-provided authorization/);
  assert.throws(() => production.createTaskRecoveryService({ storage: {} }), /caller-provided storage/);
});

test("M112-BOUNDARY-04 the test adapter cannot construct a production service", () => {
  assert.throws(() => adapter.createTaskRecoveryService({ query: async () => [] }), /requires storage/);
  assert.throws(() => adapter.createTaskRecoveryService({}), /requires storage/);
});

test("M112-BOUNDARY-05 the gateway has one recovery construction path and no verifier injection", () => {
  const gateway = readFileSync(new URL("../ax-gateway.mjs", import.meta.url), "utf8");
  const matches = [...gateway.matchAll(/createTaskRecoveryService\(([^)]*)\)/g)];
  assert.equal(matches.length, 1);
  assert.match(matches[0][1], /query:\s*repository\.query/);
  assert.doesNotMatch(matches[0][1], /storage|ciVerifier|ownerVerifier|nonceStore/);
  assert.doesNotMatch(gateway, /\.\/tests\//);
  assert.doesNotMatch(gateway, /d1-task-recovery-repository/);
});

test("M112-BOUNDARY-06 the production factory body has no alternate storage branch", () => {
  const source = readFileSync(new URL("../ax-task-recovery.mjs", import.meta.url), "utf8");
  const start = source.indexOf("export function createTaskRecoveryService(");
  assert.notEqual(start, -1);
  const open = source.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) { end = index + 1; break; }
    }
  }
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /storage:\s*used/);
  assert.doesNotMatch(body, /const production\s*=/);
  assert.doesNotMatch(body, /if\s*\(\s*production\s*\)/);
});
