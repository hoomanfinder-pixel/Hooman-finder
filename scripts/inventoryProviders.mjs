// Discovery only. No URLs from catalog results or provider pages are followed.
import { createHash } from "node:crypto";
import { fetchSafely, inspectImage, readBoundedBody } from "./shelter-logo-validator.cjs";

const counties = {
  king: ["data.kingcounty.gov", "yaai-7frk", "animal_id", "animal_type='Dog' AND record_type='ADOPTABLE'", "link"],
  montgomery: ["data.montgomerycountymd.gov", "e54u-qx42", "animalid", "animaltype='DOG'", "url"],
};

const resources = {
  asm: ["https://sheltermanager.com/repo/asm3_help/service.html", "json_adoptable_animals"],
  shelterluv: ["https://www.shelterluv.com/faq", "api"],
  nokill: ["https://www.nokillnetwork.org/developers/terms", "commercial"],
  adoptapet: ["https://adoptapetcom.zendesk.com/hc/en-us/articles/41654139166107-Adopt-a-Pet-Partner-APIs", "partner"],
};

const digest = value => createHash("sha256").update(value).digest("hex");
export const DAY = 86400000;

// Never send a provider key to another host. Static public endpoints only.
export function probeBudget(read = fetchSafely, now = Date.now) {
  let calls = 0;
  let start;
  const stopped = new Set();
  const last = new Map();
  async function get(url, accept = "application/json", maxBytes = 500000) {
    start ??= now();
    const host = new URL(url).hostname;
    if (stopped.has(host)) throw Error("host_blocked");
    if (calls >= 64 || now() - start >= 90000) throw Error("probe_budget");
    const wait = (last.get(host) || 0) + 1000 - now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    if (now() - start >= 90000) throw Error("probe_budget");
    calls++;
    last.set(host, now());
    try {
      return await read(url, { timeoutMs: 5000, maxBytes, maxRedirects: 0, accept,
        headers: { "user-agent": "HoomanFinder-Inventory/1.0 (+https://hoomanfinder.com)" } });
    } catch (error) {
      if (/^http_(401|403|429|503)$/.test(error.message)) stopped.add(host);
      throw error;
    }
  }
  return { get, calls: () => calls };
}

export async function independentSurvey(get, history, now, docs = []) {
  const result = { feeds: {}, catalog: [], integrations: {}, changed: 0 };
  for (const [name, [host, id, key, where, link]] of Object.entries(counties)) {
    const url = new URL("https://" + host + "/resource/" + id + ".json");
    url.searchParams.set("$select", "count(*) as total,count(distinct " + key + ") as ids,count(" + link + ") as links");
    url.searchParams.set("$where", where);
    try {
      const rows = JSON.parse((await get(url.href)).body);
      const [total, ids, links] = ["total", "ids", "links"].map(k => {
        const value = rows[0]?.[k];
        if (!["number", "string"].includes(typeof value) || !/^\d{1,6}$/.test(String(value))) throw Error("invalid_count");
        return Number(value);
      });
      if (rows.length !== 1 || ids !== total || links > total) throw Error("ambiguous");
      result.feeds[name] = { status: "accessible", dogs: total, url_fields: links };
    } catch { result.feeds[name] = { status: "unverified" }; }
  }
  // Bounded search for *new* dataset leads. Never request discovered dog records.
  try {
    const { results } = JSON.parse((await get("https://api.us.socrata.com/api/catalog/v1?q=adoptable&only=datasets&limit=20")).body);
    if (!Array.isArray(results)) throw Error("catalog");
    for (const { resource, metadata } of results.slice(0, 20)) {
      const host = metadata?.domain;
      const id = resource?.id;
      if (typeof host !== "string" || typeof id !== "string" || typeof resource.name !== "string" || !/^[a-z0-9.-]{1,80}\.gov$/.test(host) || !/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(id)
          || !/adoptable/i.test(resource.name) || !/pet|animal|dog/i.test(resource.name)
          || Object.values(counties).some(([h, i]) => h === host && i === id)) continue;
      const ref = host + "/" + id;
      const key = digest(ref);
      if (history[key]?.until > now) continue;
      history[key] = { status: "lead", until: now + 28 * DAY };
      result.catalog.push(ref);
      if (result.catalog.length === 5) break;
    }
    result.catalog_status = "searched";
  } catch { result.catalog_status = "unverified"; }

  // A documentation change triggers review only. Even an accessible API
  // doesn't authorize mirroring records or processing photos.
  for (const [name, [url, marker]] of Object.entries(resources)) {
    const key = digest(url);
    if (!docs.includes(name)) { result.integrations[name] = "discoverable"; continue; }
    if (history[key]?.until > now) { result.integrations[name] = "deferred"; continue; }
    try {
      const { body } = await get(url, "text/html", 1500000);
      const plain = body.toString().replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLowerCase();
      const at = plain.indexOf(marker);
      if (at < 0) throw Error("schema");
      const version = digest(plain.slice(at, at + 500));
      if (history[key]?.version && history[key].version !== version) result.changed++;
      history[key] = { status: "documentation", version, until: now + 28 * DAY };
      result.integrations[name] = "documentation";
    } catch {
      history[key] = { status: "blocked", until: now + 14 * DAY };
      result.integrations[name] = "unverified";
    }
  }
  return result;
}

