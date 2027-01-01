import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { applyIncidentPolicy, classifyIncidents, weeklyTotals } from "./productionIncidents.mjs";
import { buildOperationsReport, buildWeeklyFounderBriefing, renderOperationsSummary } from "./operationsCoordinator.mjs";
import { inspectPublic, exactRows, readPublic } from "./publicContainment.mjs";

const hour = 3600000;
const now = Date.now() - 60000;
const iso = time => new Date(time).toISOString();
const names = ["Red Rescue", "Blue Rescue", "Green Rescue"];
const repo = "fixture/rescue";
const sha = "a".repeat(40);
const checkNames = ["RescueGroups sync freshness", "Production homepage", "Essential quiz", "Quiz-to-results journey",
  "Matched dog profile", "Official adoption destination", "Critical JavaScript exceptions", "Matched listing freshness",
  "Representative dog profiles", "Read-only monitoring"];
const check = (name, status = "pass") => ({ name, status, blocksAdoption: checkNames.slice(1,7).includes(name) });
function fixture(failed = [0], time = now) {
  const sources = names.map((source,i) => ({
    source, enabled: true, status: failed.includes(i) ? "partial" : "success",
    last_successful_sync_at: iso(failed.includes(i) ? now - 100 * hour : time - 6000),
    error_category: failed.includes(i) ? "unverified_empty_roster" : null,
    fetched_count: failed.includes(i) ? 0 : 1, inserted_count: 0, updated_count: 0, failed_count: 0,
  }));
  return {
    now: time, runId: "33", attempt: 1,
    previousState: { schema_version: 1, last_run_id: "11", generated_at: iso(time-hour), active_issues: [] },
    monitoring: { checkedAt: iso(time-1000), run_id: "33", run_attempt: 1, baseUrl: "https://hoomanfinder.com",
      sync_run: "22", sync_attempt: 1, checks: [...checkNames.map(n => check(n)),
        ...names.map((s,i) => check("RescueGroups source: " + s,failed.includes(i) ? "fail" : "pass"))] },
    sync: { schema_version: 1, run_id: "22", repository: repo, run_attempt: 1, head_sha: sha, generated_at: iso(time-5000), sources },
    snapshot: { checked_at: iso(time), rows: 1, stale: 0, sitemap: [0,1].map(() => ({count:1,extra:0,missing:0})),
      sources: sources.map((s,i) => ({id: String(i+1), external_org_id: String(100+i), display_name: s.source,
        enabled: true, publication_eligible: true, last_sync_status: s.status, last_successful_sync_at: s.last_successful_sync_at,
        exposed: i === 2 ? 1 : 0 })) },
  };
}
function next(input,failed=[0]) {
  const r = buildOperationsReport(input);
  applyIncidentPolicy(r,input);
  const other = fixture(failed,input.now+30000);
  other.previousState = r.state;
  other.runId = other.monitoring.run_id = String(Number(input.runId)+1);
  other.acknowledgements = r.state.notification_history.open.map(x=>x.ack).join(",");
  return other;
}
function critical(input) {
  const d = classifyIncidents(input);
  assert.equal(d.classification,"critical");
  assert.ok(d.alert);
  assert.deepEqual(d.recoveries,[]);
}
test("healthy inventory and a complete journey pass without a notification", () => {
  const d = classifyIncidents(fixture([]));
  assert.equal(d.classification,"healthy");
  assert.equal(d.alert,false);
});
test("first occurrence and unacknowledged repeats page, acknowledged verified repeats stay in the weekly digest", () => {
  const first = fixture();
  const result = classifyIncidents(first);
  assert.equal(result.classification,"contained");
  assert.deepEqual(result.reasons,["new_source"]);
  const repeat = next(first);
  assert.ok(classifyIncidents({...repeat,acknowledgements:""}).alert);
  const report = buildOperationsReport(repeat);
  applyIncidentPolicy(report,repeat);
  assert.equal(report.incidents.alert,false);
  assert.equal(report.systems.monitoring.failed_checks,1);
  assert.equal(report.active_issues.find(x=>x.system==="inventory").category,"contained_source_degradation");
  const weekly = buildWeeklyFounderBriefing({dailyReport:report,now:repeat.now+hour});
  assert.match(renderOperationsSummary(weekly),/Red Rescue — contained/);
});
test("a changed timestamp, threshold crossing, additional source or failure type breaks deduplication", () => {
  const added = next(fixture(),[0,1]);
  assert.deepEqual(classifyIncidents(added).reasons,["new_source"]);
  for (const age of [101, 50, 30]) {
    const changed = next(fixture());
    changed.sync.sources[0].last_successful_sync_at = changed.snapshot.sources[0].last_successful_sync_at = iso(changed.now - age*hour);
    if (age === 30) changed.monitoring.checks[10].status = "partial";
    assert.deepEqual(classifyIncidents(changed).reasons,["changed_source"]);
  }
  const changed = next(fixture());
  changed.sync.sources[0].error_category = "incomplete_upstream_response";
  critical(changed);
});
test("verified success sends one recovery and an old acknowledgement cannot silence recurrence", () => {
  const previous = next(fixture());
  const recovered = next(previous,[]);
  const result = classifyIncidents(recovered);
  assert.equal(result.alert,false);
  assert.deepEqual(result.recoveries,[names[0]]);
  assert.deepEqual(classifyIncidents(next(recovered,[])).recoveries,[]);
  const recurrence = next(recovered);
  recurrence.acknowledgements = previous.acknowledgements;
  assert.ok(classifyIncidents(recurrence).alert);
  assert.ok(classifyIncidents(next(recurrence)).history.weekly.some(x=>x.event==="recovered"));
});
test("loss of a source, a registry mismatch or a disabled source is never a recovery", () => {
  const input = next(fixture(),[]);
  input.snapshot.sources[0].enabled = false;
  critical(input);
  input.sync.sources[0].enabled = false;
  input.sync.sources[0].status = "disabled";
  input.monitoring.checks.splice(10,1);
  critical(input);
});
test("missing, stale, partial, changed and invalid safety evidence fails closed even after acknowledgement", () => {
  for (const mutate of [
    a=>a.snapshot=null, a=>a.snapshot.stale=1, a=>a.snapshot.rows=0, a=>a.snapshot.sources[0].exposed=1,
    a=>a.snapshot.checked_at=iso(a.now-16*60000), a=>a.snapshot.sitemap[0].extra=1,a=>a.snapshot.sitemap[1].missing=1,
    a=>a.sync=null, a=>a.sync.run_attempt=2, a=>a.sync.generated_at=iso(a.now-37*hour),
    a=>a.sync.sources[1].failed_count=1,a=>a.sync.sources.pop(), a=>a.sync.sources[0].source="Blue Rescue",
    a=>a.previousState=null, a=>a.previousState.generated_at=iso(a.now-37*hour),
    a=>a.previousState.notification_history.open[0].ack="bad",
    a=>a.monitoring=null, a=>a.monitoring.run_id="other", a=>a.monitoring.checks.pop(),
    a=>a.monitoring.checkedAt=iso(a.now-hour), a=>a.monitoring.checks.push(check("Unknown failure","fail")),
    a=>a.monitoring.checks[0].status="unverified",a=>a.monitoring.checks[0].status="fail",
    a=>a.snapshot.sources[1].last_sync_status="running", a=>a.sync.sources[0].last_successful_sync_at=null,
  ]) {
    const input = next(fixture());
    mutate(input);
    critical(input);
  }
  for (const [i] of checkNames.entries()) {
    const input = next(fixture());
    input.monitoring.checks[i].status="fail";
    critical(input);
  }
});
test("an intervening gap in proof invalidates a previously acknowledged condition", () => {
  const gap = next(fixture());
  gap.snapshot = null;
  const after = next(gap);
  after.acknowledgements = gap.acknowledgements;
  assert.equal(classifyIncidents(after).alert,true);
});
const dog = { id:"dog-id", source:"rescuegroups", rescuegroups_id:"35", rescuegroups_org_id:"102",
  ingestion_source_id:"3", last_checked_at:iso(now-hour), placement_state:"NY" };
