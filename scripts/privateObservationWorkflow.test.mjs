import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require=createRequire(import.meta.url);
const yaml=require("js-yaml");
const workflow=yaml.load(fs.readFileSync(new URL("../.github/workflows/private-rescuegroups-observations.yml",import.meta.url),"utf8"),
  {schema:yaml.JSON_SCHEMA});

test("private observation workflow is scheduled, bounded, read-only scoped and shares the production sync lock",()=>{
  assert.deepEqual(workflow.on,{schedule:[{cron:"0 */3 * * *"}]});
  assert.equal(workflow.permissions.contents,"read");
  assert.equal(workflow.concurrency.group,"daily-dog-refresh");
  assert.equal(workflow.concurrency["cancel-in-progress"],false);
  assert.equal(workflow.jobs.observe["runs-on"],"ubuntu-latest");
  assert.equal(workflow.jobs.observe["timeout-minutes"],25);
  assert.equal(workflow.jobs.observe.if.includes("github.repository_id == '1120202596'"),true);
  assert.equal(workflow.jobs.observe.steps.some(step=>step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"]===false),true);
  const syncStep=workflow.jobs.observe.steps.find(step=>step.name==="Execute scoped zero-write private observations");
  assert.equal(syncStep.run,"node sync-rescuegroups-dogs.cjs --org-ids=\"$RG_PRIVATE_OBSERVATION_ORG_IDS\"");
  assert.match(syncStep.if,/steps\.plan\.outputs\.org_ids/);
});
