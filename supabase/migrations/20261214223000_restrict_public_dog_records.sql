begin;

-- Production already has RLS and an anonymous permissive SELECT policy.
-- Keep the authenticated shelter-owner policies and grants intact.
do $$
begin
  if not exists (
    select 1 from pg_class
    where oid = 'public.dogs'::regclass and relrowsecurity
  ) then
    raise exception 'Expected RLS to be enabled on public.dogs';
  end if;
end
$$;

create policy dogs_restrict_public_listing_reads
  on public.dogs as restrictive for select to anon
  using (
    adoptable is true
    and adoption_pending is not true
    and lower(btrim(availability_status)) in ('active', 'available', 'unknown')
    and lower(btrim(coalesce(imported_status, ''))) not in ('disabled', 'hidden', 'quarantined', 'unavailable')
    and lower(btrim(coalesce(urgency_level, ''))) <> 'adopted'
    and coalesce(name, '') !~* '\m(pending|adopted|unavailable)\M'
    and not exists (
      select from unnest(array[
        name, description, placement_note, to_jsonb(dogs)->>'bio', to_jsonb(dogs)->>'notes'
      ]) as listing(text)
      where regexp_replace(regexp_replace(listing.text, '<[^>]*>', ' ', 'g'), '&nbsp;|&#160;', ' ', 'gi')
        ~* '\m(adoption\s+pending|pending\s+adoption|application\s+pending|pending\s+application|on\s+hold|adoption\s+hold|hold\s+for\s+adoption|courtesy\s+(post|posting|listing)|no\s+longer\s+available|not\s+currently\s+available|unavailable\s+for\s+adoption|already\s+adopted|has\s+been\s+adopted|adoption\s+finalized)\M'
    )
    and case
      when lower(btrim(coalesce(source, ''))) = 'rescuegroups'
        or nullif(rescuegroups_id::text, '') is not null
        or nullif(rescuegroups_org_id::text, '') is not null
      then
        lower(btrim(source)) = 'rescuegroups'
        and nullif(btrim(rescuegroups_id::text), '') = nullif(btrim(external_id::text), '')
        and btrim(rescuegroups_id::text) not in (
          '22962707', '22962730', '22962800', '22962955', '22962956', '22962963',
          '22962967', '22962969', '22963001', '22963169', '22963269', '22963275',
          '22963280', '22963284', '22963287', '22963296', '22963301', '22963302',
          '22963309', '22963347', '22966033', '22966040', '22966066', '22966079',
          '22966108', '22966361', '22966364', '22966376', '22966402', '22966404',
          '22966413', '22966427', '22966561'
        )
        and last_checked_at between now() - interval '72 hours' and now()
        and upper(btrim(placement_state)) in (
          'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA','KS',
          'KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY',
          'NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV',
          'WI','WY','DC'
        )
        and btrim(photo_url) ~ '^https://[[:alnum:]-]+(\.[[:alnum:]-]+)+\.?(:[0-9]{1,5})?([/?#]|$)'
        and btrim(coalesce(nullif(adoption_url, ''), source_url))
          ~ '^https://[[:alnum:]-]+(\.[[:alnum:]-]+)+\.?(:[0-9]{1,5})?([/?#]|$)'
        and exists (
          select 1 from public.ingestion_sources s
          where s.id = dogs.ingestion_source_id
            and lower(btrim(s.source_type)) = 'rescuegroups'
            and nullif(btrim(s.external_org_id), '') = nullif(btrim(dogs.rescuegroups_org_id::text), '')
            and s.enabled is true
            and s.publication_eligible is true
        )
      else
        (
          to_jsonb(dogs)->'verified' = 'true'::jsonb
          or to_jsonb(dogs)->'availability_verified' = 'true'::jsonb
          or lower(btrim(to_jsonb(dogs)->>'source_confidence')) in ('current', 'trusted', 'verified')
        )
        and exists (
          select from unnest(array[source_url, adoption_url]) as destination(url)
          where btrim(destination.url) ~ '^https://'
            and btrim(destination.url) ~* '^https://([a-z0-9-]+\.)*(rescuegroups\.org|petfinder\.com|adoptapet\.com|shelterluv\.com|petango\.com)(:[0-9]{1,5})?([/?#]|$)'
        )
    end
  );

commit;