const xml = '<urlset xmlns="test"><url><loc>https://hoomanfinder.com/dog/dog-id</loc></url></urlset>';
test("anonymous stale exposure is visible before filters, including future and absent dates, and sitemap IDs must match", () => {
  const inspect = (stamp, map=xml) => inspectPublic({ registry:fixture().snapshot.sources, now,
    dogs:[{...dog,last_checked_at:stamp}], maps:[xml,map] });
  assert.equal(inspect(iso(now-72*hour)).stale,0);
  for (const stamp of [null,iso(now+1),iso(now-72*hour-1)]) assert.equal(inspect(stamp).stale,1);
  assert.deepEqual(inspect(iso(now),xml.replace("dog-id","other")).sitemap[1],{count:1,extra:1,missing:1});
  assert.throws(()=>inspect(iso(now),"garbage"));
});
test("public inventory state counts include verified zeroes and expose unresolved placements", () => {
  const result=inspectPublic({registry:fixture().snapshot.sources,now,dogs:[dog],maps:[xml,xml]});
  assert.equal(result.public_dogs_by_state.NY,1);
  assert.equal(result.public_dogs_by_state.WI,0);
  assert.equal(result.unresolved_public_placements,0);
  const unresolved=inspectPublic({registry:fixture().snapshot.sources,now,dogs:[{...dog,placement_state:null}],maps:[xml,xml]});
  assert.equal(unresolved.unresolved_public_placements,1);
});
test("pagination rejects missing counts, duplicates, incomplete snapshots and changed totals", async () => {
  for (const page of [{data:[],count:0},{data:[dog]},{data:[dog],count:2},{data:[dog,dog],count:2}]) {
    await assert.rejects(exactRows(()=>page));
  }
  const batch = Array.from({length:1000},(_,id)=>({id}));
  await assert.rejects(exactRows(offset=>offset?{data:[dog],count:1002}:{data:batch,count:1001}));
  assert.equal((await exactRows(offset=>({data:offset?[dog]:batch,count:1001}))).length,1001);
});
test("public verifier rejects privileged keys before network access", async () => {
  let calls=0;
  await assert.rejects(readPublic({VITE_SUPABASE_URL:"https://test.supabase.co",VITE_SUPABASE_ANON_KEY:"private"},()=>calls++));
  assert.equal(calls,0);
});

