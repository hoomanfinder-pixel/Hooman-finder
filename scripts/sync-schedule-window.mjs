import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export function latestScheduleWindow(now) {
  const start = new Date(now);
  start.setUTCHours(11, 17, 0, 0);
  if (start.getTime() > now) start.setUTCDate(start.getUTCDate() - 1);
  return start.toISOString();
}

// A delayed run can finish just before the next nominal slot. Allow the
// normal 22-hour backstop-to-primary interval, while skipping clustered runs.
export function refreshEvidenceCutoff(now) {
  const recentCutoff = now - 20 * 60 * 60 * 1000;
  return new Date(Math.min(Date.parse(latestScheduleWindow(now)), recentCutoff)).toISOString();
}

export function completedInventoryRefresh(jobs, window) {
  return jobs.some((job) => job.name === "sync-dogs" && job.conclusion === "success" &&
    job.steps?.some((step) => step.name === "Run RescueGroups dog sync" &&
      Date.parse(step.completed_at) >= Date.parse(window)) &&
    ["Run RescueGroups dog sync", "Regenerate dog sitemap", "Commit updated sitemap and platform stats if changed"]
      .every((name) => job.steps?.some((step) => step.name === name && step.conclusion === "success")));
}

export function skippedAutomaticDuplicate(jobs) {
  return jobs.some((job) => job.name === "schedule-gate" && job.conclusion === "success") &&
    jobs.some((job) => job.name === "sync-dogs" && job.conclusion === "skipped");
}

async function main() {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !GITHUB_OUTPUT) {
    throw new Error("Missing GitHub workflow context for schedule verification.");
  }
  const workflowApi = `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions`;
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${GITHUB_TOKEN}` };
  async function read(path) {
    const response = await fetch(workflowApi + path, { headers, redirect: "error", signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`Could not verify sync workflow history (HTTP ${response.status}).`);
    return response.json();
  }

  const window = refreshEvidenceCutoff(Date.now());
  // Include older queued runs whose sync step actually completed in this window.
  const lookback = new Date(Date.parse(window) - 86400000).toISOString();
  const query = new URLSearchParams({ branch: "main", status: "success", created: `>=${lookback}`, per_page: "100" });
  const { workflow_runs: runs, total_count: total } = await read(`/workflows/sync-rescuegroups-dogs.yml/runs?${query}`);
  if (!Array.isArray(runs) || !Number.isSafeInteger(total) || total > runs.length) {
    throw new Error("Could not verify a complete daily sync workflow history.");
  }
  for (const run of runs) {
    const { jobs } = await read(`/runs/${run.id}/jobs`);
    if (!Array.isArray(jobs)) throw new Error("Could not verify sync workflow job evidence.");
    if (completedInventoryRefresh(jobs, window)) {
      await appendFile(GITHUB_OUTPUT, "refresh=false\n");
      console.log("Inventory and artifacts already refreshed in the current window or within the last 20 hours.");
      return;
    }
  }
  await appendFile(GITHUB_OUTPUT, "refresh=true\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
