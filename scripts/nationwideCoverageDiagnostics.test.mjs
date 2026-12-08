import test from "node:test";
import assert from "node:assert/strict";
import { buildUnverifiedCoverageReport, classifyInventoryVerificationFailure, renderFounderSummary } from "./nationwideCoverageReport.mjs";

test("coverage verification diagnostics distinguish missing config, access errors, and incomplete snapshots without leaking messages", () => {
  const missing = classifyInventoryVerificationFailure(new Error("Missing public read-only Supabase configuration."));
  assert.equal(missing.failureCategory, "missing_public_read_configuration");
  assert.match(missing.reason, /configuration is missing/);

  const permission = new Error("Public inventory query failed.", { cause: { code: "42501", message: "sensitive provider response details" } });
  const access = classifyInventoryVerificationFailure(permission);
  assert.equal(access.failureCategory, "database_permission_denied");
  assert.doesNotMatch(JSON.stringify(access), /sensitive provider/);

  const pagination = classifyInventoryVerificationFailure(Object.assign(new Error("pagination interrupted"), { name: "IncompleteInventorySnapshotError" }));
  assert.equal(pagination.failureCategory, "inventory_pagination_or_count_validation");
  assert.match(pagination.reason, /exact-count/);
});

test("unverified coverage remains fail-closed and founder summary labels values unavailable, not zero", () => {
  const report = buildUnverifiedCoverageReport({ reason: "Public inventory access or validation failed.", failureCategory: "unexpected_inventory_access_error" });
  const summary = renderFounderSummary(report);
  assert.equal(report.verification.status, "unverified");
  assert.equal(report.nationwide_coverage, undefined);
  assert.match(summary, /values are unavailable and must not be interpreted as zero/);
  assert.match(summary, /unexpected_inventory_access_error/);
});
