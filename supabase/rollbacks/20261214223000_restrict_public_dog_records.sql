-- For separately approved rollback only. This restores prior anonymous visibility.
begin;
drop policy dogs_restrict_public_listing_reads on public.dogs;
commit;
