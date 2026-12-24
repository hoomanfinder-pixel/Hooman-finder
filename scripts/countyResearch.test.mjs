import test from "node:test";
import assert from "node:assert/strict";
import { summarize, rehearse, collect, compareComplete } from "./research/counties.mjs";

const id = "A000001";
const profile = "https://petharbor.com/pet.asp?uaid=KING." + id;
const WA = {animal_id:id, animal_type:"Dog", record_type:"ADOPTABLE",link:{url:profile}};
const MD = {animalid:id, animaltype:"DOG",url:{url:"http://www.petharbor.com/get_image.asp?id=" + id}};

function *orders(rows) {
  if (!rows.length) yield [];
  for (const row of rows) {
    for (const rest of orders(rows.filter(r => r !== row))) yield [row,...rest];
  }
}
test("all 24 intake orderings isolate county IDs and reject a duplicate view and lost row", () => {
  const rows = [
    {dataset:"yaai-7frk",row:WA}, {dataset:"hxcc-uvd2",row:WA},
    {dataset:"yaai-7frk",row:{...WA,record_type:"LOST",date:"2099-01-01"}},
    {dataset:"e54u-qx42",row:MD},
  ];
  let tested = 0;
  for (const order of orders(rows)) {
    const result = rehearse(order);
    assert.deepEqual([result.MD.dogs,result.MD.imageOnly,result.WA.dogs,result.WA.profilePattern],[1,1,1,1]);
    assert.equal(result.WA.verifiedAt,undefined);
    tested++;
  }
  assert.equal(tested,24);
  assert.deepEqual(rehearse([rows[1]]),{});
  assert.deepEqual(rehearse([{dataset:"ytc8-tcih",row:WA}]),{});
  assert.throws(() => rehearse([{dataset:"other",row:WA}]));
});

test("generic foster links, hostile URLs and mismatched identities cannot qualify", () => {
  const generic = "https://kingcounty.gov/en/dept/executive-services/animals-pets-pests/regional-animal-services/overview-about";
  const result = summarize("WA",[{...WA,current_location:"Foster",link:{url:generic}}]);
  assert.equal(result.fosterGeneral,1);
  for (const url of [profile+"0",profile+"#x",profile.replace(".com",".com.fake"),"file:///tmp/x",null]) {
    assert.equal(summarize("WA",[{...WA,link:{url}}]).profilePattern,0);
  }
  for (const rows of [[],[WA,WA],[{...WA,record_type:"FOUND"}],[{...WA,animal_id:"command"}],Array(251).fill(WA)]) {
    assert.throws(() => summarize("WA",rows));
  }
});

const now = Date.parse("2026-12-24T17:00:00Z");
const meta = {id:"yaai-7frk",tableId:1,licenseId:"PUBLIC_DOMAIN",rowsUpdatedAt:now/1000};
const row = {...WA,refreshed:new Date(now).toISOString()};
function fake(values) {
  return async url => {
    assert.equal(new URL(url).hostname,"data.kingcounty.gov");
    return {body:Buffer.from(JSON.stringify(values.shift()))};
  };
}
test("one consistent bounded snapshot emits no provider records or executable URLs from rows",async () => {
  const r = await collect("WA",fake([meta,[{total:"1"}],[row],meta]),()=>now);
  assert.equal(r.profilePattern,1);
  assert.equal(r.publishable,0);
  assert.equal(r.independentlyVerifiedDestinations,0);
  assert.equal(r.sha256.rows.length,64);
  assert.doesNotMatch(JSON.stringify(r),/A000001|petharbor/);
});
test("stale or incomplete evidence, schema drift, race and changed rights fail closed",async () => {
  for (const [change,last,total] of [
    [{refreshed:"2020-01-01"},meta,"1"],[{refreshed:"2099-01-01"},meta,"1"],
    [{},{...meta,rowsUpdatedAt:now/1000-1},"1"],[{},{...meta,licenseId:"unknown"},"1"],
    [{},meta,"2"],[{animal_type:"Cat"},meta,"1"],
  ]) await assert.rejects(collect("WA",fake([meta,[{total}],[{...row,...change}],last]),()=>now));
  await assert.rejects(collect("other",fake([])));
});

test("Maryland refresh does not convert an ID-bearing image into an adoption profile", async () => {
  const read = async url => {
    assert.equal(new URL(url).hostname,"data.montgomerycountymd.gov");
    const data = url.includes("/api/views/") ? {...meta,id:"e54u-qx42"} :
      new URL(url).searchParams.get("$select").startsWith("count(") ? [{total:"1"}] : [{...MD,refreshed:new Date(now).toISOString()}];
    return {body:Buffer.from(JSON.stringify(data))};
  };
  const r = await collect("MD",read,()=>now);
  assert.deepEqual([r.imageOnly,r.profilePattern,r.independentlyVerifiedDestinations,r.publishable],[1,0,0,0]);
  assert.equal(r.adoptionStatus,undefined);
});

test("foster location does not determine placement or destination eligibility", () => {
  const r = summarize("WA",[{...WA,current_location:"Foster"},
    {...WA,animal_id:"A000002",current_location:"Foster",
      link:{url:"https://kingcounty.gov/en/dept/executive-services/animals-pets-pests/regional-animal-services/overview-about"}}]);
  assert.deepEqual([r.profilePattern,r.fosterGeneral],[1,1]);
  assert.equal(r.placement,undefined);
  assert.equal(r.verifiedAt,undefined);
});

test("interruption after 8/17 cannot infer withdrawal, complete 16/17 can establish one absence", () => {
  const rows = Array.from({length:17},(_,i) => ({...WA,animal_id:"A"+String(100000+i),link:null}));
  const prior = {rows,expected:17,complete:true};
  const unchanged = structuredClone(prior);
  assert.throws(() => compareComplete("WA",prior,{rows:rows.slice(0,8),expected:17,complete:false}));
  assert.throws(() => compareComplete("WA",prior,{rows:rows.slice(0,8),expected:17,complete:true}));
  assert.deepEqual(prior,unchanged);
  assert.deepEqual(compareComplete("WA",prior,{rows:rows.slice(1),expected:16,complete:true}),
    {noLongerListed:1,newlyListed:0});
});
