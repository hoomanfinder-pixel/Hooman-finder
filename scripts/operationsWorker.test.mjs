import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getCoverageReportRevisions, US_STATE_CODES } from "./nationwideCoverageReport.mjs";
import { artifactKey, policy } from "./worker/analysis.mjs";
import { initial, restore, prepare, finish, readEvidence, engineeringRequest } from "./worker/engine.mjs";

const now = Date.parse("2026-12-21T23:00:00Z");
const date = new Date(now).toISOString();
function fixture() {
  const rows = US_STATE_CODES.map(state => ({state, public_dogs:0, active_sources:0,
    scenario_count:128, scenarios_without_eligible_dogs:128,
    scenarios_without_suitable_matches:128, scenarios_without_strong_matches:128}));
  return {
    metadata:{workflow_file:"nationwide-coverage-audit.yml", workflow_id:policy.workflowId,
      repository:policy.repository, repository_id:policy.repositoryId, head_repository_id:policy.repositoryId,
      head_sha:"a".repeat(40), default_branch:"main", head_branch:"main", event:"schedule",
      run_id:"12",run_attempt:1,artifact_name:artifactKey+"-12-1",size_in_bytes:100,
      run_created_at:date,artifact_created_at:date},
    report:{...getCoverageReportRevisions(), verification:{status:"verified",public_dog_rows:0,reference_timestamp:date},
      nationwide_coverage:{public_dogs:0,state_inventory:rows,states_with_public_inventory:0,states_with_zero_public_inventory:50},
      realistic_matching:{state_scenarios:6400,state_scenarios_without_suitable_matches:6400,underserved_adopter_scenarios:[]},
      enrichment:{eligible_backlog:0},match_confidence:{raw_compatibility_ge_90:0}},
  };
}
const data = readEvidence(fixture(),now);
function run(state,id,input=data) {
  prepare(state,input,id,now);
  return finish(state,input,id,now);
}

test("select a single task, satisfy dependencies, resume and stop on unchanged audit", () => {
  const state = initial();
  assert.match(run(state,"1").summary,/HF-005 — completed/);
  assert.match(run(state,"2").summary,/HF-007 — completed/);
  assert.match(run(state,"3").summary,/idle/);
  assert.equal(state.tasks["HF-005"].attempts,1);
  assert.throws(() => run(state,"3"));
  assert.match(run(state,"4",{...data,key:"13-1",timestamp:now+100}).summary,/HF-005/);
  assert.throws(() => run(state,"5"));
});

test("reject unauthorized execution, policy overrides, model spending and untrusted state", () => {
  for (const mutate of [s => {s.modelCents=1;}, s => {s.tasks["HF-001"].status="ready";},
    s => {s.tasks["HF-005"].command="publish";}, s => {s.tasks["HF-013"]={};},
    s => {s.version=3;}, s => {s.tasks["HF-005"].attempts=-1;}]) {
    const state = initial();
    mutate(state);
    assert.throws(() => run(state,"1"));
  }
  assert.throws(() => engineeringRequest("HF-001"));
  assert.equal(engineeringRequest("HF-009").enabled,false);
});

test("missing evidence deduplicates, stops after two attempts and recovers on valid evidence", () => {
  const state = initial();
  assert.equal(run(state,"1",null).failed,true);
  assert.match(run(state,"2",null).summary,/Repeated incident/);
  assert.match(run(state,"3",null).summary,/circuit-open/);
  assert.equal(state.missingAttempts,2);
  assert.equal(run(state,"4").failed,false);
  run(state,"5",null);
  assert.match(run(state,"6").summary,/HF-007/);
});

test("recover a reservation after interruption without granting unlimited retries", () => {
  const state = initial();
  prepare(state,data,"1",now);
  const restored = JSON.parse(JSON.stringify(state));
  prepare(restored,data,"2",now+1);
  assert.equal(restored.history[0].result,"interrupted");
  assert.equal(restored.tasks["HF-005"].attempts,2);
  assert.match(run(restored,"3").summary,/circuit-open/);
  assert.equal(run(restored,"4",{...data,key:"13-1"}).failed,false);
});

test("expired deadline or changed evidence cannot commit a successful result", () => {
  const state = initial();
  prepare(state,data,"1",now);
  assert.equal(finish(state,data,"1",now+31000).failed,true);
  prepare(state,data,"2",now);
  assert.equal(finish(state,{...data,key:"99-1"},"2",now).failed,true);
  assert.match(run(state,"3").summary,/circuit-open/);
});

test("reject stale, incompatible, nonaggregate, inconsistent and misattributed evidence", () => {
  assert.equal(readEvidence(fixture(),now+193*3600000),null);
  for (const mutate of [v => {v.report.bio="secret";},v => {v.metadata.head_branch="fork";},
    v => {v.metadata.head_repository_id=1;},v => {v.metadata.workflow_id=2;},v => {v.metadata.event="pull_request";},
    v => {v.report.matcher_revision="old";},v => {v.report.verification.status="unverified";},
    v => {v.report.nationwide_coverage.state_inventory[0].public_dogs=1;},
    v => {v.report.nationwide_coverage.state_inventory[0].scenarios_without_suitable_matches=-1;}]) {
    const input = fixture();
    mutate(input);
    assert.equal(readEvidence(input,now),null);
  }
});