function approved(value, origins) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      !Array.isArray(origins) || !origins.includes(url.origin) || url.pathname === "/") throw Error("destination");
  return url.href;
}

// Hosted RescueGroups pages put the animal number in the head rather than
// the visible copy. Require both the canonical detail URL and animal photo.
function hostedAnimalIdentity(html, destination, photo, id, orgId) {
  const url = new URL(destination);
  if (!/^[a-z0-9-]+\.rescuegroups\.org$/.test(url.hostname) || url.hostname === "www.rescuegroups.org" ||
      url.pathname !== "/animals/detail" || url.search !== "?AnimalID=" + id || !/^\d+$/.test(orgId)) return false;
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1]
    ?.replace(/<!--[\s\S]*?-->|<(script|style|title|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  if (!head) return false;
  const tags = head.match(/<meta\b[^>]*\bog:(?:url|image)\b[^>]*>/gi) || [];
  if (tags.length !== 2) return false;
  const field = key => tags.map(tag => tag.match(/^<meta property="og:(url|image)" content="(https:\/\/[^"<>\s]+)"\s*\/?>$/i))
    .find(match => match?.[1] === key)?.[2];
  const canonical = field("url"), image = field("image");
  if (!canonical || !image || new URL(canonical).href !== destination) return false;
  const cdn = new URL(image);
  const path = cdn.pathname.match(/^\/(\d+)\/pictures\/animals\/\d+\/(\d+)\/\d+\.(?:jpg|png|webp)$/i);
  return cdn.origin === "https://cdn.rescuegroups.org" && !cdn.username && !cdn.password &&
    path?.[1] === String(orgId) && path[2] === id && new URL(photo).origin === cdn.origin &&
    new URL(photo).pathname === cdn.pathname;
}

export async function verifyListing(dog, policy, get) {
  if (policy?.display !== true || policy.images !== true ||
      policy.probe !== true || policy.placement !== dog.placement_state ||
      !policy.website || dog.shelter_website !== policy.website) return "rights";
  try {
    const destination = approved(dog.adoption_url, policy.adoptionOrigins);
    if (destination === new URL(policy.website).href) return "destination";
    const photo = approved(dog.photo_url, policy.imageOrigins);
    const page = await get(destination, "text/html");
    if (!/^text\/html\b/i.test(page.response.headers.get("content-type"))) return "destination";
    const html = page.body.toString();
    const text = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLowerCase();
    const id = String(dog.rescuegroups_id);
    const hosted = new URL(destination).hostname.endsWith(".rescuegroups.org");
    if (!/^\d+$/.test(id) || !destination.split(/\D+/).includes(id) ||
        !(hosted ? hostedAnimalIdentity(html, destination, photo, id, dog.rescuegroups_org_id) : text.split(/\D+/).includes(id)) ||
        !text.includes(dog.name.toLowerCase()) || !/\badopt(ion|able)?\b/.test(text) ||
        /adopted|pending|on hold|unavailable|no longer|not available|not found|coming soon|captcha|access denied/.test(text)) return "destination";
    const img = await get(photo, "image/jpeg,image/png,image/webp", 2000000);
    const mime = img.response.headers.get("content-type");
    if (!/^image\/(png|jpeg|webp)\b/i.test(mime)) return "image";
    inspectImage(img.body, mime);
    return "verified";
  } catch (error) {
    if (error.message === "probe_budget") return "deferred";
    return "unverified";
  }
}

// Explicitly approved research only. These adapters emit sample counts, never
// animal records, adoption assertions, credential references or publication grants.
export async function sampleIntegrations({ env, history, now, request }) {
  let permissions;
  try { permissions = JSON.parse(env.INVENTORY_RESEARCH || "{}"); } catch { permissions = {}; }
  const samples = {};
  for (const provider of ["asm","nokill"]) {
    const grant = permissions?.[provider];
    const key = provider === "asm" ? env.INVENTORY_ASM_KEY : env.INVENTORY_NOKILL_KEY;
    const issued = Date.parse(grant?.issued), expires = Date.parse(grant?.expires);
    const scope = provider === "asm" ? grant?.account : grant?.state;
    if (typeof request !== "function" || grant?.action !== "aggregate-only" || grant?.verified !== true || !key ||
        typeof grant.reference !== "string" || !grant.reference.trim() ||
        !(issued <= now && now < expires && expires - issued <= 90 * DAY) ||
        typeof scope !== "string" || !(provider === "asm" ? /^[a-zA-Z0-9]{2,24}$/ : /^[A-Z]{2}$/).test(scope)) {
      samples[provider] = { status: "not_cleared" };
      continue;
    }
    const token = digest("integration:" + provider);
    if (history[token]?.until > now) {
      samples[provider] = { status: "deferred" };
      continue;
    }
    try {
      const opts = { redirect: "error", signal: AbortSignal.timeout(8000) };
      // ASM accepts form POST for the read-only json_adoptable_animals method.
      // Credentials stay out of query strings, logs, artifacts and redirects.
      const response = provider === "asm"
        ? await request("https://service.sheltermanager.com/asmservice", { ...opts, method: "POST",
          body: new URLSearchParams({ method: "json_adoptable_animals", account: scope, key }) })
        : await request("https://www.nokillnetwork.org/api/v1/pets?species=dog&limit=20&state=" + scope,
          { ...opts, headers: { Authorization: "Bearer " + key } });
      if (!response.ok) throw Error("blocked");
      const data = JSON.parse(await readBoundedBody(response, 2000000));
      const rows = provider === "asm" ? data : data.pets;
      if (!Array.isArray(rows) || !rows.length || rows.length > (provider === "asm" ? 500 : 20)) throw Error("schema");
      const ids = new Set();
      let dogs = 0;
      for (const row of rows) {
        const id = provider === "asm" ? row.ID : row.id;
        if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) throw Error("identity");
        ids.add(id);
        if (provider === "asm") {
          if (typeof row.SPECIESNAME !== "string") throw Error("species");
          if (row.SPECIESNAME.toLowerCase() === "dog") dogs++;
        } else {
          if (row.section !== "adoption" || row.country !== "US" || row.state !== scope || row.species !== "dog") throw Error("scope");
          dogs++;
        }
      }
      samples[provider] = { status: "authorized_sample", dogs };
      history[token] = { status: "candidate", until: now + 6 * DAY };
    } catch {
      samples[provider] = { status: "unverified" };
      history[token] = { status: "blocked", until: now + 28 * DAY };
    }
  }
  return samples;
}
