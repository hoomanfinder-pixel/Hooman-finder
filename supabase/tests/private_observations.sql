-- Run only inside the ephemeral CI cluster created by the rehearsal job.
\set ON_ERROR_STOP on
begin;
create role anon;
create role authenticated;
create role service_role bypassrls;
create table public.shelters(id uuid primary key);
create table public.dogs(id uuid primary key, shelter_id uuid, source text, external_id text, rescuegroups_id text, rescuegroups_org_id text);
-- Exercise the real source/run schema. The foundation seeds known shelter IDs.
insert into public.shelters select unnest(array[:shelter_ids]::uuid[]);
\ir ../migrations/20260916000000_add_phase1_ingestion_foundation.sql
grant select,update on public.ingestion_sources to service_role;
grant select,insert,update on public.ingestion_runs to service_role;
insert into public.ingestion_runs(ingestion_source_id) select id from public.ingestion_sources limit 1;
\ir ../migrations/20270101010000_add_private_expansion_observation_evidence.sql
\ir ../migrations/20270101010000_add_private_expansion_observation_evidence.sql
grant select on public.dogs to service_role;
\ir ../migrations/20270101020000_enroll_private_expansion_observation.sql
\ir ../migrations/20270101020000_enroll_private_expansion_observation.sql
do $$
declare
  user_name text;
  proc regprocedure;
begin
  assert (select relrowsecurity from pg_class where oid = 'public.expansion_observation_windows'::regclass);
  assert (select count(*) = 1 and bool_and(roster_fingerprint is null) from public.ingestion_runs);
  foreach user_name in array array['anon','authenticated'] loop
    assert not has_table_privilege(user_name,'public.expansion_observation_windows','select,insert,update,delete');
    for proc in select oid from pg_proc where proname in
        ('stage_private_expansion_observation_window','claim_private_expansion_observation','enroll_private_expansion_observation') loop
      assert not has_function_privilege(user_name,proc,'execute');
      assert has_function_privilege('service_role',proc,'execute');
    end loop;
  end loop;
end $$;
insert into public.shelters values ('00000000-0000-0000-0000-000000000001');
insert into public.ingestion_sources(source_type,external_org_id,shelter_id,display_name,enabled,publication_eligible,last_sync_status,disabled_reason)
select 'rescuegroups', n::text,'00000000-0000-0000-0000-000000000001','test',false,false,'disabled',
 'Controlled multistate pilot: registered pending separately approved activation' from generate_series(70001,70003) n;
set local role service_role;
do $$
declare
  src public.ingestion_sources;
  w uuid;
  r uuid;
  a text := repeat('a',64);
  b text := repeat('b',64);
