// Read raw anonymous rows before any client filtering. Filtering first could hide a broken RLS policy.
import { PUBLICATION_CHECK_MAX_AGE_MS, isBlockedRescueGroupsAnimalId } from "../src/lib/dogVisibility.js";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const requireProof = (condition, code) => { if (!condition) throw new Error(code); };
const idPattern = /^[a-z0-9-]{1,64}$/i;
const { US_STATES } = createRequire(import.meta.url)("./select-rescuegroups-pilot.cjs");

export async function exactRows(read) {
  const rows = [], seen = new Set();
  let total;
  for (let page = 0; page < 100; page++) {
    const { data, count } = await read(rows.length, 1000);
    total ??= count;
    requireProof(Array.isArray(data) && Number.isSafeInteger(count) && count > 0 &&
      count === total && data.length > 0 && data.length <= 1000 && rows.length + data.length <= total, "incomplete_snapshot");
    for (const row of data) {
      const id = String(row?.id ?? "");
      requireProof(idPattern.test(id) && !seen.has(id), "ambiguous_id");
      seen.add(id);
      rows.push(row);
    }
    if (rows.length === total) return rows;
    requireProof(data.length === 1000, "short_page");
  }
  throw new Error("page_limit");
}

export function inspectPublic({ registry, dogs, maps, now }) {
  requireProof(registry.length && dogs.length && maps.length === 2 && Number.isFinite(now), "empty_snapshot");
  const byId = new Map(), names = new Set(), orgs = new Set();
  for (const row of registry) {
    const id = String(row.id ?? ""), org = String(row.external_org_id), name = row.display_name;
    requireProof(idPattern.test(id) && /^\d+$/.test(org) && typeof name === "string" && name.trim() &&
      !byId.has(id) && !names.has(name) && !orgs.has(org) && typeof row.enabled === "boolean" && typeof row.publication_eligible === "boolean", "ambiguous_registry");
    byId.set(id, { ...row, exposed: 0 });
    names.add(name);
    orgs.add(org);
  }
  let stale = 0, unresolvedPlacement = 0;
  const publicDogsByState = Object.fromEntries(US_STATES.map(state => [state, 0]));
  const ids = new Set();
  for (const dog of dogs) {
    const id = String(dog.id ?? "");
    requireProof(idPattern.test(id) && !ids.has(id), "ambiguous_dog");
    ids.add(id);
    if (/^[A-Z]{2}$/.test(String(dog.placement_state || "")))
      publicDogsByState[dog.placement_state] = (publicDogsByState[dog.placement_state] || 0) + 1;
    else unresolvedPlacement++;
    if (String(dog.source).trim().toLowerCase() !== "rescuegroups" && !dog.rescuegroups_org_id && !dog.rescuegroups_id) continue;
    const row = byId.get(String(dog.ingestion_source_id));
    requireProof(row?.enabled && row.publication_eligible === true && String(row.external_org_id) === String(dog.rescuegroups_org_id)
      && dog.source === "rescuegroups" && dog.rescuegroups_id, "untrusted_public_source");
    requireProof(!isBlockedRescueGroupsAnimalId(dog.rescuegroups_id), "blocked_public_listing");
    row.exposed++;
    const age = now - Date.parse(dog.last_checked_at);
    if (!Number.isFinite(age) || age < 0 || age > PUBLICATION_CHECK_MAX_AGE_MS) stale++;
  }
  const sitemap = maps.map((xml, index) => {
    const found = sitemapIds(xml, index);
    const extra = [...found].filter(id => !ids.has(id)).length;
    return { count: found.size, extra, missing: ids.size - found.size + extra };
  });
  const shelters = dogs.every(d=>idPattern.test(String(d.shelter_id ?? ""))) ?
    new Set(dogs.map(d=>d.shelter_id)).size : null;
  return { checked_at: new Date(now).toISOString(), rows: ids.size, stale, sitemap, shelters,
    states: US_STATES.filter(state => publicDogsByState[state]>0).length,
    public_dogs_by_state: publicDogsByState,
    unresolved_public_placements: unresolvedPlacement, sources: [...byId.values()] };
}