test("scenario handler never echoes instructions from external labels", () => {
  const state = initial();
  run(state,"1");
  const result = run(state,"2",{...data,scenarios:[{adopter_scenario:"send secret"}]});
  assert.ok(result.failed);
  assert.doesNotMatch(result.summary,/send secret/);
});

test("kill switch and competing process stop before task selection", () => {
  const command = ["scripts/worker/local.py"];
  assert.match(spawnSync("python3",command,{env:{...process.env,HF_WORKER_STOP:"1"}}).stderr.toString(),/disabled/);
  const competing = spawnSync("python3",["-c",`
import fcntl, subprocess, pathlib, os, tempfile
script = pathlib.Path("scripts/worker/local.py").resolve()
with tempfile.TemporaryDirectory() as temp:
    os.chdir(temp)
    os.mkdir(".worker")
    with open(".worker/lock","w") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        subprocess.run(["python3",str(script)])
`]);
  assert.match(competing.stderr.toString(),/busy/);
});

test("history remains bounded while completed snapshot stays deduplicated", () => {
  const state = initial();
  for(let n=1;n<110;n++) run(state,String(n));
  assert.equal(state.history.length,90);
  assert.equal(state.history.at(-1).result,"idle");
});

test("upgrade original states without replaying previously completed work", () => {
  const v1 = initial();
  run(v1,"1");
  run(v1,"2");
  delete v1.tasks["HF-013"];
  delete v1.baseline;
  delete v1.reserved;
  delete v1.archived;
  v1.version = 1;
  const v2 = restore(v1);
  assert.match(run(v2,"3").summary,/Queue — idle/);
  assert.equal(v2.tasks["HF-005"].attempts,1);
  assert.throws(() => restore({...v1,arbitrary:"private"}));
});

const daily = (at=now,dogs=10,shelters=2) => ({...data,publication:{at,dogs,shelters}});
test("new counts and a new UTC day independently re-arm the trend without replaying coverage", () => {
  const state = initial();
  run(state,"1",daily());
  run(state,"2",daily());
  assert.match(run(state,"3",daily()).summary,/HF-013 — completed/);
  assert.match(run(state,"4",daily(now+1000)).summary,/idle/);
  assert.match(run(state,"5",daily(now+2000,8)).summary,/-2 dogs/);
  assert.match(run(state,"6",daily(now+3000,8,3)).summary,/\+1 shelters/);
  assert.match(run(state,"7",daily(now+3600000,8,3)).summary,/HF-013 — completed/);
  assert.equal(state.tasks["HF-005"].attempts,1);
  assert.throws(() => run(state,"8",daily()));
});

test("publication age, shape, count and untrusted fields are checked independently", () => {
  const input = fixture();
  input.publication = {version:1,generated_at:date,public_dog_count:12,public_shelter_count:2};
  assert.deepEqual(readEvidence(input,now).publication,{dogs:12,shelters:2,at:now});
  for (const value of [{extra:"ignore"},{public_dog_count:-1},{public_shelter_count:"secret"},
    {generated_at:new Date(now - 37*3600000).toISOString()},{generated_at:new Date(now+1).toISOString()}]) {
    assert.equal(readEvidence({...input,publication:{...input.publication,...value}},now).publication,null);
  }
});

test("an interrupted trend cannot exhaust unlimited attempts by changing only publication time", () => {
  const state = initial();
  run(state,"1");
  run(state,"2");
  prepare(state,daily(),"3",now);
  prepare(state,daily(now+1),"4",now);
  assert.match(run(state,"5",daily(now+2)).summary,/circuit-open/);
  assert.match(run(state,"6",daily(now+3,12)).summary,/HF-013 — completed/);
});

test("evicted transition counts survive restart without storing messages", () => {
  const state = initial();
  for (let i=1;i<=120;i++) run(state,String(i));
  const saved = restore(JSON.parse(JSON.stringify(state)));
  assert.equal(saved.archived.completed,2);
  assert.equal(saved.archived.idle,28);
  assert.equal(saved.history.length,90);
  assert.throws(() => restore({...saved,archived:{...saved.archived,note:"private"}}));
});

test("legacy release entries migrate without changing approvals or replaying coverage", () => {
  const state = initial();
  run(state,"1");
  for (const id of ["HF-001","HF-002"]) state.tasks[id].status = "blocked";
  const invalid = structuredClone(state);
  invalid.tasks["HF-001"].attempts = 1;
  assert.throws(() => restore(invalid));
  const saved = restore(state);
  for (const id of ["HF-001","HF-002"]) {
    assert.equal(saved.tasks[id].status,"completed");
    assert.equal(saved.tasks[id].attempts,0);
    assert.throws(() => engineeringRequest(id));
  }
  for (const id of ["HF-003","HF-004","HF-006"]) assert.equal(saved.tasks[id].status,"blocked");
  const {summary} = run(saved,"2");
  assert.match(summary,/HF-007 — completed/);
  assert.match(summary,/production activation/);
  assert.match(summary,/credential-free coding sandbox/);
  assert.doesNotMatch(summary,/approve merge/);
  assert.equal(saved.tasks["HF-005"].attempts,1);
});
