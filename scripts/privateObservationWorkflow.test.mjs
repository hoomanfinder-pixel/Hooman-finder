import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require=createRequire(import.meta.url);
const yaml=require("js-yaml");
const workflow=yaml.load(fs.readFileSync(new URL("../.github/workflows/private-rescuegroups-observations.yml",import.meta.url),"utf8"),
  {schema:yaml.JSON_SCHEMA});

test("private observation workflow is scheduled, bounded, read-only scoped and shares the production sync lock",()=>{
  assert.deepEqual(workflow.on,{schedule:[{cron:"43 */3 * * *"}],workflow_dispatch:null});
  assert.equal(workflow.permissions.contents,"read");
  assert.equal(workflow.jobs.observe.concurrency.group,"daily-dog-refresh");
  assert.equal(workflow.jobs.observe.concurrency["cancel-in-progress"],false);
  assert.equal(workflow.jobs.observe["runs-on"],"ubuntu-latest");
  assert.equal(workflow.jobs.observe["timeout-minutes"],8);
  assert.equal(workflow.jobs.observe.if.includes("github.repository_id == '1120202596'"),true);
  assert.equal(workflow.jobs.observe.steps.some(step=>step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"]===false),true);
  assert.match(workflow.jobs.observe.if,/HF_PRIVATE_OBSERVATIONS == 'approved-v1'/);
  const steps=workflow.jobs.observe.steps;
  assert.ok(steps.findIndex(s=>s.id==="windows") < steps.findIndex(s=>s.run?.includes("npm ci")));
  for (const step of steps.slice(steps.findIndex(s=>s.id==="windows")+1)) assert.match(step.if,/event_name == 'schedule'/);
  assert.equal(steps.filter(s=>s.env?.RESCUEGROUPS_API_KEY).length,1);
  const syncStep=workflow.jobs.observe.steps.find(step=>step.name==="Execute scoped zero-write private observations");
  assert.equal(syncStep.run,"node sync-rescuegroups-dogs.cjs --org-ids=\"$RG_PRIVATE_OBSERVATION_ORG_IDS\"");
  assert.match(syncStep.if,/steps\.plan\.outputs\.org_ids/);
});
