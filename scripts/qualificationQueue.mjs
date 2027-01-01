import {createHash,randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {privatePath,run,safeReason} from "./qualify-expansion.mjs";
import {checkScope} from "./expansionQualification.mjs";
import {authorizationLifecycleExpiresAt} from "./dry-run-rescuegroups-pilot.cjs";
import {pilotGrant} from "./rescuegroups-pilot-policy.cjs";
import {prioritize} from "./expansionPriorities.mjs";

const day = 86400000;
const iso = n => new Date(n).toISOString();
const json = file => JSON.parse(fs.readFileSync(file,"utf8"));
const digest = obj => createHash("sha256").update(JSON.stringify(obj)).digest("hex");

export function collect(reports) {
  const candidates = new Map(), duplicates = new Set();
  for (const report of reports) {
    if (report.status!=="complete" || report.remaining_states.length) throw Error("incomplete_survey");
    for (const o of report.organizations) {
      if (!/^[1-9]\d*$/.test(o.org_id)) throw Error("invalid_organization");
      if (candidates.has(o.org_id)) duplicates.add(o.org_id);
      candidates.set(o.org_id,o);
    }
  }
  return [...candidates.values()].filter(o=>o.qualified===true && o.already_known===false &&
    o.identity_issue_count===0 && o.duplicate_animal_count===0 && !duplicates.has(o.org_id))
    .map(o=>({id:o.org_id,state:o.state,score:o.score,bio_pct:o.description_coverage_pct,
      potential:o.estimated_publishable_dogs,history:[]}));
}

function scope(policy,id) {
  const g=policy.organizations?.[id];
  // Changes to unrelated grants and policy renewal timestamps never clear a hold.
  return digest([g?.placement,g?.website,g?.display,g?.images,g?.probe,g?.evidence,
    [...(g?.adoptionOrigins||[])].sort(),[...(g?.imageOrigins||[])].sort()]);
}

export function remember(rows,report,policy) {
  const at=Date.parse(report.generated_at);
  for (const c of report.candidates) {
    const row=rows.find(r=>r.id===c.org_id && r.state===c.state);
    if (!row || Date.parse(row.history.at(-1)?.at)>=at) continue;
    const passed=report.mode==="read_only" && c.reasons.length===0 && c.verified>0;
    const hold=c.reasons.some(r=>/rights|website|identity|shared|authorization|ambiguous|placement/.test(r))
      || !!c.withheld?.rights || !!c.withheld?.placement_unverified;
    const expires=Math.min(at+day,Date.parse(report.coverage_at)+day,
      authorizationLifecycleExpiresAt(policy.authorization));
    let eligibility="unverified";
    try { pilotGrant(JSON.stringify(policy),row.id,row.state,at); eligibility="verified_at_check"; }
    catch { /* A dry run is independent of publication authority. */ }
    row.history.push({at:iso(at), passed, reasons:c.reasons, eligibility, scope:scope(policy,row.id),
      raw:c.raw, aligned:c.aligned, verified:c.verified, withheld:c.withheld, quality:c.quality,
      gains:passed?c.gains:null, baseline:report.baseline, expires:iso(expires),
      recheck:passed?"fresh_staging_decision":hold?"changed_evidence":"roster_after_cooldown",
      after:passed || hold ? null : iso(at+14*day)});
    row.history=row.history.slice(-12);
  }
}

export function plan(rows,policy,coverage,now=Date.now()) {
  const stamp=Date.parse(coverage?.verification?.reference_timestamp);
  if (!(stamp<=now && now-stamp<day)) throw Error("stale_coverage");
  const order=prioritize({states:Object.fromEntries(rows.map(r=>[r.state,{leads:1,unassessed:1}]))},coverage);
  if (!order.length) throw Error("unverified_priorities");
  const byState = new Map(order.map((s,i)=>[s.state,i]));
  const eligible=rows.filter(r=>{
    const grant=policy.organizations?.[r.id];
    if (!byState.has(r.state) || grant?.placement!==r.state || !grant.evidence?.trim() ||
        !grant.website?.startsWith("https://") || ![grant.imageOrigins,grant.adoptionOrigins].every(list=>Array.isArray(list) && list.length && list.every(item=>/^https:\/\/[a-z0-9.-]+$/.test(item))) ||
        ![grant.display,grant.images,grant.probe].every(v=>v===true)) return false;
    try { checkScope(policy,[r.id]); } catch { return false; }
    const last=r.history.at(-1);
    if (!last) return true;
    if (last.passed || !(Date.parse(last.at)<now)) return false;
    if (last.recheck==="changed_evidence") return last.scope!==scope(policy,r.id);
    return last.recheck==="roster_after_cooldown" && Date.parse(last.after)<=now;
  });
  return eligible.sort((a,b)=>byState.get(a.state)-byState.get(b.state) ||
    b.bio_pct-a.bio_pct || b.score-a.score || b.potential-a.potential || a.id.localeCompare(b.id)).slice(0,2);
}

// Call only from a private operator workspace. No hosted secret, grant or timer is created here.
export async function cycle(dir,policyFile,coverageFile,execute=false) {
  const root=privatePath(dir), file=path.join(root,"queue.json"), lock=path.join(root,".qualification.lock");
  for (const item of [root,file,policyFile]) {
    const stat=fs.lstatSync(privatePath(item));
    if (stat.mode & 0o077 || stat.uid!==process.getuid() || stat.isSymbolicLink()) throw Error("private_input_required");
  }
  fs.writeFileSync(lock,String(process.pid),{flag:"wx",mode:0o600});
  try {
    const ledger=json(file), policy=json(policyFile), coverage=json(coverageFile);
    const next=plan(ledger.rows,policy,coverage);
    if (!execute || !next.length) return {due:next.length,requests:0};
    const now=Date.now(), limit=ledger.capacity;
    if ((ledger.last_result && ledger.last_result.status!=="complete") || !limit || limit.approved!==true || !(Date.parse(limit.expires)>now && Date.parse(limit.expires)<=now+7*day) ||
        limit.remaining_batches!==1 || !(limit.provider>=20 && limit.probes>=64 && limit.database>=32) ||
        !(ledger.last_batch===null || Date.parse(ledger.last_batch)<=now-7*day)) throw Error("capacity_or_interval");
    const save=()=>{
      const tmp=file+"."+randomUUID();
      fs.writeFileSync(tmp,JSON.stringify(ledger),{flag:"wx",mode:0o600});
      fs.renameSync(tmp,file);
    };
    limit.remaining_batches=0;
    ledger.last_batch=iso(now);
    const out=path.join(root,"batch-"+randomUUID());
    ledger.last_result={status:"reserved",batch:path.basename(out),ids:next.map(r=>r.id)};
    save(); // Charge the entire allowance even for interrupted or incomplete batches.
    try {
      const report=await run({policy:policyFile,coverage:coverageFile,out,"org-ids":next.map(r=>r.id).join(",")});
      remember(ledger.rows,report,policy);
      ledger.last_result.status="complete";
      save();
      return {checked:report.candidates.length,provider:report.provider_requests,probes:report.public_requests};
    } catch(error) {
      ledger.last_result.status=safeReason(error);
      save();
      throw error;
    }
  } finally { fs.unlinkSync(lock); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const [dir,policy,coverage,action]=process.argv.slice(2);
    if (!["plan","qualify"].includes(action) || process.argv.length!==6) throw Error("invalid_arguments");
    console.log(JSON.stringify(await cycle(dir,policy,coverage,action==="qualify")));
  } catch(error) { console.error(safeReason(error)); process.exitCode=1; }
}
