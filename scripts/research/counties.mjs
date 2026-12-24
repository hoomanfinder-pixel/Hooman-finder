// Internal qualification only. Never dereference a feed link, retain a row or infer placement.
import { createHash } from "node:crypto";
import { probeBudget } from "../inventoryProviders.mjs";

const feeds = {
  MD: {
    host:"data.montgomerycountymd.gov", dataset:"e54u-qx42", id:"animalid", url:"url",
    fields:"animalid,animaltype,url", filter:"animaltype='DOG'", terms:"terms-of-use",
  },
  WA: {
    host:"data.kingcounty.gov", dataset:"yaai-7frk", id:"animal_id", url:"link",
    fields:"animal_id,animal_type,record_type,link,current_location",
    filter:"animal_type='Dog' AND record_type='ADOPTABLE'", terms:"terms",
  },
};
const ensure = ok => { if (!ok) throw Error("unverified county snapshot"); };
const hash = body => createHash("sha256").update(body).digest("hex");

export function summarize(state, records) {
  ensure(Object.hasOwn(feeds,state) && Array.isArray(records) && records.length > 0 && records.length <= 250);
  const {id,url} = feeds[state];
  const ids = new Set();
  const totals = {dogs:records.length, profilePattern:0, imageOnly:0, generalPage:0, other:0, fosterGeneral:0};
  for (const r of records) {
    ensure(state === "MD" ? r.animaltype === "DOG" :
      r.animal_type === "Dog" && r.record_type === "ADOPTABLE");
    const key = r[id];
    ensure(typeof key === "string" && /^A[0-9]{6}$/.test(key) && !ids.has(key));
    ids.add(key);
    const link = r[url]?.url;
    if (state === "WA" && link === "https://petharbor.com/pet.asp?uaid=KING." + key) {
      totals.profilePattern++;
    } else if (state === "WA" && link === "https://kingcounty.gov/en/dept/executive-services/animals-pets-pests/regional-animal-services/overview-about") {
      totals.generalPage++;
      if (typeof r.current_location === "string" && /foster/i.test(r.current_location)) totals.fosterGeneral++;
    } else if (state === "MD" && typeof link === "string" && /^http:\/\/www\.petharbor\.com\/get_image\.asp\?/.test(link)) {
      totals.imageOnly++;
    } else totals.other++;
  }
  return totals;
}

export async function collect(state, get = probeBudget().get, now = Date.now) {
  ensure(Object.hasOwn(feeds,state));
  const f = feeds[state];
  const root = "https://" + f.host;
  const metadata = root + "/api/views/" + f.dataset + ".json";
  const api = root + "/resource/" + f.dataset + ".json";
  const query = new URLSearchParams({$select:f.fields + ",:updated_at as refreshed",
    $where:f.filter,$order:f.id,$limit:"251"});
  const url = api + "?" + query;
  async function read(path) {
    const {body} = await get(path,"application/json",500000);
    ensure(body.length > 0 && body.length <= 500000);
    return {data:JSON.parse(body), sha256:hash(body)};
  }
  const first = await read(metadata);
  const countUrl = api + "?" + new URLSearchParams({$select:"count(*) as total",$where:f.filter});
  const count = await read(countUrl);
  const rows = await read(url);
  ensure(Array.isArray(count.data) && count.data.length === 1 &&
    count.data[0].total === String(rows.data.length));
  const last = await read(metadata);
  for (const {data} of [first,last]) {
    ensure(data.id === f.dataset && data.licenseId === "PUBLIC_DOMAIN" &&
      Number.isSafeInteger(data.rowsUpdatedAt) && data.rowsUpdatedAt === first.data.rowsUpdatedAt &&
      data.tableId === first.data.tableId && Number.isSafeInteger(data.tableId));
  }
  const totals = summarize(state,rows.data);
  const observed = now();
  const updated = first.data.rowsUpdatedAt * 1000;
  // Feed publication time is not an individual availability guarantee.
  const stamps = rows.data.map(row => Date.parse(row.refreshed));
  ensure(stamps.every(at => Number.isFinite(at) && at <= observed && observed-at <= 6*3600000) &&
    updated <= observed && observed-updated <= 6*3600000);
  return {state, dataset:f.dataset, metadata, url, countUrl, terms:root + "/" + f.terms,
    observed:new Date(observed).toISOString(), updated:new Date(updated).toISOString(),
    oldestRow:new Date(Math.min(...stamps)).toISOString(), newestRow:new Date(Math.max(...stamps)).toISOString(),
    licenseLabel:"PUBLIC_DOMAIN", table:first.data.tableId,
    sha256:{before:first.sha256, count:count.sha256, rows:rows.sha256, after:last.sha256}, ...totals,
    independentlyVerifiedDestinations:0, publishable:0};
}

// Offline mixed-feed rehearsal. A derived view never adds inventory or overrides its parent.
// Apply the original query predicates before validating identities within each feed.
export function rehearse(entries) {
  ensure(Array.isArray(entries) && entries.length <= 500);
  const grouped = {MD:[], WA:[]};
  for (const {dataset,row} of entries) {
    if (dataset === "hxcc-uvd2" || dataset === "ytc8-tcih") continue;
    if (dataset === feeds.MD.dataset) {
      if (row.animaltype === "DOG") grouped.MD.push(row);
    } else {
      ensure(dataset === feeds.WA.dataset);
      if (row.record_type === "ADOPTABLE" && row.animal_type === "Dog") grouped.WA.push(row);
    }
  }
  return Object.fromEntries(Object.entries(grouped).filter(([,rows]) => rows.length)
    .map(([state,rows]) => [state,summarize(state,rows)]));
}

// Pure, synthetic rehearsal. Never emit IDs, mutate inventory or label a disappearance an adoption.
export function compareComplete(state, prior, next) {
  const keys = snapshot => {
    ensure(snapshot.complete === true && snapshot.rows.length === snapshot.expected);
    summarize(state,snapshot.rows);
    return new Set(snapshot.rows.map(row => row[feeds[state].id]));
  };
  const before = keys(prior);
  const after = keys(next);
  return {noLongerListed:[...before].filter(key => !after.has(key)).length,
    newlyListed:[...after].filter(key => !before.has(key)).length};
}
