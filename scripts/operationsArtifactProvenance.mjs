const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export const OPERATIONS_ARTIFACT_WORKFLOWS = Object.freeze({
  sync: "sync-rescuegroups-dogs.yml",
  enrichment: "enrich-dogs-ai.yml",
  logos: "discover-shelter-logos.yml",
  coverage: "nationwide-coverage-audit.yml",
  state: "production-monitoring.yml",
  daily: "production-monitoring.yml",
});

function time(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

export function verifyOperationsArtifactProvenance(payload, metadata, {
  input, repository = null, repositoryId = null, now = Date.now(),
} = {}) {
  const expectedWorkflow = OPERATIONS_ARTIFACT_WORKFLOWS[input];
  if (!expectedWorkflow) return { valid: false, reason: "unknown_input" };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { valid: false, reason: "invalid_payload" };
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return { valid: false, reason: "missing_provenance" };
  if (metadata.workflow_file !== expectedWorkflow) return { valid: false, reason: "workflow_identity_mismatch" };
  if (!/^\d+$/.test(String(metadata.workflow_id || ""))) return { valid: false, reason: "workflow_id_missing" };
  if (repository && metadata.repository !== repository) return { valid: false, reason: "repository_mismatch" };
  if (repositoryId && String(metadata.repository_id) !== String(repositoryId)) return { valid: false, reason: "repository_id_mismatch" };
  if (repositoryId && String(metadata.head_repository_id) !== String(repositoryId)) return { valid: false, reason: "head_repository_mismatch" };
  if (!metadata.repository || !Number.isSafeInteger(Number(metadata.repository_id))) return { valid: false, reason: "repository_identity_missing" };
  if (!metadata.run_id || !/^\d+$/.test(String(metadata.run_id)) || !Number.isSafeInteger(Number(metadata.run_attempt)) || Number(metadata.run_attempt) < 1) return { valid: false, reason: "run_identity_missing" };
  if (!metadata.head_sha || !/^[0-9a-f]{40}$/i.test(String(metadata.head_sha))) return { valid: false, reason: "head_revision_missing" };
  if (!metadata.default_branch || metadata.head_branch !== metadata.default_branch) return { valid: false, reason: "untrusted_branch" };
  if (!["schedule", "workflow_dispatch"].includes(metadata.event)) return { valid: false, reason: "untrusted_event" };
  if (!String(metadata.artifact_name || "").endsWith(`${metadata.run_id}-${metadata.run_attempt}`)) return { valid: false, reason: "artifact_run_mismatch" };
  if (!Number.isSafeInteger(Number(metadata.size_in_bytes)) || Number(metadata.size_in_bytes) < 0 || Number(metadata.size_in_bytes) > MAX_ARTIFACT_BYTES) return { valid: false, reason: "artifact_size_invalid" };

  const runCreated = time(metadata.run_created_at);
  const artifactCreated = time(metadata.artifact_created_at);
  if (runCreated === null || artifactCreated === null) return { valid: false, reason: "artifact_timestamps_missing" };
  if (artifactCreated < runCreated - CLOCK_SKEW_MS || artifactCreated > now + CLOCK_SKEW_MS) return { valid: false, reason: "artifact_timestamp_invalid" };

  const embeddedRunId = input === "state" ? payload.last_run_id : payload.run_id;
  if (embeddedRunId !== undefined && String(embeddedRunId) !== String(metadata.run_id)) return { valid: false, reason: "embedded_run_mismatch" };

  const payloadTimestamp = input === "coverage" ? payload.verification?.reference_timestamp : payload.generated_at;
  if (payloadTimestamp !== undefined) {
    const generated = time(payloadTimestamp);
    if (generated === null || generated < runCreated - CLOCK_SKEW_MS || generated > artifactCreated + CLOCK_SKEW_MS) return { valid: false, reason: "payload_timestamp_invalid" };
  }
  return { valid: true, reason: null };
}
