import test from "node:test";
import assert from "node:assert/strict";
import {
  authorizationFingerprint, createObservationWindow, planObservation, prepareScheduledObservations, requestBudgetForWindows,
  OBSERVATION_MARKER, MAX_OBSERVATION_ATTEMPTS, MAX_OBSERVATION_PROVIDER_REQUESTS,
} from "./privateObservationScheduler.mjs";

function fixture(now = Date.now()) {
  const id = "9056";
  const policy = {
    terms:"2026-11-24", reviewed:true,
    authorization:{ RG_RESCUEGROUPS_AUTHORIZATION_STATUS:"verified", RG_RESCUEGROUPS_AUTHORIZATION_ID:"synthetic-registration",
      RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT:new Date(now-60000).toISOString(),
      RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT:new Date(now-60000).toISOString(),
      RG_RESCUEGROUPS_AUTHORIZED_ACTIONS:"publication", RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS:id },
    organizations:{[id]:{display:true,images:true,probe:true,placement:"WI",website:"https://rescue.example",
      adoptionOrigins:["https://rescue.example"],imageOrigins:["https://cdn.example"],evidence:"synthetic scope",
      eligibility:{status:"verified",org_id:id,checked_at:new Date(now-30000).toISOString(),
        expires_at:new Date(now+7*86400000).toISOString(),evidence:"synthetic authenticated org-scoped availability"}}},
  };
  const selectedAt = now-60000;
  const selection={generated_at:new Date(selectedAt).toISOString(),selected:[{org_id:id,dog_count:18}]};
  const qualification={generated_at:new Date(now-30000).toISOString()};
  const source={id:"source-1",external_org_id:id,shelter_id:"shelter-1",enabled:false,publication_eligible:false};
  const org={org_id:id,state:"WI"};
  const window=createObservationWindow({source,org,selection,qualification,policy,now});
  const staged={...source,enabled:true,disabled_reason:OBSERVATION_MARKER,last_sync_status:"never",state:"WI"};
  return {now,id,policy,selection,qualification,source,org,window,staged};
}
function run(start, finish, count=18, overrides={}) {
  return {started_at:new Date(start).toISOString(),finished_at:new Date(finish).toISOString(),status:"success",
    fetched_count:count,filtered_count:count,failed_count:0,inserted_count:0,updated_count:0,stale_marked_count:0,
    roster_fingerprint:"a".repeat(64),...overrides};
}

test("a manager-qualified window is private, exact-scope, and expires at the earliest evidence deadline", () => {
  const f=fixture();
  assert.equal(f.window.status,"active");
  assert.equal(f.window.external_org_id,f.id);
  assert.equal(Date.parse(f.window.expires_at),Date.parse(f.selection.generated_at)+86400000);
  assert.equal(authorizationFingerprint(f.policy,f.id,"WI",f.now),f.window.authorization_fingerprint);
  assert.throws(()=>createObservationWindow({...f,source:{...f.source,enabled:true}}),/private_observation_window_evidence_invalid/);
});

test("the scheduler starts only a staged private source and defers the second run until 12 hours after finish", () => {
  const f=fixture();
  assert.equal(planObservation({window:f.window,source:f.staged,runs:[],policy:f.policy,now:f.now}).action,"run");
  const firstFinish=f.now+60_000;
  const first=run(f.now,firstFinish);
  const afterEleven=planObservation({window:{...f.window,attempts:1},source:{...f.staged,last_sync_status:"success",
    last_sync_attempt_at:first.started_at,last_successful_sync_at:first.finished_at},runs:[first],policy:f.policy,
    now:firstFinish+11*3600000});
  assert.equal(afterEleven.action,"defer");
  assert.equal(Date.parse(afterEleven.due_at),firstFinish+12*3600000);
  const due=planObservation({window:{...f.window,attempts:1},source:{...f.staged,last_sync_status:"success",
    last_sync_attempt_at:first.started_at,last_successful_sync_at:first.finished_at},runs:[first],policy:f.policy,
    now:firstFinish+12*3600000});
  assert.equal(due.action,"run");
});

test("two complete zero-write observations finish the window without changing source flags", () => {
  const f=fixture();
  const first=run(f.now,f.now+10000);
  const second=run(f.now+12*3600000+10001,f.now+12*3600000+20001);
  const source={...f.staged,last_sync_status:"success",last_sync_attempt_at:second.started_at,last_successful_sync_at:second.finished_at};
  assert.deepEqual(planObservation({window:{...f.window,attempts:2},source,runs:[second,first],policy:f.policy,
    now:Date.parse(second.finished_at)}),{action:"complete",reason:"two_complete_zero_write_observations_verified"});
  assert.equal(source.publication_eligible,false);
});

