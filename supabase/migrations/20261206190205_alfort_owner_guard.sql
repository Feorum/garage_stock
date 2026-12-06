begin;

alter table garage_board.alfort_direct_config add column owner_guard_url text
  check (owner_guard_url ~ '^https://script[.]google[.]com/macros/s/[A-Za-z0-9_-]{20,200}/exec$');

-- This endpoint is reachable only from the server with a claimed worker token.
-- The original importer credential is never returned.
create function public.garage_alfort_direct_owner_guard(p_worker uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  return (select jsonb_build_object('url', c.owner_guard_url, 'key',
    encode(extensions.hmac(convert_to('garage-alfort-owner-guard/key/v1','UTF8'),
      convert_to(v.decrypted_secret,'UTF8'),'sha256'),'hex'))
  from garage_board.alfort_direct_config c
  join public.garage_sheet_pull_feeds f on f.source_id=c.source_id
  join public.garage_sheet_sources s on s.id=c.source_id
  join vault.decrypted_secrets v on v.id=f.credential_secret_id
  where c.singleton and c.worker=p_worker and c.worker_kind='sync'
    and c.worker_expires_at>statement_timestamp() and c.owner_guard_url is not null
    and (s.active or c.journal is not null) and s.spreadsheet_id=c.book and f.reader_only and f.alfort_direct_enabled
    and f.sheet_gid='1349432906');
end;
$$;
revoke all on function public.garage_alfort_direct_owner_guard(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.garage_alfort_direct_owner_guard(uuid) to service_role;

insert into public.garage_schema_migrations(version) values('20261206190205');
notify pgrst,'reload schema';
commit;