begin
  for src in select * from public.ingestion_sources where display_name='test' order by external_org_id loop
    begin
      perform public.stage_private_expansion_observation_window(src.id,src.external_org_id,src.shelter_id,
        'test',a,b,now(),12,now()+interval '25 hours');
      raise exception 'overlong window accepted';
    exception when raise_exception then
      if sqlerrm <> 'private_observation_window_exceeds_selection_freshness' then raise; end if;
    end;
    begin
      w := public.stage_private_expansion_observation_window(src.id,src.external_org_id,src.shelter_id,
        'test',a,b,now(),12,now()+interval '23 hours');
      assert src.external_org_id <> '70003';
    exception when raise_exception then
      if sqlerrm <> 'private_observation_window_capacity' or src.external_org_id <> '70003' then raise; end if;
      assert not (select enabled from public.ingestion_sources where id=src.id);
      continue;
    end;
    assert public.claim_private_expansion_observation(w,0,src.id,'999',src.shelter_id,b,a) is null;
    assert public.claim_private_expansion_observation(w,0,src.id,src.external_org_id,src.shelter_id,a,a) is null;
    r := public.claim_private_expansion_observation(w,0,src.id,src.external_org_id,src.shelter_id,b,a);
    assert r is not null;
    assert public.claim_private_expansion_observation(w,0,src.id,src.external_org_id,src.shelter_id,b,a) is null;
    assert public.claim_private_expansion_observation(w,1,src.id,src.external_org_id,src.shelter_id,b,a) is null;
    update public.ingestion_runs set status='success', finished_at=clock_timestamp(),roster_fingerprint=a where id=r;
    update public.ingestion_sources set last_sync_status='success',last_successful_sync_at=clock_timestamp() where id=src.id;
    assert public.claim_private_expansion_observation(w,1,src.id,src.external_org_id,src.shelter_id,b,a) is null;
    update public.ingestion_sources set last_successful_sync_at=now()-interval '13 hours' where id=src.id;
    update public.expansion_observation_windows set status='revoked' where id=w;
    assert public.claim_private_expansion_observation(w,1,src.id,src.external_org_id,src.shelter_id,b,a) is null;
    update public.expansion_observation_windows set status='active',attempts=4 where id=w;
    assert public.claim_private_expansion_observation(w,4,src.id,src.external_org_id,src.shelter_id,b,a) is null;
    assert not (select publication_eligible from public.ingestion_sources where id=src.id);
  end loop;
  assert (select count(*)=3 from public.ingestion_runs);
end $$;
update public.expansion_observation_windows set status='revoked';
update public.ingestion_sources set enabled=true,disabled_reason='Controlled multistate pilot: observing rosters without dog writes',
  last_sync_status='success',last_sync_attempt_at=now()-interval '14 hours',
  last_successful_sync_at=now()-interval '13 hours' where external_org_id='70003';
insert into public.ingestion_runs(ingestion_source_id,started_at,finished_at,status,fetched_count,filtered_count)
  select id,last_sync_attempt_at,last_successful_sync_at,'success',40,40 from public.ingestion_sources where external_org_id='70003';
do $$
declare
  s public.ingestion_sources;
  w uuid;
  a text := repeat('a',64);
  b text := repeat('b',64);
begin
  select * into strict s from public.ingestion_sources where external_org_id='70003';
  begin
    perform public.enroll_private_expansion_observation(s.id,s.external_org_id,s.shelter_id,'test',a,b,
      now(),40,now()+interval '17 hours',s.last_successful_sync_at);
    raise exception 'short window accepted';
  exception when raise_exception then
    if sqlerrm <> 'private_enrollment_timing' then raise; end if;
  end;
  update public.ingestion_runs set inserted_count=1 where ingestion_source_id=s.id;
  begin
    perform public.enroll_private_expansion_observation(s.id,s.external_org_id,s.shelter_id,'test',a,b,
      now(),40,now()+interval '23 hours',s.last_successful_sync_at);
    raise exception 'prior writes accepted';
  exception when raise_exception then
    if sqlerrm <> 'private_enrollment_evidence' then raise; end if;
  end;
  update public.ingestion_runs set inserted_count=0 where ingestion_source_id=s.id;
  w := public.enroll_private_expansion_observation(s.id,s.external_org_id,s.shelter_id,'test',a,b,
    now(),40,now()+interval '23 hours',s.last_successful_sync_at);
  assert (select status='active' and attempts=0 from public.expansion_observation_windows where id=w);
  assert (select enabled and not publication_eligible and last_successful_sync_at=s.last_successful_sync_at
    from public.ingestion_sources where id=s.id);
  update public.expansion_observation_windows set status='revoked' where id=w;
  begin
    perform public.enroll_private_expansion_observation(s.id,s.external_org_id,s.shelter_id,'test',b,a,
      now(),40,now()+interval '23 hours',s.last_successful_sync_at);
    raise exception 'closed window reopened';
  exception when raise_exception then
    if sqlerrm <> 'private_enrollment_state' then raise; end if;
  end;
end $$;
reset role;
do $$ begin assert (select count(*)=0 from public.dogs); end $$;
rollback;
