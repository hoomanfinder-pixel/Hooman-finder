import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const migration=fs.readFileSync(new URL("../supabase/migrations/20270101010000_add_private_expansion_observation_evidence.sql",import.meta.url),"utf8");

test("private observation migration leaves historical fingerprints unknown and keeps window records service-only",()=>{
  assert.match(migration,/add column if not exists roster_fingerprint text/i);
  assert.doesNotMatch(migration,/update\s+public\.ingestion_runs[\s\S]*?roster_fingerprint\s*=/i);
  assert.match(migration,/alter table public\.expansion_observation_windows enable row level security/i);
  assert.match(migration,/revoke all on public\.expansion_observation_windows from anon, authenticated/i);
  assert.match(migration,/grant all on public\.expansion_observation_windows to service_role/i);
  assert.match(migration,/revoke all on function public\.stage_private_expansion_observation_window\([\s\S]*?\) from public, anon, authenticated/i);
  assert.match(migration,/to service_role/i);
});

test("atomic stage function explicitly rejects null scope and evidence values",()=>{
  const fn=migration.split("create or replace function public.stage_private_expansion_observation_window")[1];
  for(const field of ["p_source_id","p_external_org_id","p_shelter_id","p_display_name","p_selection_fingerprint",
    "p_authorization_fingerprint","p_selection_generated_at","p_selected_dog_count","p_expires_at"])
    assert.match(fn,new RegExp(`${field} is null`,"i"));
  assert.match(fn,/p_selection_generated_at > clock_timestamp\(\)/i);
  assert.match(fn,/p_expires_at > p_selection_generated_at \+ interval '24 hours'/i);
  assert.match(fn,/active_count >= 2/i);
});
