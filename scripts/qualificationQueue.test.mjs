import assert from "node:assert/strict";
import test from "node:test";
import {collect,remember,plan} from "./qualificationQueue.mjs";
import {summarizeLeads,prioritize,privateProgress,schedulerUsage,usageLines} from "./expansionPriorities.mjs";
import {listingQuality} from "./expansionQualification.mjs";

const now=Date.now(), at=new Date(now-10000).toISOString();
const grant={placement:"OH",evidence:"test",website:"https://example.org/",display:true,images:true,
  probe:true,adoptionOrigins:["https://example.org"],imageOrigins:["https://example.org"]};
const policy={terms:"2026-11-24",reviewed:true,identityReadComplete:true,organizations:{"12":grant},
  authorization:{RG_RESCUEGROUPS_AUTHORIZATION_STATUS:"verified",RG_RESCUEGROUPS_AUTHORIZATION_ID:"test",
    RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT:at,RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS:"12",
    RG_RESCUEGROUPS_AUTHORIZED_ACTIONS:"discovery,dry-run"}};
const lead={state:"OH",org_id:"12",qualified:true,already_known:false,identity_issue_count:0,duplicate_animal_count:0};
const survey=(...organizations)=>({status:"complete",remaining_states:[],organizations});
const coverage={verification:{status:"verified",reference_timestamp:at},realistic_matching:{diagnostics:{counts:{X:0}}},
  nationwide_coverage:{state_inventory:Array.from({length:50},(_,i)=>({state:i?String(i):"OH",public_dogs:i,
    scenarios_without_suitable_matches:128,scenarios_without_strong_matches:128}))}};
const batch=reasons=>({mode:"read_only",coverage_at:at,generated_at:at,baseline:100,candidates:[
  {...lead,reasons,verified:reasons.length?0:8,raw:15,aligned:15,withheld:{}}]});

test("deduplicate across partitions and export only state totals",()=>{
  assert.deepEqual(collect([survey(lead),survey(lead)]),[]);
  const rows=collect([survey(lead,{...lead,org_id:"13",already_known:true})]);
  const seed=summarizeLeads(rows,at);
  assert.equal(seed.total,1);
  assert.deepEqual(Object.keys(seed.states.OH),["leads","unassessed"]);
  assert.equal(prioritize(seed,coverage)[0].empty,true);
  assert.deepEqual(prioritize(seed,{...coverage,verification:null}),[]);
});
test("unchanged rights holds survive expiry and unrelated policy changes",()=>{
  const rows=collect([survey(lead)]);
  assert.equal(plan(rows,policy,coverage,now).length,1);
  remember(rows,batch(["website_mismatch"]),policy);
  assert.equal(plan(rows,policy,coverage,now).length,0);
  const edited=structuredClone(policy);
  edited.organizations["99"]=grant;
  assert.equal(plan(rows,edited,coverage,now).length,0);
  edited.organizations["12"].website="https://new.example.org";
  assert.equal(plan(rows,edited,coverage,now).length,1);
  edited.authorization.RG_RESCUEGROUPS_AUTHORIZED_ACTIONS="discovery";
  assert.equal(plan(rows,edited,coverage,now).length,0);
  assert.throws(()=>plan(rows,policy,coverage,now+86400000),/stale/);
});
test("passing checks do not grant eligibility or automatic renewal and weak results cool down",()=>{
  for(const reasons of [[],["low_impact"]]){
    const rows=collect([survey(lead)]);
    remember(rows,batch(reasons),policy);
    const entry=rows[0].history[0];
    assert.equal(entry.eligibility,"unverified");
    assert.equal(plan(rows,policy,coverage,now).length,0);
    assert.equal(entry.recheck,reasons.length?"roster_after_cooldown":"fresh_staging_decision");
    assert.ok(Date.parse(entry.expires)<=now+86400000);
  }
});
test("quality counts explicit negatives, not guesses, and requires attribution",()=>{
  const org={name:"Shelter",org_id:"12",organization_url:grant.website};
  assert.deepEqual(listingQuality([{description:"a".repeat(81),good_with_cats:false,shelter_name:org.name,
    shelter_website:grant.website,rescuegroups_org_id:"12",adoption_url:"https://example.org/1"},
    {good_with_kids:"unknown",description:"short"}],org),
    {substantive_bios:1,structured_household_evidence:1,attributed:1});
});
test("scheduler usage excludes manual runs and untrusted repositories",()=>{
  const run={event:"schedule",path:".github/workflows/private-rescuegroups-observations.yml",status:"completed",
    head_branch:"main",head_repository:{id:42},repository:{id:42},run_started_at:at,updated_at:new Date(now).toISOString(),conclusion:"success"};
  const u=schedulerUsage({workflow_runs:[run,{...run,event:"workflow_dispatch"},{...run,head_repository:{id:21}}]},42,now);
  assert.deepEqual(u,{sample:1,success:1,seconds:10});
  assert.match(usageLines(u)[0],/Idle/);
  assert.equal(privateProgress({sources:[{enabled:true,publication_eligible:false,status:"success",fetched_count:40}]}).fetched,40);
  assert.equal(privateProgress({sources:[{enabled:true,publication_eligible:false,status:"success"}]}),null);
});
