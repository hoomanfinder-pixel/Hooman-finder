import test from "node:test";
import assert from "node:assert/strict";
import { buildNationwideCoverageReport, compareCoverageReports, scenarioOutcome,
  qualityLines, isAggregateOnlyReport } from "./nationwideCoverageReport.mjs";

test("state outcomes distinguish no inventory, exclusions, evidence, fit, and impossible results",()=>{
  const row=(scorePct,tierLabel,limitedInformation=false)=>({dog:{placement_state:"MI"},scorePct,breakdown:{tierLabel,limitedInformation}});
  assert.equal(scenarioOutcome("MI",[],0),"E");
  assert.equal(scenarioOutcome("MI",[],3),"N");
  for(const [score,tier,limited,outcome] of [[90,"Limited information",true,"L"],[66,"Potential fit",false,"W"],
    [81,"Good potential fit",false,"G"],[85,"Strong potential fit",false,"S"],[80,"Strong potential fit",false,"X"]]){
    assert.equal(scenarioOutcome("MI",[row(score,tier,limited)],1),outcome);
  }
  assert.equal(scenarioOutcome("OH",[row(90,"Strong potential fit")],1),"X");
});
test("recurrence matches the same state and profile across comparable reports only",()=>{
  const before=buildNationwideCoverageReport({publicDogs:[],candidateRows:[],referenceTimestamp:"2027-01-01T00:00:00Z"});
  const after=structuredClone(before);
  after.verification.reference_timestamp="2027-01-08T00:00:00Z";
  assert.equal(after.realistic_matching.diagnostics.counts.E,6400);
  before.realistic_matching.diagnostics.matrix.MI="NWGL"+"E".repeat(124);
  after.realistic_matching.diagnostics.matrix.MI="NGLW"+"E".repeat(124);
  const result=compareCoverageReports(after,before);
  assert.equal(result.recurring.no_eligible,1);
  assert.equal(result.recurring.weak,0);
  assert.equal(result.recurring.limited,0);
  assert.ok(isAggregateOnlyReport(after));
  assert.match(qualityLines({...after,comparison:result}).join(" "),/Repeated in both/);
  before.realistic_matching.diagnostics.matrix.MI="bad";
  assert.equal(compareCoverageReports(after,before).recurring,null);
  before.matcher_revision="different";
  assert.equal(compareCoverageReports(after,before).status,"unavailable");
});

test("zero evidence is distinct from a scored weak match or impossible positive result",()=>{
  const item={dog:{placement_state:"MI"},scorePct:null,breakdown:{emptyReason:"no_dog_evidence",
    evidenceCoveredWeight:0,enoughQuizInfo:false,tierLabel:"Potential fit"}};
  assert.equal(scenarioOutcome("MI",[item],1),"L");
  item.breakdown.tierLabel="Strong potential fit";
  assert.equal(scenarioOutcome("MI",[item],1),"X");
});
