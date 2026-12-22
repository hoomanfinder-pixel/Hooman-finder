import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getCoverageReportRevisions, US_STATE_CODES } from "./nationwideCoverageReport.mjs";
import { artifactKey, policy } from "./worker/analysis.mjs";
import { initial, prepare, finish, readEvidence, engineeringRequest } from "./worker/engine.mjs";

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
    s => {s.version=2;}, s => {s.tasks["HF-005"].attempts=-1;}]) {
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