const workflow = load(fs.readFileSync(".github/workflows/production-monitoring.yml","utf8"));
const delivery = load(fs.readFileSync(".github/workflows/notify-operations.yml","utf8")).jobs.notify;
const coverage = load(fs.readFileSync(".github/workflows/nationwide-coverage-audit.yml","utf8"));
test("Actions always runs the gate, retains failure diagnostics and limits write access to a checkout-free recovery job", () => {
  const {monitor,recovery} = workflow.jobs;
  const gate = monitor.steps.find(s=>s.id==="operations-coordinator");
  assert.match(gate.run,/--incidents=production/);
  assert.match(gate.if,/always/);
  assert.ok(!gate["continue-on-error"]);
  assert.ok(!monitor.steps.at(-1)["continue-on-error"]);
  assert.equal(monitor.steps.at(-1).if,"always()");
  assert.ok(monitor.steps.some(s=>s.run?.includes("monitor:production -- --defer-source-alerts")));
  assert.deepEqual(workflow.permissions,{contents:"read",actions:"read"});
  assert.deepEqual(recovery.permissions,{issues:"write"});
  assert.match(recovery.if,/needs.monitor.outputs.recoveries != '0'/);
  assert.equal(recovery.uses,"./.github/workflows/notify-operations.yml");
  assert.equal(coverage.jobs.deliver.uses,recovery.uses);
  assert.match(coverage.jobs.deliver.if,/event_name == 'schedule'/);
  assert.equal(coverage.jobs.deliver.with.kind,"weekly");
  assert.equal(coverage.jobs.deliver.with.totals,"${{ needs.audit.outputs.totals }}");
  assert.equal(coverage.jobs.audit.outputs.totals,"${{ steps.weekly-operations.outputs.totals }}");
  assert.match(coverage.jobs.audit.steps.find(s=>s.id==="weekly-operations").run,/--digest=weekly/);
  assert.equal(delivery.steps.length,1);
  assert.match(delivery.steps[0].uses,/^actions\/github-script@[0-9a-f]{40}$/);
});
test("recovery notification creates one thread, skips retries and posts once on a new run (mock GitHub)",async () => {
  const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
  const notify = new AsyncFunction("context","github","process",delivery.steps[0].with.script);
  const threads=[], comments=[];
  const github={rest:{issues:{
    listForRepo:async()=>({data:threads}),
    create:async issue=>threads.push({...issue,user:{login:"github-actions[bot]"},number:1,comments:0}),
    listComments:async()=>({data:comments}),
    createComment:async item=>comments.push({...item,user:{login:"github-actions[bot]"}}),
  }}};
  const repo = {owner:"hoomanfinder-pixel",repo:"Hooman-finder"};
  for(const runId of [101,101,102,102]) {
    await notify({runId,repo},github,{env:{KIND:"recovery",TOTALS:"1",SECRET:"private"}});
  }
  assert.equal(threads.length,1);
  assert.equal(comments.length,1);
  assert.match(comments[0].body,/runs\/102/);
  assert.equal(threads[0].body,"@hoomanfinder-pixel — [Recovery confirmed](https://github.com/hoomanfinder-pixel/Hooman-finder/actions/runs/101).");
  for (const bad of ["0","2,1","1\n@someone","shelter","1000",""]) {
    await assert.rejects(notify({repo,runId:103},github,{env:{KIND:"recovery",TOTALS:bad}}));
  }
  await assert.rejects(notify({repo,runId:103},github,{env:{KIND:"weekly",TOTALS:"1,private"}}));
  await notify({repo,runId:103},github,{env:{KIND:"weekly",TOTALS:"2,1"}});
  assert.equal(threads.length,2);
  assert.match(threads[1].body,/Weekly digest.*repeats 2.*recovered 1/);
  assert.equal(comments.length,1);
});
test("two quarantined feeds stay red without reporting historical resolutions as recoveries", () => {
  const input = next(fixture([0, 1]), [0, 1]);
  input.acknowledgements = "";
  input.previousState.resolved_issues = [{
    id: "logos:coverage-unavailable", title: "Old logo issue",
    resolved_at: iso(now - hour), resolved_by_run: "11",
  }];
  const report = buildOperationsReport(input);
  applyIncidentPolicy(report, input);
  const summary = renderOperationsSummary(report);
  assert.equal(report.incidents.alert, true);
  assert.deepEqual(report.incidents.reasons, ["awaiting_acknowledgement", "awaiting_acknowledgement"]);
  assert.equal(report.state.resolved_issues.length, 1);
  assert.match(summary, /Resolved this run: 0\./);
  assert.match(summary, /Verified source recoveries: 0\./);
  for (const name of names.slice(0, 2)) assert.ok(summary.includes(name + " — 0 public listings"));
});
test("real coordinator CLI fails on new failures or invalid provenance, passes acknowledged repeats and emits recoveries", t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"hf-gate-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=name=>path.join(dir,name);
  const write=(name,value)=>fs.writeFileSync(file(name),JSON.stringify(value));
  fs.writeFileSync(file("mock.mjs"),`
    import fs from "node:fs";
    const data=JSON.parse(fs.readFileSync(new URL("./rows",import.meta.url)));
    global.fetch=async (url,opts)=>{
      if(opts.method!=="GET" || opts.redirect!=="error") throw Error("unsafe");
      const u=new URL(url);
      if(u.hostname==="hoomanfinder.com" && !opts.headers) return new Response(${JSON.stringify(xml)});
      if(u.hostname!=="test.supabase.co") throw Error("unexpected origin");
      const rows=u.pathname.endsWith("dogs")?data.dogs:data.registry;
      return Response.json(rows,{headers:{"content-range":"0-"+(rows.length-1)+"/"+rows.length}});
    };`);
  function execute(input,invalid=false) {
    const {sync,monitoring,previousState,snapshot}=input;
    write("sync",sync);write("monitoring",monitoring);write("state",previousState);
    write("rows",{registry:snapshot.sources,dogs:[dog]});
    const meta=(id,syncInput)=>({repository:repo,repository_id:1,head_repository_id:1,
      default_branch:"main",head_branch:invalid?"other":"main",event:"schedule",run_id:id,run_attempt:1,
      head_sha:sha,workflow_file:syncInput?"sync-rescuegroups-dogs.yml":"production-monitoring.yml",
      workflow_id:"8",run_created_at:iso(now-2*hour),artifact_created_at:iso(Date.now()),
      artifact_name:(syncInput?"rescuegroups-sync-status-":"operations-coordinator-")+id+"-1",size_in_bytes:500});
    write("provenance",{schema_version:1,sources:{sync:meta(sync.run_id,true),state:meta(previousState.last_run_id,false)}});
    const result=spawnSync(process.execPath,["--import",file("mock.mjs"),"scripts/run-operations-coordinator.mjs",
      "--incidents=production","--provenance-required=sync,state","--output="+dir,
      ...["sync","monitoring","state","provenance"].map(k=>"--"+k+"="+file(k))],{encoding:"utf8",
      env:{GITHUB_ACTIONS:"true",GITHUB_RUN_ID:input.runId,GITHUB_RUN_ATTEMPT:"1",GITHUB_REPOSITORY:repo,GITHUB_REPOSITORY_ID:"1",
        MONITOR_ACKNOWLEDGEMENTS:input.acknowledgements||"",GITHUB_OUTPUT:file("outputs"),
        VITE_SUPABASE_URL:"https://test.supabase.co",VITE_SUPABASE_ANON_KEY:"sb_publishable_fixture"}});
    const report=JSON.parse(fs.readFileSync(file("report.json")));
    assert.equal(report.run_id,input.runId,result.stderr);
    return {exit:result.status,report,summary:result.stdout,errors:result.stderr};
  }
  const first=fixture();
  const result=execute(first);
  assert.equal(result.exit,1);
  assert.equal(result.report.incidents.classification,"contained");
  assert.match(result.errors,/::error title=RescueGroups freshness::The adoption journey passed/);
  assert.doesNotMatch(result.errors,/Red Rescue|[a-f0-9]{24}/);
  const repeat=next(first);
  assert.equal(execute(repeat).exit,0);
  assert.equal(execute(repeat,true).exit,1);
  const recovery=next(repeat,[]);
  const recovered = execute(recovery);
  assert.equal(recovered.exit,0);
  assert.doesNotMatch(recovered.errors,/::error/);
  assert.match(recovered.summary,/Verified source recoveries: 1\./);
  assert.match(recovered.summary,/Resolved this run: 1\./);
  assert.match(fs.readFileSync(file("outputs"),"utf8"),/recoveries=1/);
  recovery.monitoring.checks[3].status="fail";
  const broken = execute(recovery);
  assert.equal(broken.exit,1);
  assert.doesNotMatch(broken.errors,/journey passed/);
});
test("a simultaneous new failure still alerts while a different source recovers", () => {
  const mixed=next(fixture(),[1]);
  const decision=classifyIncidents(mixed);
  assert.deepEqual(decision.recoveries,[names[0]]);
  assert.deepEqual(decision.reasons,["new_source"]);
  assert.equal(decision.alert,true);
});
test("a recovery needs a newer authoritative successful sync for that same source", () => {
  const old=next(fixture(),[]);
  old.sync.sources[0].last_successful_sync_at=old.snapshot.sources[0].last_successful_sync_at=iso(now-5000);
  critical(old);
});
test("untrusted public identities and quarantined animal IDs fail verification", () => {
  for(const row of [{...dog,rescuegroups_id:"22962707"},{...dog,ingestion_source_id:"1"}]) {
    assert.throws(()=>inspectPublic({registry:fixture().snapshot.sources,now,dogs:[row],maps:[xml,xml]}));
  }
});

