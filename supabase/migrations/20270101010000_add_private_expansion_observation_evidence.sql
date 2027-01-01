-- Durable private-observation windows and keyed per-run roster evidence.
-- Existing rows remain NULL: aggregate historic runs cannot be backfilled safely.
alter table public.ingestion_runs
  add column if not exists roster_fingerprint text;

alter table public.ingestion_runs
  drop constraint if exists ingestion_runs_roster_fingerprint_check;
alter table public.ingestion_runs
  add constraint ingestion_runs_roster_fingerprint_check
  check (roster_fingerprint is null or roster_fingerprint ~ '^[a-f0-9]{64}$');

create table if not exists public.expansion_observation_windows (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.ingestion_sources(id) on delete restrict,
  external_org_id text not null,
  shelter_id uuid not null references public.shelters(id) on delete restrict,
  selection_fingerprint text not null check (selection_fingerprint ~ '^[a-f0-9]{64}$'),
  authorization_fingerprint text not null check (authorization_fingerprint ~ '^[a-f0-9]{64}$'),
  selection_generated_at timestamptz not null,
  selected_dog_count integer not null check (selected_dog_count between 1 and 250),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts between 0 and 4),
  status text not null default 'active'
    check (status in ('active', 'observations_complete', 'expired', 'revoked')),
  status_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source_id, selection_fingerprint),
  check (expires_at > selection_generated_at)
);

create index if not exists expansion_observation_windows_due_idx
  on public.expansion_observation_windows (expires_at, created_at)
  where status = 'active';

create unique index if not exists expansion_observation_windows_one_active_source_idx
  on public.expansion_observation_windows (source_id)
  where status = 'active';

alter table public.expansion_observation_windows enable row level security;
revoke all on public.expansion_observation_windows from anon, authenticated;
grant all on public.expansion_observation_windows to service_role;

create or replace function public.stage_private_expansion_observation_window(
  p_source_id uuid,
  p_external_org_id text,
  p_shelter_id uuid,
  p_display_name text,
  p_selection_fingerprint text,
  p_authorization_fingerprint text,
  p_selection_generated_at timestamptz,
  p_selected_dog_count integer,
  p_expires_at timestamptz
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  new_window_id uuid;
  active_count integer;
begin
  if p_source_id is null or p_external_org_id is null or p_shelter_id is null or
     p_display_name is null or p_selection_fingerprint is null or
     p_authorization_fingerprint is null or p_selection_generated_at is null or
     p_selected_dog_count is null or p_expires_at is null or
     p_external_org_id !~ '^[1-9][0-9]{0,11}$' or
     p_selection_fingerprint !~ '^[a-f0-9]{64}$' or
     p_authorization_fingerprint !~ '^[a-f0-9]{64}$' or
     p_selected_dog_count < 1 or p_selected_dog_count > 250 or
     p_selection_generated_at > clock_timestamp() or
     p_expires_at <= clock_timestamp() or p_expires_at <= p_selection_generated_at then
    raise exception 'invalid_private_observation_window';
  end if;
  if p_expires_at > p_selection_generated_at + interval '24 hours' then
    raise exception 'private_observation_window_exceeds_selection_freshness';
  end if;

  select count(*) into active_count
    from public.expansion_observation_windows
   where status = 'active' and expires_at > clock_timestamp();
  if active_count >= 2 then raise exception 'private_observation_window_capacity'; end if;

  update public.ingestion_sources
     set enabled = true,
         publication_eligible = false,
         last_sync_status = 'never',
         disabled_reason = 'Controlled multistate pilot: observing rosters without dog writes',
         updated_at = clock_timestamp()
   where id = p_source_id
     and source_type = 'rescuegroups'
     and external_org_id = p_external_org_id
     and shelter_id = p_shelter_id
     and display_name = p_display_name
     and enabled = false
     and publication_eligible = false
     and last_sync_status = 'disabled'
     and last_sync_attempt_at is null
     and last_successful_sync_at is null
     and disabled_reason = 'Controlled multistate pilot: registered pending separately approved activation';
  if not found then raise exception 'private_observation_source_precondition_failed'; end if;

  insert into public.expansion_observation_windows (
    source_id, external_org_id, shelter_id, selection_fingerprint, authorization_fingerprint,
    selection_generated_at, selected_dog_count, expires_at
  ) values (
    p_source_id, p_external_org_id, p_shelter_id, p_selection_fingerprint, p_authorization_fingerprint,
    p_selection_generated_at, p_selected_dog_count, p_expires_at
  ) returning id into new_window_id;

  return new_window_id;
end;
$$;

revoke all on function public.stage_private_expansion_observation_window(
  uuid, text, uuid, text, text, text, timestamptz, integer, timestamptz
) from public, anon, authenticated;
grant execute on function public.stage_private_expansion_observation_window(
  uuid, text, uuid, text, text, text, timestamptz, integer, timestamptz
) to service_role;
