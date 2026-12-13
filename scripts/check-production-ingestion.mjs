import { createClient } from "@supabase/supabase-js";

import {
  evaluateIngestionHealth,
  hasActionableFailure,
  INGESTION_RUN_MAX_AGE_MS,
  PUBLIC_LISTING_MAX_AGE_MS,
} from "../src/lib/productionMonitoring.js";

async function readMonitoringRows(query) {
  const records = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await query().order("id").range(offset, offset + pageSize - 1);
    if (error) throw new Error("Production ingestion evidence could not be read.");
    records.push(...data);
    if (data.length < pageSize) return records;
  }
}

async function fetchIngestionHealth(checkedAt) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Production ingestion monitoring credentials are unavailable.");
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (resource, options) => {
        if (options?.method && options.method !== "GET") throw new Error("Monitoring only permits reads.");
        return fetch(resource, { ...options, signal: AbortSignal.timeout(12_000) });
      },
    },
  });
  const now = Date.parse(checkedAt);
  const listingCutoff = new Date(now - PUBLIC_LISTING_MAX_AGE_MS).toISOString();
  const runCutoff = new Date(now - INGESTION_RUN_MAX_AGE_MS).toISOString();
  const [sources, staleCandidates, overdueRuns] = await Promise.all([
    readMonitoringRows(() => client.from("ingestion_sources")
      .select("id,external_org_id,last_sync_status")
      .eq("source_type", "rescuegroups").eq("enabled", true)),
    readMonitoringRows(() => client.from("dogs").select(`
      id,source,rescuegroups_id,external_id,rescuegroups_org_id,ingestion_source_id,
      placement_state,photo_url,adoption_url,source_url,last_checked_at,adoptable,
      adoption_pending,urgency_level,availability_status,imported_status,description,placement_note,
      name,
      ingestion_sources(id,source_type,external_org_id,enabled,publication_eligible)
    `).eq("source", "rescuegroups").eq("adoptable", true)
      .or(`last_checked_at.is.null,last_checked_at.lt.${listingCutoff},last_checked_at.gt.${checkedAt}`)),
    readMonitoringRows(() => client.from("ingestion_runs").select("id,status,started_at")
      .eq("status", "running").lt("started_at", runCutoff)),
  ]);
  return evaluateIngestionHealth({ sources, staleCandidates, overdueRuns }, { now });
}

try {
  const checks = await fetchIngestionHealth(new Date().toISOString());
  for (const { name, status, detail } of checks) {
    console.log(`${status.toUpperCase()} | ${name} | ${detail}`);
  }
  if (hasActionableFailure(checks)) process.exitCode = 1;
} catch {
  console.error("Could not verify per-source outcomes, stale inventory, or unfinished ingestion runs.");
  process.exitCode = 1;
}
