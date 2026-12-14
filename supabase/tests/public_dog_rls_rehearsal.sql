-- Run only on an empty, disposable PostgreSQL database, as its owner.
-- From psql, invoke with: psql -X -v ON_ERROR_STOP=1 -f supabase/tests/public_dog_rls_rehearsal.sql
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
grant usage on schema auth to authenticated;
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table public.ingestion_sources (
  id int primary key, source_type text, external_org_id text,
  enabled boolean, publication_eligible boolean
);
create table public.dogs (
  id text primary key, shelter_id uuid, name text default 'Public Dog', description text, placement_note text,
  adoptable boolean default true, adoption_pending boolean, availability_status text default 'available',
  imported_status text default 'visible', urgency_level text, source text default 'rescuegroups',
  rescuegroups_id text default '1234', external_id text default '1234', rescuegroups_org_id text default '123',
  last_checked_at timestamptz default now(), placement_state text default 'MI',
  photo_url text default 'https://images.example.org/dog.jpg',
  adoption_url text default 'https://example.org/apply',
  source_url text, ingestion_source_id int default 1
);
grant select on public.dogs, public.ingestion_sources to anon, authenticated, service_role;
grant insert, update, delete on public.dogs to authenticated;
grant update on public.dogs to service_role;
insert into public.ingestion_sources values
  (1, 'rescuegroups', '123', true, true), (2, 'rescuegroups', '123', false, true),
  (3, 'rescuegroups', '123', true, false);
insert into public.dogs(id) values ('public'), ('adopted'), ('quarantined'), ('pending'), ('text-hold'),
  ('stale'), ('future'), ('disabled'), ('ineligible'), ('mismatch'), ('invalid-url'), ('manual-unverified');
update public.dogs set adoptable = false, availability_status = 'unavailable' where id = 'adopted';
update public.dogs set imported_status = 'quarantined' where id = 'quarantined';
update public.dogs set adoption_pending = true where id = 'pending';
update public.dogs set description = 'Adoption&nbsp;<b>pending</b>' where id = 'text-hold';
update public.dogs set last_checked_at = now() - interval '73 hours' where id = 'stale';
update public.dogs set last_checked_at = now() + interval '1 hour' where id = 'future';
update public.dogs set ingestion_source_id = 2 where id = 'disabled';
update public.dogs set ingestion_source_id = 3 where id = 'ineligible';
update public.dogs set external_id = '2345' where id = 'mismatch';
update public.dogs set adoption_url = 'http://example.org/apply' where id = 'invalid-url';
update public.dogs set source = 'manual', rescuegroups_id = null, rescuegroups_org_id = null where id = 'manual-unverified';
insert into public.dogs(id, rescuegroups_id, external_id)
select id, id, id from unnest(string_to_array(
  '22962707 22962730 22962800 22962955 22962956 22962963 22962967 22962969 22963001 22963169 22963269 22963275 22963280 22963284 22963287 22963296 22963301 22963302 22963309 22963347 22966033 22966040 22966066 22966079 22966108 22966361 22966364 22966376 22966402 22966404 22966413 22966427 22966561', ' '
)) as blocked(id);

update public.dogs set shelter_id = '00000000-0000-4000-8000-000000000011'
where id in ('public', 'adopted', 'quarantined');
update public.dogs set shelter_id = '00000000-0000-4000-8000-000000000022' where id = 'pending';

alter table public.dogs enable row level security;
create policy "Public read dogs" on public.dogs for select to anon using (true);
create policy dogs_select_own on public.dogs for select to authenticated using (shelter_id = auth.uid());
create policy dogs_insert_own on public.dogs for insert to authenticated with check (shelter_id = auth.uid());
create policy dogs_update_own on public.dogs for update to authenticated
  using (shelter_id = auth.uid()) with check (shelter_id = auth.uid());
create policy dogs_delete_own on public.dogs for delete to authenticated using (shelter_id = auth.uid());
\ir ../migrations/20261214223000_restrict_public_dog_records.sql

set role anon;
do $$ begin
  if (select array_agg(id) from public.dogs) is distinct from array['public'] then
    raise exception 'anon did not see exactly the public profile';
  end if;
  if exists (select adoption_url from public.dogs where id = 'quarantined') then
    raise exception 'anon retrieved a quarantined destination';
  end if;
end $$;
reset role;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000099';
do $$ begin
  if exists (select adoption_url from public.dogs) then
    raise exception 'unrelated authenticated user accessed dog records';
  end if;
end $$;
set request.jwt.claim.sub = '00000000-0000-4000-8000-000000000011';
do $$
declare affected integer;
begin
  if (select array_agg(id order by id) from public.dogs) is distinct from
      array['adopted', 'public', 'quarantined'] then
    raise exception 'authenticated ownership visibility changed';
  end if;
  if (select adoption_url from public.dogs where id = 'quarantined') is null then
    raise exception 'shelter owner could not read their own quarantined destination';
  end if;
  update public.dogs set name = 'Owner edit' where id = 'quarantined';
  get diagnostics affected = row_count;
  if affected <> 1 then raise exception 'owner cannot edit hidden record'; end if;
  update public.dogs set name = 'Unauthorized edit' where id = 'pending';
  get diagnostics affected = row_count;
  if affected <> 0 then raise exception 'owner edited another shelter record'; end if;
  insert into public.dogs(id, shelter_id, adoptable) values ('owner-created', auth.uid(), false);
  delete from public.dogs where id = 'owner-created';
  get diagnostics affected = row_count;
  if affected <> 1 then raise exception 'owner cannot delete hidden record'; end if;
  begin
    update public.dogs set shelter_id = '00000000-0000-4000-8000-000000000022' where id = 'quarantined';
    raise exception 'cross-owner transfer was allowed';
  exception when insufficient_privilege then null;
  end;
  delete from public.dogs where id = 'pending';
  get diagnostics affected = row_count;
  if affected <> 0 then raise exception 'owner deleted another shelter record'; end if;
  begin
    insert into public.dogs(id, shelter_id) values ('cross-owner', '00000000-0000-4000-8000-000000000022');
    raise exception 'cross-owner insert was allowed';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

set role service_role;
do $$ begin
  if (select count(*) from public.dogs) <> 45 then
    raise exception 'service-role access or historical retention changed';
  end if;
end $$;
update public.dogs set adoptable = false where id = 'public';
reset role;
set role anon;
do $$ begin
  if exists (select adoption_url from public.dogs) then
    raise exception 'profile was still available after service-role update';
  end if;
end $$;
reset role;

\ir ../rollbacks/20261214223000_restrict_public_dog_records.sql
do $$ begin
  if not (select relrowsecurity from pg_class where oid = 'public.dogs'::regclass) then
    raise exception 'rollback disabled preexisting RLS';
  end if;
end $$;

set role anon;
do $$ begin
  if (select count(*) from public.dogs) <> 45 then
    raise exception 'rollback did not restore the prior permissive anonymous policy';
  end if;
end $$;
reset role;
