import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { verifyOperationsArtifactProvenance } from "./operationsArtifactProvenance.mjs";

const { enrichmentArtifactRunIds } = createRequire(import.meta.url)("./enrich-dogs-ai.cjs");

const created = "2026-12-06T13:00:00.000Z";
const uploaded = "2026-12-06T13:01:00.000Z";
const metadata = {
  workflow_file: "sync-rescuegroups-dogs.yml", workflow_id: "123",
  repository: "hoomanfinder-pixel/Hooman-finder", repository_id: 456, head_repository_id: 456,
  default_branch: "main", head_branch: "main", head_sha: "a".repeat(40),
  event: "schedule", run_id: "789", run_attempt: 1,
  run_created_at: created, artifact_name: "rescuegroups-sync-status-789-1",
  artifact_created_at: uploaded, size_in_bytes: 1024,
};
const payload = { schema_version: 1, run_id: "789", generated_at: "2026-12-06T13:00:30.000Z", sources: [] };
const options = { input: "sync", repository: metadata.repository, repositoryId: metadata.repository_id, now: Date.parse("2026-12-06T14:00:00.000Z") };

test("trusted default-branch artifact matches repository, workflow, run, timestamps, and size", () => {
  assert.deepEqual(verifyOperationsArtifactProvenance(payload, metadata, options), { valid: true, reason: null });
});

test("artifact provenance fails closed for fork, branch, workflow, run, timestamp, and size mismatches", () => {
  const cases = [
    [{ ...metadata, repository_id: 999 }, "repository_id_mismatch"],
    [{ ...metadata, head_repository_id: 999 }, "head_repository_mismatch"],
    [{ ...metadata, head_branch: "untrusted-feature" }, "untrusted_branch"],
    [{ ...metadata, workflow_file: "production-monitoring.yml" }, "workflow_identity_mismatch"],
    [{ ...metadata, artifact_name: "rescuegroups-sync-status-999-1" }, "artifact_run_mismatch"],
    [{ ...metadata, size_in_bytes: 5 * 1024 * 1024 + 1 }, "artifact_size_invalid"],
    [{ ...metadata, artifact_created_at: "2026-12-06T12:00:00.000Z" }, "artifact_timestamp_invalid"],
  ];
  for (const [candidate, reason] of cases) assert.equal(verifyOperationsArtifactProvenance(payload, candidate, options).reason, reason);
  assert.equal(verifyOperationsArtifactProvenance({ ...payload, run_id: "999" }, metadata, options).reason, "embedded_run_mismatch");
});

test("only known scheduled or default-branch dispatch artifacts are accepted", () => {
  assert.equal(verifyOperationsArtifactProvenance(payload, { ...metadata, event: "pull_request" }, options).reason, "untrusted_event");
  assert.equal(verifyOperationsArtifactProvenance(payload, { ...metadata, head_sha: "bad" }, options).reason, "head_revision_missing");
  assert.equal(verifyOperationsArtifactProvenance(payload, { ...metadata, default_branch: "trunk" }, options).reason, "untrusted_branch");
});

test("enrichment identifies the Actions run and preserves the database run separately", () => {
  const databaseRunId = "27a51cad-22e3-4bc1-843f-21ab9bacd160";
  const enrichmentMetadata = {
    ...metadata, workflow_file: "enrich-dogs-ai.yml", artifact_name: "ai-enrichment-status-789-1",
  };
  const enrichmentOptions = { ...options, input: "enrichment" };
  const result = { ...payload, ...enrichmentArtifactRunIds(databaseRunId, "789") };
  assert.equal(result.run_id, "789");
  assert.equal(result.database_run_id, databaseRunId);
  assert.deepEqual(verifyOperationsArtifactProvenance(result, enrichmentMetadata, enrichmentOptions),
    { valid: true, reason: null });

  for (const runId of [databaseRunId, "999", ""]) {
    const mismatched = { ...result, ...enrichmentArtifactRunIds(databaseRunId, runId) };
    assert.equal(verifyOperationsArtifactProvenance(mismatched, enrichmentMetadata, enrichmentOptions).reason,
      "embedded_run_mismatch");
  }
});