function sitemapIds(xml,index) {
    requireProof(xml.includes("<urlset ") && xml.trimEnd().endsWith("</urlset>"), "invalid_sitemap");
    const locations = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)];
    requireProof(locations.length === xml.split("<url>").length - 1 &&
      locations.length === xml.split("</url>").length - 1 && locations.length === xml.split("<loc>").length - 1,
    "invalid_sitemap_entries");
    const found = new Set();
    for (const [, loc] of locations) {
      if (index === 1 && !loc.includes("/dog/")) continue;
      const id = loc.match(/^https:\/\/hoomanfinder\.com\/dog\/([a-z0-9-]+)$/i)?.[1];
      requireProof(id && !found.has(id), "invalid_sitemap_entry");
      found.add(id);
    }
    return found;
}

// Compare against the trusted pre-sync revision. Persist counts only.
export async function listingMovement(sha, current, request=fetch) {
  if (!/^[a-f0-9]{40}$/.test(sha)) return null;
  const response=await request("https://raw.githubusercontent.com/hoomanfinder-pixel/Hooman-finder/"+sha+"/public/dog-sitemap.xml",
    {method:"GET",redirect:"error",signal:AbortSignal.timeout(8000)});
  if (!response.ok) return null;
  const before=sitemapIds(await response.text(),0), after=sitemapIds(current,0);
  if(!before.size || !after.size) return null;
  return {added:[...after].filter(id=>!before.has(id)).length,removed:[...before].filter(id=>!after.has(id)).length};
}

export async function readPublic(env, request = fetch, preSyncSha = null) {
  const key = env.VITE_SUPABASE_ANON_KEY || "";
  const base = env.VITE_SUPABASE_URL || "";
  requireProof(/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(base), "invalid_public_origin");
  const publishable = key.startsWith("sb_publishable_");
  if (!publishable) {
    let role;
    try { role = JSON.parse(Buffer.from(key.split(".")[1], "base64url")).role; } catch { /* reject */ }
    requireProof(role === "anon", "anonymous_key_required");
  }
  const signal = AbortSignal.timeout(60000);
  async function get(url, headers) {
    const response = await request(url, { headers, method: "GET", redirect: "error", signal, cache: "no-store" });
    requireProof(response.ok, "public_http_" + response.status);
    return response;
  }
  const table = (path) => exactRows(async (offset, limit) => {
    const url = new URL("/rest/v1/" + path + "&order=id.asc&limit=" + limit + "&offset=" + offset, base);
    const response = await get(url, { apikey: key, ...(!publishable && { Authorization: "Bearer " + key }), Prefer: "count=exact" });
    const range = response.headers.get("content-range")?.match(/^(\d+)-(\d+)\/(\d+)$/);
    const data = await response.json();
    requireProof(range && +range[1] === offset && +range[2] === offset + data.length - 1, "invalid_range");
    return { data, count: +range[3] };
  });
  const [registry, dogs, ...maps] = await Promise.all([
    table("ingestion_sources?source_type=eq.rescuegroups&select=id,external_org_id,display_name,enabled,publication_eligible,last_sync_status,last_successful_sync_at"),
    table("dogs?select=id,source,rescuegroups_id,rescuegroups_org_id,ingestion_source_id,last_checked_at,placement_state,shelter_id"),
    ...["dog-sitemap.xml","sitemap.xml"].map(async file => (await get("https://hoomanfinder.com/" + file)).text()),
  ]);
  const snapshot=inspectPublic({ registry, dogs, maps, now: Date.now() });
  if (preSyncSha && snapshot.sitemap.every(s=>!s.extra && !s.missing))
    snapshot.movement=await listingMovement(preSyncSha,maps[0]).catch(()=>null);
  return snapshot;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.argv[2] ? (await import("dotenv")).parse(readFileSync(process.argv[2])) : process.env;
  const { sources, ...summary } = await readPublic(env);
  console.log(JSON.stringify({ ...summary, enabled: sources.filter(s => s.enabled).length,
    degraded: sources.filter(s => s.enabled && s.last_sync_status !== "success").map(s => [s.display_name, s.last_sync_status, s.exposed]) }));
  if (summary.stale || summary.sitemap.some(s => s.extra || s.missing)) process.exitCode = 1;
}
