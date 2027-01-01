-- One transition for an existing private pilot with no managed window history.
-- No registration, publication, prior observation credit, or renewal of closed windows.
create or replace function public.enroll_private_expansion_observation(
  p_source_id uuid, p_external_org_id text, p_shelter_id uuid, p_display_name text,
  p_selection_fingerprint text, p_authorization_fingerprint text,
  p_selection_generated_at timestamptz, p_selected_dog_count integer, p_expires_at timestamptz,
  p_previous_finish timestamptz
) returns uuid language plpgsql security invoker set search_path = public as $$
declare
  w uuid;
  s public.ingestion_sources;
  r public.ingestion_runs;
begin
  lock table public.expansion_observation_windows in share row exclusive mode;
  select * into s from public.ingestion_sources
   where id=p_source_id and source_type='rescuegroups' and external_org_id=p_external_org_id
     and shelter_id=p_shelter_id and display_name=p_display_name
     and enabled and not publication_eligible and last_sync_status='success'
     and disabled_reason='Controlled multistate pilot: observing rosters without dog writes'
     and last_successful_sync_at=p_previous_finish
   for update;
  if not found or exists(select from public.expansion_observation_windows where source_id=p_source_id) then
    raise exception 'private_enrollment_state';
  end if;
  if (select count(*) from public.expansion_observation_windows where status='active') >= 2 then
    raise exception 'private_observation_window_capacity';
  end if;
  select * into r from public.ingestion_runs where ingestion_source_id=p_source_id
    order by started_at desc limit 1 for update;
  if not found or r.status<>'success' or r.started_at is distinct from s.last_sync_attempt_at
     or r.finished_at is distinct from p_previous_finish or r.finished_at<=r.started_at
     or r.fetched_count not between 1 and 250 or r.filtered_count<>r.fetched_count
     or r.failed_count<>0 or r.inserted_count<>0 or r.updated_count<>0 or r.stale_marked_count<>0
     or exists(select from public.dogs where ingestion_source_id=p_source_id
        or shelter_id=p_shelter_id or rescuegroups_org_id::text=p_external_org_id) then
    raise exception 'private_enrollment_evidence';
  end if;
  if p_selection_generated_at is null or p_expires_at is null or
     p_selection_generated_at <= r.finished_at or p_selection_generated_at > clock_timestamp() or
     p_expires_at > p_selection_generated_at + interval '24 hours' or
     p_expires_at <= greatest(clock_timestamp(), r.finished_at + interval '12 hours') + interval '18 hours 20 minutes' or
     p_external_org_id !~ '^[1-9][0-9]{0,11}$' then
    raise exception 'private_enrollment_timing';
  end if;
  insert into public.expansion_observation_windows
    (source_id,external_org_id,shelter_id,selection_fingerprint,authorization_fingerprint,
     selection_generated_at,selected_dog_count,expires_at)
    values(p_source_id,p_external_org_id,p_shelter_id,p_selection_fingerprint,p_authorization_fingerprint,
      p_selection_generated_at,p_selected_dog_count,p_expires_at) returning id into w;
  -- Invalidate a daily worker snapshot taken before this transaction.
  update public.ingestion_sources set updated_at=clock_timestamp() where id=s.id;
  return w;
end;
$$;
revoke all on function public.enroll_private_expansion_observation(
 uuid,text,uuid,text,text,text,timestamptz,integer,timestamptz,timestamptz
) from public,anon,authenticated;
grant execute on function public.enroll_private_expansion_observation(
 uuid,text,uuid,text,text,text,timestamptz,integer,timestamptz,timestamptz
) to service_role;