test("digest totals are distinct and current with no shelter data or fallback to a false zero", () => {
  const a=next(fixture());
  const report=buildOperationsReport(a);
  applyIncidentPolicy(report,a);
  const weekly=report.state.notification_history.weekly;
  weekly.push({...weekly[0]}, {name:"Private fixture",event:"recovered",at:iso(a.now)});
  assert.equal(weeklyTotals(report,a.now),"1,1");
  assert.throws(()=>weeklyTotals(report,a.now+37*hour));
  assert.throws(()=>weeklyTotals(null,a.now));
  weekly.push({name:"malformed"});
  assert.throws(()=>weeklyTotals(report,a.now));
});
test("malformed or wildcard IDs never acknowledge a repeated source",()=>{
  const a=next(fixture());
  for (const bad of ["*",a.acknowledgements+",*",a.acknowledgements+" extra",a.acknowledgements.slice(0,23)]) {
    assert.ok(classifyIncidents({...a,acknowledgements:bad}).alert);
  }
});

test("unchanged containment keeps a failing gate but deduplicates annotations until escalation",()=>{
  const first=fixture();
  const repeat=next(first);
  repeat.acknowledgements="";
  const r=buildOperationsReport(repeat);
  applyIncidentPolicy(r,repeat);
  const t=r.state.incident_timeline;
  assert.equal(r.incidents.alert,true);
  assert.equal(t.annotate,false);
  assert.equal(t.open[0].observations,2);
  assert.equal(t.open[0].affected,0);
  assert.equal(t.open[0].first,iso(first.now));
  assert.equal(t.open[0].latest,iso(repeat.now));
  assert.match(renderOperationsSummary(r),/unchanged 1/);
  const mixed=next(repeat,[0,1]);
  mixed.acknowledgements="";
  const report=buildOperationsReport(mixed);
  applyIncidentPolicy(report,mixed);
  assert.equal(report.state.incident_timeline.annotate,true);
  assert.deepEqual(report.state.incident_timeline.open.map(e=>e.change),["unchanged","new"]);
  const healed=next(repeat,[]);
  const healthy=buildOperationsReport(healed);
  applyIncidentPolicy(healthy,healed);
  assert.equal(healthy.state.incident_timeline.closed.length,1);
  assert.equal(healthy.state.incident_timeline.log.length,3);
  repeat.previousState.incident_timeline.open[0].first=iso(now-8*24*hour);
  applyIncidentPolicy(r,repeat);
  assert.equal(r.state.incident_timeline.annotate,true);
  assert.equal(r.state.incident_timeline.open[0].escalation,true);
});

