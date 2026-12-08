import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildLogoOperationsSummary } = require("./discover-shelter-logos.cjs");

test("logo operations artifact exposes only bounded aggregate outcomes", () => {
  const artifact = buildLogoOperationsSummary({ considered: 20, discovered: 3, filled: 2, replaced: 1, no_candidate: 5, fetch_failed: 2, broken: 1, rejected: 2, deferred: 17, failed: 0, shelter: "should not be included" }, { runId: "123", generatedAt: "2026-12-06T12:00:00Z" });
  assert.equal(artifact.schema_version, 1);
  assert.equal(artifact.counts.considered, 20);
  assert.equal(artifact.counts.no_candidate, 5);
  assert.equal(artifact.counts.fetch_failed, 2);
  assert.equal(artifact.status, "success");
  assert.equal(JSON.stringify(artifact).includes("should not be included"), false);
  assert.equal(JSON.stringify(artifact).includes("shelter"), false);
});
