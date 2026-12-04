-- Fallback blob storage for portable workspace snapshots when Supabase Storage is not
-- configured (counts against the database size limit; keep snapshot retention small).
create table if not exists hennesey.blobs (
  key         text primary key,
  data        bytea not null,
  created_at  timestamptz not null default now()
);
alter table hennesey.blobs enable row level security;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on hennesey.blobs from anon, authenticated';
  end if;
end
$$;
