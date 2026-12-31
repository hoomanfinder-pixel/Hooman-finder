import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assessReadiness } from "./expansionReadiness.mjs";
import { reconcile, checkObservations } from "./pilot-observations.cjs";

const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const now = Date.now();
const at = minutes => new Date(now - minutes * 60000).toISOString();

test("small turnover requires individual overlap even when the total stays constant", () => {
  const original = Array.from({ length:40 }, (_,i) => hash(i));
  const current = original.slice(1);
  assert.deepEqual(reconcile(original,current,40), { previous:40,current:39,retained:39,removed:1,added:0 });
  assert.equal(reconcile(original,[...current,hash("changed")],40).added,1);
  assert.throws(() => reconcile(original,original.slice(5),40), /staged_roster_changed/);
  assert.throws(() => reconcile(original,original.map(x=>hash(x)),40), /staged_roster_changed/);
  assert.throws(() => reconcile(original,[...current,current[0]],40), /invalid_roster/);
  assert.throws(() => reconcile(current,current,40), /invalid_roster/);
});

test("12 hours is measured finish to start inside one unextended 24-hour window", () => {
  const selection = {generated_at:at(800),selected:[{dog_count:40}]};
  const source = {last_sync_status:"success",last_sync_attempt_at:at(4),last_successful_sync_at:at(3)};
  const run = start => ({started_at:at(start),finished_at:at(start-1),status:"success",fetched_count:40,
    filtered_count:40,updated_count:0,inserted_count:0,failed_count:0,stale_marked_count:0});
  const verify = (minutes,interval=720) => checkObservations([run(4),run(minutes)],source,selection,interval,now);
  assert.equal(verify(725).elapsed_ms,43200000);
  assert.throws(()=>verify(724.99),/pending/);
  assert.throws(()=>verify(725,719),/required/);
  assert.throws(()=>verify(801),/two_observations_required/);
  selection.generated_at = at(1440);
  assert.throws(()=>verify(725),/selection_invalid/);
});

function fixture() {
  const names = ["Held", "Active"];
  const required = ["RescueGroups sync freshness", "Production homepage", "Essential quiz", "Quiz-to-results journey",
    "Matched dog profile", "Official adoption destination", "Critical JavaScript exceptions",
    "Matched listing freshness", "Representative dog profiles", "Read-only monitoring"];
  const monitoring = { checkedAt:at(1),baseUrl:"https://hoomanfinder.com",sync_run:"123",sync_attempt:1,
    externalLinks:[{status:"reachable"}],checks:[...required.map(name=>({name,status:"pass"})),
      ...names.map((name,i)=>({name:"RescueGroups source: "+name,status:i?"pass":"fail"}))] };
  const sync = {schema_version:1,repository:"hoomanfinder-pixel/Hooman-finder",run_id:"123",run_attempt:1,generated_at:at(10),
    sources:names.map((source,i)=>({source,status:i?"success":"partial",enabled:true,error_category:i?null:"unverified_empty_roster",
      last_successful_sync_at:i?at(12):at(6000),fetched_count:i,inserted_count:0,updated_count:0,failed_count:0}))};
  const snapshot = { checked_at:at(1),rows:1,stale:0,sitemap:[0,1].map(()=>({count:1,extra:0,missing:0})),
    sources:sync.sources.map((s,i)=>({ id:String(i),external_org_id:String(i+1),display_name:s.source,enabled:true,
      publication_eligible:true,exposed:i,last_successful_sync_at:s.last_successful_sync_at,last_sync_status:s.status })) };
  const completed = sync.sources.map((s,i)=>({ ...s, ingestion_source_id:String(i),started_at:at(13),finished_at:at(12),
    stale_marked_count:0,filtered_count:0 }));
  const stuck = {...completed[0],id:"old",status:"running",started_at:at(8000),finished_at:null};
  const pins = {partial:new Map([[hash(["0","1",at(6000),true]),37]]),stuck:new Set([hash(["old","0",at(8000)])])};
  return { input:{monitoring,sync,snapshot,completed,running:[stuck],staleCandidates:[],now}, pins };
}

test("reviewed containment is independent of the original monitoring failures", () => {
  const { input, pins } = fixture();
  const before = structuredClone(input);
  const result = assessReadiness(input,pins);
  assert.equal(result.inventory_ready,true);
  assert.deepEqual(result.monitoring.map(c=>c.status),["fail","pass","fail"]);
  assert.deepEqual(input,before);
  assert.throws(()=>assessReadiness(input), /uncontained/);
});

test("readiness fails on exposure, new failures, partial reads, stale proof, broken matches or writes", () => {
  for (const change of [
    x=>x.snapshot.sources[0].exposed++, x=>x.snapshot.stale++, x=>x.snapshot.sitemap[1].extra++,
    x=>x.monitoring.checks[3].status="fail", x=>x.monitoring.externalLinks[0].status="blocked",
    x=>x.monitoring.checkedAt=at(16), x=>x.running[0].id="other", x=>x.running[0].updated_count++,
    x=>x.completed.pop(), x=>x.completed[0].stale_marked_count++, x=>x.sync.sources[0].error_category="timeout",
    x=>x.snapshot.sources[0].publication_eligible=false, x=>x.sync.sources[0].fetched_count++,
    x=>x.snapshot.sources.pop()
  ]) {
    const { input, pins } = fixture();
    change(input);
    assert.throws(()=>assessReadiness(input,pins));
  }
});

test("small changes in complete observations are bounded separately from individual evidence", () => {
  const selection = {generated_at:at(800),selected:[{dog_count:40}]};
  const source = {last_sync_status:"success",last_sync_attempt_at:at(4),last_successful_sync_at:at(3)};
  const run = (start,count) => ({started_at:at(start),finished_at:at(start-1),status:"success",fetched_count:count,
    filtered_count:count,updated_count:0,inserted_count:0,failed_count:0,stale_marked_count:0});
  const check = (a,b) => checkObservations([run(4,a),run(730,b)],source,selection,720,now);
  assert.equal(check(39,40).runs[0].filtered_count,39);
  assert.throws(()=>check(35,40),/mismatch/);
  assert.throws(()=>check(44,36),/mismatch/);
});