test("independent security, journey, inventory, authorization, quota and sitemap failures remain visible",()=>{
  const input=fixture([0,1]);
  input.monitoring.checks[3].status="fail";
  input.monitoring.checks[9].status="fail";
  input.sync.sources[0].error_category="upstream_http_401";
  input.sync.sources[1].error_category="upstream_http_429";
  input.snapshot.stale=1;
  input.snapshot.sitemap[0].extra=1;
  const report=buildOperationsReport(input);
  applyIncidentPolicy(report,input);
  assert.equal(report.incidents.classification,"critical");
  for(const kind of ["adoption journey","security or privacy","authorization","resource limit","inventory freshness","sitemap"])
    assert.ok(report.state.incident_timeline.open.some(e=>e.kind===kind && e.escalation));
});

test("snapshot retry is a single GET with no retry on denials, throttling, or Retry-After",async()=>{
  const {recoveringRead}=await import("./incidentTimeline.mjs");
  for(const status of [401,403,429,502,503,504]){
    const events=[];
    let calls=0;
    const request=recoveringRead(async()=>new Response(null,{status:++calls===2?200:status}),events,async()=>{});
    const options={method:"GET",redirect:"error"};
    await request("https://example.org",options);
    assert.equal(events.length,status>=502?1:0);
    if(events.length){
      assert.equal(events[0].recovered,true);
      assert.equal((await request("https://example.org",options)).status,status);
      assert.equal(calls,3);
    }
  }
  const events=[];
  await recoveringRead(async()=>new Response(null,{status:503,headers:{"Retry-After":"5"}}),events)("url",{method:"GET",redirect:"error"});
  assert.equal(events.length,0);
});

test("public movement uses verified sitemap membership counts even with equal totals",async()=>{
  const {listingMovement}=await import("./publicContainment.mjs");
  assert.deepEqual(await listingMovement(sha,xml,async()=>new Response(xml.replace("dog-id","other"))),{added:1,removed:1});
  assert.equal(await listingMovement("bad",xml,()=>assert.fail()),null);
  const snapshot=inspectPublic({registry:fixture().snapshot.sources,now,dogs:[{...dog,shelter_id:"s"}],maps:[xml,xml]});
  assert.equal(snapshot.shelters,1); assert.equal(snapshot.states,1);
});