test("expired, out-of-scope, changed source, incomplete and overlapping windows fail closed", () => {
  const f=fixture();
  assert.equal(planObservation({window:{...f.window,expires_at:new Date(f.now-1).toISOString()},source:f.staged,
    runs:[],policy:f.policy,now:f.now}).action,"expire");
  assert.equal(planObservation({window:f.window,source:{...f.staged,publication_eligible:true},runs:[],policy:f.policy,now:f.now}).action,"revoke");
  assert.equal(planObservation({window:f.window,source:{...f.staged,external_org_id:"1000"},runs:[],policy:f.policy,now:f.now}).action,"revoke");
  assert.equal(planObservation({window:f.window,source:{...f.staged,last_sync_status:"running"},runs:[],policy:f.policy,now:f.now}).action,"defer");
  const bad=run(f.now,f.now+1000,18,{updated_count:1});
  assert.equal(planObservation({window:{...f.window,attempts:1},source:{...f.staged,last_sync_status:"success",
    last_sync_attempt_at:bad.started_at,last_successful_sync_at:bad.finished_at},runs:[bad],policy:f.policy,
    now:f.now+2*3600000}).action,"expire");
});

test("authorization expiry, revocation, changed scope and attempt limits stop requests", () => {
  const f=fixture();
  const revoked=structuredClone(f.policy); revoked.authorization.RG_RESCUEGROUPS_AUTHORIZATION_STATUS="revoked";
  assert.equal(planObservation({window:f.window,source:f.staged,runs:[],policy:revoked,now:f.now}).action,"revoke");
  const expiredEligibility=structuredClone(f.policy);
  expiredEligibility.organizations[f.id].eligibility.expires_at=new Date(f.now-1).toISOString();
  assert.equal(planObservation({window:f.window,source:f.staged,runs:[],policy:expiredEligibility,now:f.now}).action,"revoke");
  const wrongEligibilityScope=structuredClone(f.policy);
  wrongEligibilityScope.organizations[f.id].eligibility.org_id="9057";
  assert.equal(planObservation({window:f.window,source:f.staged,runs:[],policy:wrongEligibilityScope,now:f.now}).action,"revoke");
  const changed=structuredClone(f.policy); changed.organizations[f.id].website="https://other.example";
  assert.equal(planObservation({window:f.window,source:f.staged,runs:[],policy:changed,now:f.now}).action,"revoke");
  assert.equal(planObservation({window:{...f.window,attempts:MAX_OBSERVATION_ATTEMPTS},source:f.staged,runs:[],
    policy:f.policy,now:f.now}).action,"expire");
  assert.equal(requestBudgetForWindows(2),MAX_OBSERVATION_PROVIDER_REQUESTS);
  assert.ok(MAX_OBSERVATION_PROVIDER_REQUESTS<=64);
  assert.throws(()=>requestBudgetForWindows(3),/window_limit/);
});

test("partial, failed, or nonzero-write observations cannot complete the pair",()=>{
  const f=fixture();
  const incomplete=run(f.now,f.now+1000,18,{status:"partial",filtered_count:12});
  assert.notEqual(planObservation({window:{...f.window,attempts:1},source:f.staged,runs:[incomplete],
    policy:f.policy,now:f.now+2*3600000}).action,"complete");
  const written=run(f.now,f.now+1000,18,{inserted_count:1});
  assert.equal(planObservation({window:{...f.window,attempts:1},source:f.staged,runs:[written],
    policy:f.policy,now:f.now+2*3600000}).action,"expire");
});

function schedulerClient(f, claimWins=true) {
  const updates=[];
  const windowId=f.window.id||"window-1";
  const client={from(table){
    const state={table,filters:[],update:null};
    const query={
      select(){return query;}, order(){return query;}, limit(){return query;},
      eq(field,value){state.filters.push([field,value]);return query;},
      update(value){state.update=value;updates.push({table,value});return query;},
      maybeSingle(){return Promise.resolve({data:claimWins?{id:windowId}:null,error:null});},
      then(resolve,reject){
        let data=[];
        if(table==="expansion_observation_windows") data=[{...f.window,id:windowId}];
        if(table==="ingestion_sources") data=[{...f.staged,shelters:{state:"WI"}}];
        return Promise.resolve({data,error:null}).then(resolve,reject);
      }
    };
    return query;
  }};
  return {client,updates};
}

test("scheduled observation claiming is compare-and-set and skips a window when another run wins",async()=>{
  const f=fixture();
  const env={VITE_SUPABASE_URL:"https://db.example",SUPABASE_SERVICE_ROLE_KEY:"synthetic-service-key",
    RESCUEGROUPS_API_KEY:"synthetic-provider-key",RG_PILOT_PUBLIC_POLICY:JSON.stringify(f.policy)};
  const winner=schedulerClient(f,true);
  const accepted=await prepareScheduledObservations({env,now:f.now,createDbClient:()=>winner.client});
  assert.deepEqual(accepted.orgIds,[f.id]);
  assert.equal(winner.updates.length,1);
  assert.equal(winner.updates[0].value.attempts,1);
  const loser=schedulerClient(f,false);
  const skipped=await prepareScheduledObservations({env,now:f.now,createDbClient:()=>loser.client});
  assert.deepEqual(skipped.orgIds,[]);
});
