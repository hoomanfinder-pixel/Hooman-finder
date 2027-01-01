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


import {authorizationFingerprint} from "./privateObservationScheduler.mjs";
import {verifyInventoryChecks} from "./productionIncidents.mjs";

function observed() {
  const {input,pins}=fixture();
  const policy={terms:"2026-11-24",reviewed:true,
    authorization:{RG_RESCUEGROUPS_AUTHORIZATION_STATUS:"verified",RG_RESCUEGROUPS_AUTHORIZATION_ID:"test",
      RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT:at(1440),RG_RESCUEGROUPS_AUTHORIZED_ACTIONS:"publication",
      RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS:"39"},
    organizations:{"39":{display:true,images:true,probe:true,placement:"IA",evidence:"test",website:"https://example.org",
      adoptionOrigins:["https://example.org"],imageOrigins:["https://example.org"],
      eligibility:{status:"verified",org_id:"39",checked_at:at(1440),expires_at:at(-1440),evidence:"test"}}}};
  const selection={generated_at:at(1100),selected:[{org_id:"39",state:"IA",dog_count:40,name:"Private"}]};
  const registry={id:"private",external_org_id:"39",shelter_id:"s",display_name:"Private",enabled:true,
    publication_eligible:false,exposed:0,last_sync_status:"success",last_sync_attempt_at:at(200),last_successful_sync_at:at(199)};
  input.sync.generated_at=at(600);
  input.sync.sources[1].last_successful_sync_at=input.snapshot.sources[1].last_successful_sync_at=at(602);
  for(const row of input.completed){row.started_at=at(603);row.finished_at=at(602);}
  input.monitoring.checks.push({name:"RescueGroups source: Private",status:"pass"});
  input.sync.sources.push({source:"Private",enabled:true,status:"deferred",publication_eligible:false,
    last_successful_sync_at:at(950),deferred_until:at(230),error_category:"private_observation_interval_pending",
    fetched_count:0,inserted_count:0,updated_count:0,failed_count:0});
  input.snapshot.sources.push({...registry});
  for(const start of [200,951]) input.completed.push({ingestion_source_id:"private",status:"success",
    started_at:at(start),finished_at:at(start-1),fetched_count:40,filtered_count:40,inserted_count:0,
    updated_count:0,stale_marked_count:0,failed_count:0,roster_fingerprint:hash(start)});
  input.observation={selection,policy,registry,window:{status:"observations_complete",attempts:2,selected_dog_count:40,
    source_id:"private",shelter_id:"s",external_org_id:"39",selection_fingerprint:hash(selection),
    authorization_fingerprint:authorizationFingerprint(policy,"39","IA",now),selection_generated_at:at(1100),expires_at:at(-210)}};
  return {input,pins};
}
test("a complete independent pair can bridge an intentional daily deferral only with current window evidence",()=>{
  const {input,pins}=observed();
  assert.equal(assessReadiness(input,pins).inventory_ready,true);
  assert.throws(()=>verifyInventoryChecks(input),/private_interval_unverified/);
  for (const change of [
    x=>delete x.observation,x=>x.observation.window.status="revoked",x=>x.observation.window.expires_at=at(1),
    x=>x.observation.registry.last_sync_attempt_at=at(201),x=>x.observation.window.selection_fingerprint=hash(99),
    x=>x.completed[2].started_at=at(231),x=>x.completed[3].filtered_count--,x=>x.completed[2].updated_count++,
    x=>x.completed[3].roster_fingerprint=null,x=>x.sync.sources[2].fetched_count++,x=>x.sync.sources[2].publication_eligible=true,
    x=>x.snapshot.sources[2].exposed++,x=>x.monitoring.checks.at(-1).status="fail",
    x=>x.completed[1].finished_at=at(120),x=>x.sync.sources[2].deferred_until=at(231)
  ]){
    const altered=structuredClone(input);
    change(altered);
    assert.throws(()=>assessReadiness(altered,pins));
  }
});
test("a current private interval cannot excuse an expired or exposed source",()=>{
  const {input}=observed();
  input.snapshot.sources[2].last_successful_sync_at=at(950);
  input.now=now-300*60000;
  input.snapshot.checked_at=input.monitoring.checkedAt=at(301);
  assert.equal(verifyInventoryChecks(input)[2].deferred,true);
  input.snapshot.sources[2].exposed=1;
  assert.throws(()=>verifyInventoryChecks(input),/private_interval/);
});
