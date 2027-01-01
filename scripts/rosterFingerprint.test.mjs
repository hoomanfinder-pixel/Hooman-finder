import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require=createRequire(import.meta.url);
const {fingerprint,tokens}=require("./rosterFingerprint.cjs");

const grant={placement:"WI",website:"https://rescue.example",adoptionOrigins:["https://rescue.example"],
  imageOrigins:["https://cdn.example"],display:true,images:true,probe:true,
  eligibility:{status:"verified",checked_at:"2026-12-31T00:00:00Z",expires_at:"2027-01-30T00:00:00Z"}};
const dogs=[
  {rescuegroups_id:"11",name:"Scout",description:"Friendly",photo_url:"https://cdn.example/11.jpg",adoption_url:"https://rescue.example/11",placement_state:"WI"},
  {rescuegroups_id:"12",name:"Milo",description:"Calm",photo_url:"https://cdn.example/12.jpg",adoption_url:"https://rescue.example/12",placement_state:"WI"},
];

test("per-run roster fingerprints are keyed, order-independent and do not reveal raw IDs",()=>{
  const a=fingerprint("private-test-key","9056",dogs,grant);
  assert.equal(fingerprint("private-test-key","9056",[...dogs].reverse(),grant),a);
  assert.notEqual(fingerprint("other-key","9056",dogs,grant),a);
  assert.notEqual(fingerprint("private-test-key","9057",dogs,grant),a);
  assert.doesNotMatch(a,/11|12/);
  assert.equal(tokens("private-test-key","9056",dogs,grant).length,2);
});

test("material listing edits and authorization-scope changes change the fingerprint; eligibility renewal alone does not",()=>{
  const base=fingerprint("private-test-key","9056",dogs,grant);
  assert.notEqual(fingerprint("private-test-key","9056",[{...dogs[0],description:"Changed"},dogs[1]],grant),base);
  assert.notEqual(fingerprint("private-test-key","9056",dogs,{...grant,website:"https://other.example"}),base);
  assert.equal(fingerprint("private-test-key","9056",dogs,{...grant,eligibility:{...grant.eligibility,
    checked_at:"2027-01-01T00:00:00Z",expires_at:"2027-01-31T00:00:00Z"}}),base);
});

test("duplicate and incomplete roster IDs cannot be fingerprinted",()=>{
  assert.throws(()=>fingerprint("private-test-key","9056",[],grant),/roster_fingerprint_input_invalid/);
  assert.throws(()=>fingerprint("private-test-key","9056",[dogs[0],dogs[0]],grant),/roster_fingerprint_roster_invalid/);
});
