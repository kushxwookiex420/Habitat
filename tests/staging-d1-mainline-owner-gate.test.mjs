import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const generic = readFileSync(new URL("../.github/workflows/staging-d1-migrate.yml", import.meta.url), "utf8");
const artifacts = readFileSync(new URL("../.github/workflows/staging-d1-0032-artifacts.yml", import.meta.url), "utf8");

test("the generic staging D1 migration workflow is manual-only and repository-owner-only", () => {
  assert.match(generic, /workflow_dispatch:/);
  assert.match(generic, /jobs:\s*migrate:\s*if: github\.actor == github\.repository_owner/);
  assert.doesNotMatch(generic, /^\s+schedule:/m);
  assert.doesNotMatch(generic, /^\s+push:/m);
});

test("the 0032 artifact migration is owner-gated, exact-scope and staging-ref-only", () => {
  assert.match(artifacts, /workflow_dispatch:/);
  assert.match(artifacts, /if: github\.ref == 'refs\/heads\/staging\/integration'/);
  assert.match(artifacts, /ACTOR: \$\{\{ github\.actor \}\}/);
  assert.match(artifacts, /OWNER: \$\{\{ github\.repository_owner \}\}/);
  assert.match(artifacts, /apply-0032-staging/);
  assert.match(artifacts, /STAGING_MIGRATE_FROM: "0032"/);
  assert.match(artifacts, /STAGING_MIGRATE_EXPECT: "0032_ax_artifacts\.sql"/);
  assert.match(artifacts, /Prove artifact persistence against staging D1/);
  assert.doesNotMatch(artifacts, /^\s+schedule:/m);
  assert.doesNotMatch(artifacts, /^\s+push:/m);
});
