-- The database owns durable work and an exclusive writer lease. The Edge worker
-- receives only a one-use ticket from pg_net after the transaction commits.
begin;

alter table public.garage_sheet_pull_feeds add column alfort_direct_enabled boolean not null default false;
alter table garage_board.alfort_report_state add column direct_confirmed boolean not null default false;

create table garage_board.alfort_direct_config (
  singleton boolean primary key default true check (singleton),
  book text not null check (book='1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U'),
  probe_book text not null check (probe_book<>book and probe_book ~ '^[A-Za-z0-9_-]{10,128}$'),
  owner_email text not null,
  service_email text not null check (service_email='garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com'),
  source_id uuid references public.garage_sheet_pull_feeds(source_id),
  credential_id uuid,
  certificate text,
  probed_at timestamptz,
  job text check (job in ('provision','probe')),
  ticket uuid,
  ticket_expires_at timestamptz,
  worker uuid,
  worker_expires_at timestamptz,
  worker_kind text check (worker_kind in ('provision','probe','sync')),
  worker_seq bigint,
  applied_seq bigint not null default 0,
  more_work boolean not null default false,
  journal jsonb,
  review jsonb not null default '[]',
  failures int not null default 0,
  retry_at timestamptz not null default '-infinity',
  last_code text,
  last_updated integer not null default 0
);
create table garage_board.alfort_direct_dirty (
  singleton boolean primary key default true check (singleton),
  seq bigint not null default 0
);
insert into garage_board.alfort_direct_dirty default values;
alter table garage_board.alfort_direct_config enable row level security;
alter table garage_board.alfort_direct_dirty enable row level security;
revoke all on garage_board.alfort_direct_config,garage_board.alfort_direct_dirty from public,anon,authenticated,service_role;

create function garage_board.alfort_direct_kick() returns void
language plpgsql set search_path=pg_catalog as $$
declare c garage_board.alfort_direct_config%rowtype; new_ticket uuid; now_at timestamptz:=clock_timestamp();
begin
  -- Never wait on the worker from a transaction that owns an order/feed lock.
  select * into c from garage_board.alfort_direct_config where singleton for update skip locked;
  if not found or c.worker_expires_at>now_at or c.ticket_expires_at>now_at or c.retry_at>now_at then return; end if;
  if c.job is null and (c.source_id is null or (c.journal is null and not c.more_work
    and c.applied_seq=(select seq from garage_board.alfort_direct_dirty where singleton))) then return; end if;
  if c.worker is not null or c.ticket is not null then
    c.failures:=c.failures+1;
    update garage_board.alfort_direct_config set worker=null,worker_expires_at=null,worker_kind=null,
      worker_seq=null,ticket=null,ticket_expires_at=null,failures=c.failures,
      last_code=case when c.worker is not null then 'direct_worker_expired' else 'direct_ticket_expired' end
      where singleton;
  end if;
  if c.failures>=6 then return; end if;
  new_ticket:=gen_random_uuid();
  begin
    execute 'select net.http_post(url := $1, body := $2, timeout_milliseconds := 120000)' using
      'https://cjcevfdhzaemxqhhxtrt.supabase.co/functions/v1/alfort-direct',jsonb_build_object('ticket',new_ticket);
  exception when others then
    -- A network extension/queue error must never undo a confirmed app action.
    update garage_board.alfort_direct_config set failures=c.failures+1,
      last_code='direct_queue_unavailable',retry_at=now_at+interval '1 minute' where singleton;
    return;
  end;
  update garage_board.alfort_direct_config set ticket=new_ticket,ticket_expires_at=now_at+interval '75 seconds' where singleton;
end $$;

create function garage_board.alfort_direct_admin(p_action text,p_data jsonb default '{}') returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare c garage_board.alfort_direct_config%rowtype; source public.garage_sheet_sources%rowtype;
  feed public.garage_sheet_pull_feeds%rowtype; primary_book constant text:='1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U';
  writer constant text:='garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com';
begin
  -- Only the database operator can run this private invoker function.
  if current_user<>'postgres' then raise exception using errcode='42501',message='Database operator required.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('garage-alfort-direct-admin',0));
  select * into c from garage_board.alfort_direct_config where singleton for update;
  if p_action='setup' then
    if p_data->>'book' is distinct from primary_book or p_data->>'service_email' is distinct from writer
      or not coalesce(p_data->>'owner_email' ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$',false)
      or length(p_data->>'owner_email')>254
      or not coalesce(p_data->>'probe_book' ~ '^[A-Za-z0-9_-]{10,128}$',false)
      or p_data->>'probe_book'=primary_book then raise exception 'Invalid pinned ALFORT configuration.'; end if;
    if c.worker_expires_at>clock_timestamp() or c.source_id is not null or c.journal is not null then
      raise exception 'Stop and settle the current ALFORT worker before setup.';
    end if;
    insert into garage_board.alfort_direct_config(book,probe_book,owner_email,service_email,job)
      values(primary_book,p_data->>'probe_book',lower(p_data->>'owner_email'),writer,'provision')
    on conflict(singleton) do update set probe_book=excluded.probe_book,owner_email=excluded.owner_email,
      job=case when alfort_direct_config.credential_id is null then 'provision' end,
      probed_at=null,ticket=null,ticket_expires_at=null,worker=null,worker_expires_at=null,worker_kind=null,
      failures=0,retry_at='-infinity',last_code=null;
  elsif p_action='probe' then
    if c.source_id is not null or c.credential_id is null or c.worker_expires_at>clock_timestamp() then
      raise exception 'Direct ALFORT must be provisioned and stopped before the synthetic probe.';
    end if;
    update garage_board.alfort_direct_config set probed_at=null,job='probe',failures=0,retry_at='-infinity',
      last_code=null,ticket=null,ticket_expires_at=null,worker=null,worker_expires_at=null,worker_kind=null where singleton;
  elsif p_action in ('enable','disable') then
    if c.book is null or c.job is not null or c.journal is not null or c.worker_expires_at>clock_timestamp() then
      raise exception 'The current ALFORT worker must be settled first.';
    end if;
    select * into source from public.garage_sheet_sources where spreadsheet_id=primary_book for update;
    if source.id is null then raise exception 'The pinned spreadsheet must be connected.'; end if;
    select * into feed from public.garage_sheet_pull_feeds where source_id=source.id for update;
    if p_action='enable' then
      if p_data->'script_stopped' is distinct from 'true'::jsonb or c.probed_at is null or c.credential_id is null
        or feed.sheet_gid is distinct from '1349432906' or not feed.reader_only or not source.active
        or not exists(select from public.profiles where id=source.owner_id and active and role='admin')
        or feed.lease_expires_at>clock_timestamp()
        or exists(select from garage_board.alfort_report_state where source_id=source.id and pending_block is not null)
        or exists(select from garage_board.alfort_progress_pending where source_id=source.id) then
        raise exception 'Direct ALFORT requires a passed probe, a stopped legacy writer, and settled operations.';
      end if;
      update public.garage_sheet_pull_feeds set alfort_direct_enabled=true where source_id=source.id;
      update garage_board.alfort_direct_config set source_id=source.id,more_work=true,failures=0,
        retry_at='-infinity',last_code=null where singleton;
    else
      if exists(select from garage_board.alfort_progress_pending where source_id=source.id and dispatched_at is not null) then
        raise exception 'An ALFORT write is awaiting exact acknowledgement.';
      end if;
      update public.garage_sheet_pull_feeds set alfort_direct_enabled=false where source_id=source.id;
      if c.source_id=source.id then
        delete from garage_board.alfort_progress_pending where source_id=source.id and dispatched_at is null;
      end if;
      update garage_board.alfort_direct_config set source_id=null,more_work=false,ticket=null,ticket_expires_at=null,
        worker=null,worker_expires_at=null,worker_kind=null where singleton;
    end if;
  elsif p_action='retry' then
    update garage_board.alfort_direct_config set failures=0,retry_at='-infinity' where singleton;
  elsif p_action is distinct from 'status' then
    raise exception 'Unknown ALFORT operator action.';
  end if;
  if p_action<>'status' then perform garage_board.alfort_direct_kick(); end if;
  select * into c from garage_board.alfort_direct_config where singleton;
  return jsonb_build_object('configured',found,'enabled',c.source_id is not null,
    'certificate',c.certificate,'probed_at',c.probed_at,'job',c.job,'last_code',c.last_code,
    'last_updated',c.last_updated,'failures',c.failures,'journal_phase',c.journal->>'phase');
end $$;

create function public.garage_alfort_direct_status() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select jsonb_build_object('enabled',c.source_id is not null,'last_code',c.last_code,
    'last_updated',c.last_updated,'review_count',jsonb_array_length(c.review))
  from garage_board.alfort_direct_config c
  join public.garage_sheet_sources s on s.spreadsheet_id=c.book
  where c.singleton and s.owner_id=auth.uid() and public.garage_is_owner()
$$;

create function garage_board.alfort_direct_journal_valid(p_old jsonb,p_new jsonb,p_action text,p_kind text)
returns boolean language plpgsql immutable set search_path=pg_catalog as $$
declare phase text:=p_old->>'phase'; next_phase text:=p_new->>'phase';
begin
  if p_new is null then return false; end if;
  if p_new='null'::jsonb then
    return p_action='journal' and coalesce(phase in ('adding','releasing'),false);
  end if;
  if jsonb_typeof(p_new) is distinct from 'object' or octet_length(p_new::text)>32768
    or not coalesce(p_new->>'nonce' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false)
    or not coalesce(p_new->>'id' ~ '^[0-9]{1,10}$' and jsonb_typeof(p_new->'id')='number',false)
    or (p_new->>'id')::bigint not between 0 and 2147483647 then return false; end if;
  if p_old is not null and (p_old->'nonce' is distinct from p_new->'nonce' or p_old->'id' is distinct from p_new->'id') then
    return false;
  end if;
  if next_phase in ('dispatched','settled') then
    if not coalesce(p_new->>'identity_hash' ~ '^[0-9a-f]{64}$',false)
      or jsonb_typeof(p_new->'rows') is distinct from 'array' then return false; end if;
    if jsonb_array_length(p_new->'rows') not between 1 and 20 or exists(
      select from jsonb_array_elements(p_new->'rows') r
      where not coalesce(r->>'row_number' ~ '^[0-9]{1,4}$' and (r->>'row_number')::integer between 3 and 5000
        and r->>'generation' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        and r->>'before_hash' ~ '^[0-9a-f]{64}$' and r->>'after_hash' ~ '^[0-9a-f]{64}$',false)
    ) then return false; end if;
  end if;
  return coalesce(case p_action
    when 'journal' then (phase is null and next_phase='adding')
      or (phase='adding' and next_phase in ('protected','releasing'))
      or (phase in ('protected','settled') and next_phase='releasing')
      or (p_kind='probe' and phase='protected' and next_phase='dispatched')
      or (p_kind='probe' and phase='dispatched' and next_phase='settled' and p_new-'phase'=p_old-'phase')
    when 'dispatch' then phase='protected' and next_phase='dispatched'
    when 'ack' then phase='dispatched' and next_phase='settled' and p_new-'phase'=p_old-'phase'
    when 'reject' then phase='dispatched' and next_phase='settled' and p_new-'phase'=p_old-'phase'
    else false end,false);
end $$;

create function public.garage_alfort_direct(p_action text,p_token uuid,p_data jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare c garage_board.alfort_direct_config%rowtype; now_at timestamptz:=clock_timestamp();
  kind text; new_worker uuid; dirty_seq bigint; private_key text; certificate_value text;
  secret_id uuid; ok boolean; deferred_work boolean; updated_count integer; code text; new_journal jsonb;
begin
  if p_token is null or jsonb_typeof(p_data) is distinct from 'object' then
    if p_action='claim' then return null; end if;
    return 'false';
  end if;
  if p_action='claim' then
    -- A guessed/replayed ticket never reaches a valid worker or blocks app work.
    select * into c from garage_board.alfort_direct_config where singleton and ticket=p_token
      and ticket_expires_at>now_at and worker is null for update;
    if not found then return null; end if;
    kind:=coalesce(c.job,case when c.source_id is not null then 'sync' end);
    if kind is null then return null; end if;
    new_worker:=gen_random_uuid();
    while new_worker=p_token loop new_worker:=gen_random_uuid(); end loop;
    select seq into dirty_seq from garage_board.alfort_direct_dirty where singleton;
    update garage_board.alfort_direct_config set ticket=null,ticket_expires_at=null,
      worker=new_worker,worker_kind=kind,
      worker_seq=case when kind='sync' and c.journal is null then dirty_seq end,
      -- Edge execution is capped at 400s. Allow a full additional margin before
      -- issuing any lease that could interact with a prior worker's journal.
      worker_expires_at=now_at+interval '8 minutes' where singleton;
    return jsonb_build_object('worker',new_worker,'kind',kind,'gid','1349432906',
      'book',case when kind='probe' then c.probe_book else c.book end,'owner_email',c.owner_email,
      'service_email',c.service_email,'journal',c.journal);
  end if;

  select * into c from garage_board.alfort_direct_config where singleton and worker=p_token
    and worker_expires_at>now_at for update;
  if not found then return 'false'; end if;
  if p_action='credential' and c.worker_kind in ('probe','sync') then
    execute 'select decrypted_secret from vault.decrypted_secrets where id=$1' into private_key using c.credential_id;
    return case when private_key is not null then jsonb_build_object('private_key',private_key) else 'false' end;
  elsif p_action='provision' and c.worker_kind='provision' and c.credential_id is null then
    private_key:=p_data->>'private_key';
    certificate_value:=p_data->>'certificate';
    if not coalesce(length(private_key) between 1000 and 8192
      and rtrim(private_key,E'\r\n') ~ '^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----$',false)
      or not coalesce(length(certificate_value) between 600 and 8192
      and rtrim(certificate_value,E'\r\n') ~ '^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----$',false) then return 'false'; end if;
    execute 'select vault.create_secret($1,$2,$3)' into secret_id using private_key,
      'garage-alfort-direct-google','PKCS8 private key for the pinned ALFORT Google identity';
    update garage_board.alfort_direct_config set credential_id=secret_id,certificate=certificate_value where singleton;
    return 'true';
  elsif p_action='finish' then
    if jsonb_typeof(p_data->'ok') is distinct from 'boolean'
      or not coalesce(p_data->>'updated' ~ '^[0-9]{1,2}$',false)
      or (p_data->>'updated')::integer>20
      or not coalesce(p_data->>'code' ~ '^(google|sheet|alfort|direct|probe)_[a-z0-9_]{1,63}$',false) then return 'false'; end if;
    ok:=(p_data->>'ok')::boolean;
    updated_count:=(p_data->>'updated')::integer;
    code:=p_data->>'code';
    if ok and (c.journal is not null or (c.worker_kind='provision' and c.credential_id is null)
      or (c.worker_kind='sync' and exists(select from garage_board.alfort_progress_pending
        where source_id=c.source_id and dispatched_at is not null))) then return 'false'; end if;
    deferred_work:=ok and c.worker_kind='sync' and exists(
      select from garage_board.alfort_progress_pending where source_id=c.source_id and lease_token=c.worker
        and dispatched_at is null
    );
    update garage_board.alfort_direct_config set
      worker=null,worker_kind=null,worker_expires_at=null,worker_seq=null,
      last_code=case when deferred_work then 'alfort_deferred_rows' else code end,
      last_updated=case when ok then updated_count else 0 end,
      job=case when ok or (c.worker_kind='provision' and c.credential_id is not null) then null else c.job end,
      probed_at=case when ok and c.worker_kind='probe' then now_at else c.probed_at end,
      applied_seq=case when ok then coalesce(c.worker_seq,c.applied_seq) else c.applied_seq end,
      more_work=c.more_work or deferred_work,
      failures=case when ok and (not deferred_work or updated_count>0) then 0 else c.failures+1 end,
      retry_at=case when deferred_work and updated_count>0 then now_at+interval '1 minute'
        when ok and not deferred_work then '-infinity'::timestamptz
        else now_at+least(15,1<<least(c.failures,4))*interval '1 minute' end
      where singleton;
    if ok then perform garage_board.alfort_direct_kick(); end if;
    return 'true';
  elsif p_action='journal' and c.worker_kind in ('probe','sync') then
    new_journal:=p_data->'journal';
    if not garage_board.alfort_direct_journal_valid(c.journal,new_journal,p_action,c.worker_kind) then return 'false'; end if;
    if new_journal='null'::jsonb and c.worker_kind='sync' and exists(select from garage_board.alfort_progress_pending
      where source_id=c.source_id and dispatched_at is not null) then return 'false'; end if;
    update garage_board.alfort_direct_config set journal=nullif(new_journal,'null'::jsonb) where singleton;
    return 'true';
  elsif c.worker_kind='sync' and p_action in ('prepare','dispatch','ack','reject') then
    return garage_board.alfort_direct_sync(c,p_action,p_data);
  end if;
  return 'false';
end $$;

revoke all on function garage_board.alfort_direct_admin(text,jsonb),garage_board.alfort_direct_kick(),
  garage_board.alfort_direct_journal_valid(jsonb,jsonb,text,text),
  public.garage_alfort_direct(text,uuid,jsonb),public.garage_alfort_direct_status() from public,anon,authenticated,service_role;
grant execute on function public.garage_alfort_direct(text,uuid,jsonb) to service_role;
grant execute on function public.garage_alfort_direct_status() to authenticated;

-- Both writer modes use the same report planner and confirmation evidence.
create or replace function garage_board.alfort_strip_report(p_source uuid,p_raw jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare saved garage_board.alfort_report_state%rowtype; issued garage_board.alfort_progress_pending%rowtype;
  note text:=p_raw->>'notes'; source_key_value text; block text; pos integer; prefix text;
  prefix_hash text; progress boolean; checked boolean;
begin
  if note is null or p_raw->>'profile' is distinct from 'alfort_v1' or note not like '%[Garage ALFORT%' then return p_raw; end if;
  source_key_value:=garage_board.alfort_day_key(p_raw->>'date')||'|'||upper(btrim(p_raw->>'vin'));
  select * into saved from garage_board.alfort_report_state where source_id=p_source and source_key=source_key_value;
  if not found then return p_raw; end if;
  select alfort_progress_lease is not null or alfort_direct_enabled or saved.direct_confirmed into progress from public.garage_sheet_pull_feeds where source_id=p_source;
  prefix_hash:=saved.append_prefix_hash;
  if progress then
    checked:=case lower(btrim(p_raw->>'completion')) when 'true' then true when 'false' then false end;
    select * into issued from garage_board.alfort_progress_pending where source_id=p_source and source_key=source_key_value
      and dispatched_at is not null;
    if garage_board.alfort_progress_hash(note,checked)=issued.after_hash then
      block:=nullif(issued.command->>'block','');
      prefix_hash:=issued.append_prefix_hash;
    end if;
  end if;
  if block is null then block:=saved.pending_block; end if;
  pos:=garage_board.alfort_report_position(note,block);
  if pos is null then
    block:=saved.confirmed_block;
    prefix_hash:=saved.append_prefix_hash;
    pos:=garage_board.alfort_report_position(note,block);
  end if;
  if pos is null then return p_raw; end if;
  prefix:=left(note,pos-1);
  if right(prefix,2)=E'\n\n' and (not progress or public.garage_sheet_hash(prefix)=prefix_hash) then prefix:=left(prefix,-2); end if;
  return jsonb_set(p_raw,'{notes}',to_jsonb(prefix||substr(note,pos+length(block))));
end $$;

create or replace function public.garage_alfort_completion_commands(p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  if exists(select from public.garage_sheet_pull_feeds where source_id=p_source_id and (alfort_progress_lease is not null or alfort_direct_enabled)) then
    return jsonb_build_object('version',p_expected_version,'commands','[]'::jsonb,'review','[]'::jsonb,
      'confirmed',0,'confirmed_rows','[]'::jsonb,'waiting',0);
  end if;
  return garage_board.garage_alfort_completion_commands(p_source_id,p_lease_token,p_expected_version,p_rows);
end $$;

create function garage_board.alfort_progress_observation_valid(p_rows jsonb) returns boolean
language plpgsql immutable set search_path=pg_catalog as $$
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then return false; end if;
  if jsonb_array_length(p_rows)>4998 or octet_length(p_rows::text)>12582912 then return false; end if;
  if exists(select from jsonb_to_recordset(p_rows) as x(row_number integer,source_key text,vin text,notes text,checked boolean,blocked boolean)
    where x.row_number is null or x.row_number not between 3 and 5000 or x.vin is null or x.notes is null or x.blocked is null
      or (x.source_key is not null and (x.source_key !~ '^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$'
        or split_part(x.source_key,'|',2)<>x.vin)))
    or exists(select from jsonb_to_recordset(p_rows) as x(row_number integer) group by x.row_number having count(*)>1) then return false; end if;
  return true;
end $$;

create function garage_board.alfort_progress_prepare(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb,read_at timestamptz
) returns jsonb language plpgsql set search_path=pg_catalog as $$
declare item record; saved garage_board.alfort_report_state%rowtype; issued garage_board.alfort_progress_pending%rowtype;
  parent public.garage_orders%rowtype; intent record; legacy_baseline text;
  code text; baseline text; after_note text; start_pos integer; prefix text; suffix text;
  prefix_hash text; remove_separator boolean; claim_check boolean; command jsonb;
  commands jsonb:='[]'; review jsonb:='[]'; confirmed_rows jsonb:='[]'; waiting integer:=0;
begin
  if not garage_board.alfort_progress_observation_valid(p_rows) then raise exception 'Invalid ALFORT write observation.'; end if;
  delete from garage_board.alfort_progress_pending where source_id=p_source_id and dispatched_at is null;
  for item in
    with observed as materialized (
      select * from jsonb_to_recordset(p_rows) as x(row_number integer,source_key text,vin text,notes text,checked boolean,blocked boolean)
    ), unresolved as (
      select distinct upper(vin) as vin from observed where source_key is null
    ), matched as (
      select x.*,k.order_id,count(*) over (partition by k.order_id) order_matches,u.vin is not null as uncertain_vin
      from observed x join public.garage_sheet_order_keys(p_source_id) k on k.source_key=x.source_key
      left join unresolved u on u.vin=x.vin
    )
    select * from matched order by order_id,row_number
  loop
    select * into parent from public.garage_orders where id=item.order_id for share;
    if not found or parent.deleted_at is not null or parent.status not in ('published','closed') then continue; end if;
    select * into saved from garage_board.alfort_report_state where source_id=p_source_id and source_key=item.source_key;
    select * into issued from garage_board.alfort_progress_pending where source_id=p_source_id and source_key=item.source_key;
    select * into intent from garage_board.alfort_progress_intent(parent.id,parent.order_number,parent.status='closed');
    if intent.block='' and saved.order_id is null and issued.order_id is null then continue; end if;
    baseline:=garage_board.alfort_progress_hash(item.notes,item.checked);
    code:=null;
    if item.order_matches<>1 or item.uncertain_vin or not garage_board.alfort_progress_target(p_source_id,item.source_key,parent.id)
      or (saved.order_id is not null and saved.order_id<>parent.id) or (issued.order_id is not null and issued.order_id<>parent.id) then
      code:='ALFORT_REPORT_IDENTITY_REVIEW';
    elsif item.blocked or item.checked is null then
      code:='ALFORT_REPORT_CELL_REVIEW';
    elsif issued.dispatched_at is not null then
      if issued.lease_token=p_lease_token or read_at<=issued.dispatched_at
        or baseline not in (issued.before_hash,issued.after_hash) then
        code:='ALFORT_REPORT_BLOCK_REVIEW';
      else
        -- A later exact before-state also settles a preflight that never sent
        -- a Google write. The reader retains protection on any uncertain write.
        if baseline=issued.after_hash then
          saved.confirmed_block:=nullif(issued.command->>'block','');
          saved.confirmed_check:=saved.confirmed_check or issued.claims_checkbox;
          saved.append_prefix_hash:=issued.append_prefix_hash;
          update garage_board.alfort_report_state set confirmed_block=saved.confirmed_block,
            confirmed_check=saved.confirmed_check,append_prefix_hash=saved.append_prefix_hash
            where source_id=p_source_id and source_key=item.source_key;
        end if;
        delete from garage_board.alfort_progress_pending where source_id=p_source_id and source_key=item.source_key;
      end if;
    end if;
    if code is null then
      -- Legacy trigger and protections must be settled before switching
      -- protocols. Recover the exact issued legacy block if it landed.
      if saved.pending_block is not null then
        legacy_baseline:=saved.pending_baseline;
        if item.checked and garage_board.alfort_report_position(item.notes,saved.pending_block) is not null then
          saved.confirmed_block:=saved.pending_block;
          saved.confirmed_check:=true;
        elsif legacy_baseline is distinct from baseline then
          code:='ALFORT_REPORT_BLOCK_REVIEW';
        end if;
        if code is null then
          update garage_board.alfort_report_state set confirmed_block=saved.confirmed_block,confirmed_check=saved.confirmed_check,
            pending_block=null,pending_baseline=null where source_id=p_source_id and source_key=item.source_key;
        end if;
      end if;
    end if;
    if code is null then
      start_pos:=garage_board.alfort_report_position(item.notes,saved.confirmed_block);
      if (saved.confirmed_block is not null and start_pos is null)
        or (saved.confirmed_block is null and (item.notes like '%[Garage ALFORT%' or item.notes like '%[/Garage ALFORT%')) then
        code:='ALFORT_REPORT_BLOCK_REVIEW';
      elsif item.checked and saved.confirmed_block is null then
        -- A manager's historical checkbox is never attributed to the app.
        continue;
      elsif intent.block is null or length(intent.block)>20000 or (parent.status='closed' and not intent.complete) then
        code:='ALFORT_REPORT_WORK_REVIEW';
      elsif intent.block=coalesce(saved.confirmed_block,'') and (not intent.complete or item.checked) then
        if saved.confirmed_block is not null and (not item.checked or saved.confirmed_check) then
          confirmed_rows:=confirmed_rows||jsonb_build_array(item.row_number);
        end if;
      else
        prefix_hash:=saved.append_prefix_hash;
        remove_separator:=false;
        if start_pos is null then
          prefix:=case when item.notes<>'' then item.notes||E'\n\n' else '' end;
          prefix_hash:=case when prefix<>'' then public.garage_sheet_hash(prefix) end;
          suffix:='';
        else
          prefix:=left(item.notes,start_pos-1);
          suffix:=substr(item.notes,start_pos+length(saved.confirmed_block));
          if intent.block='' then
            remove_separator:=coalesce(right(prefix,2)=E'\n\n' and public.garage_sheet_hash(prefix)=prefix_hash,false);
            if remove_separator then prefix:=left(prefix,-2); end if;
            prefix_hash:=null;
          end if;
        end if;
        after_note:=prefix||intent.block||suffix;
        claim_check:=intent.complete and not item.checked;
        if length(after_note)>50000 then
          code:='ALFORT_REPORT_WORK_REVIEW';
        elsif after_note<>item.notes or claim_check then
          waiting:=waiting+1;
          if jsonb_array_length(commands)<20 then
            command:=jsonb_build_object('row_number',item.row_number,'source_key',item.source_key,'order_number',parent.order_number,
              'block',intent.block,'previous_block',saved.confirmed_block,'complete',intent.complete,'remove_separator',remove_separator,
              'generation',gen_random_uuid());
            insert into garage_board.alfort_report_state(source_id,source_key,order_id) values(p_source_id,item.source_key,parent.id)
              on conflict(source_id,source_key) do nothing;
            insert into garage_board.alfort_progress_pending(source_id,source_key,order_id,lease_token,issued_at,command,
              before_hash,after_hash,append_prefix_hash,claims_checkbox)
              values(p_source_id,item.source_key,parent.id,p_lease_token,clock_timestamp(),command,baseline,
                garage_board.alfort_progress_hash(after_note,item.checked or claim_check),prefix_hash,claim_check);
            commands:=commands||jsonb_build_array(command);
          end if;
        end if;
      end if;
    end if;
    if code is not null then
      review:=review||jsonb_build_array(jsonb_build_object('row_number',item.row_number,'source_key',item.source_key,
        'vehicle',parent.vehicle,'planned_date',parent.planned_date,'reason_codes',jsonb_build_array(code)));
    end if;
  end loop;
  select coalesce(jsonb_agg(x order by (x->>'row_number')::integer),'[]'::jsonb) into commands from jsonb_array_elements(commands) x;
  return jsonb_build_object('version',p_expected_version,'commands',commands,'review',review,
    'confirmed',jsonb_array_length(confirmed_rows),'confirmed_rows',confirmed_rows,'waiting',waiting);
end $$;

create or replace function public.garage_alfort_progress_commands(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare read_at timestamptz;
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  if exists(select from public.garage_sheet_pull_feeds where source_id=p_source_id and alfort_direct_enabled) then
    return jsonb_build_object('version',p_expected_version,'commands','[]'::jsonb,'review','[]'::jsonb,
      'confirmed',0,'confirmed_rows','[]'::jsonb,'waiting',0);
  end if;
  select complete_read_at into read_at from garage_board.alfort_mirror_reads where source_id=p_source_id and complete_lease=p_lease_token;
  if read_at is null or not garage_board.is_alfort_feed(p_source_id) or not exists(
    select from public.garage_sheet_pull_feeds where source_id=p_source_id and alfort_capture_lease=p_lease_token and reader_only
  ) then raise exception using errcode='22023',message='A fresh ALFORT observation is required.'; end if;
  update public.garage_sheet_pull_feeds set alfort_progress_lease=p_lease_token where source_id=p_source_id;
  return garage_board.alfort_progress_prepare(p_source_id,p_lease_token,p_expected_version,p_rows,read_at);
end $$;

create function garage_board.alfort_progress_dispatch(p_source_id uuid,p_token uuid,p_commands jsonb)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare issued garage_board.alfort_progress_pending%rowtype; parent public.garage_orders%rowtype; intent record;
  command_value jsonb; seen uuid[]:='{}';
begin
  if jsonb_typeof(p_commands) is distinct from 'array' then return false; end if;
  if jsonb_array_length(p_commands) not between 1 and 20 or octet_length(p_commands::text)>1677722 then return false; end if;
  for command_value in select x from jsonb_array_elements(p_commands) x order by x->>'source_key'
  loop
    select * into issued from garage_board.alfort_progress_pending where source_id=p_source_id and source_key=command_value->>'source_key';
    if not found or issued.command is distinct from command_value or issued.lease_token is distinct from p_token
      or issued.issued_at<=clock_timestamp()-interval '90 seconds' or issued.order_id=any(seen) then return false; end if;
    seen:=array_append(seen,issued.order_id);
  end loop;
  -- Take locks in the same order as progress planning and hold them through
  -- the dispatch marker. Work operations serialize on the same parent row.
  for parent in select * from public.garage_orders where id=any(seen) order by id for update
  loop
    select * into strict issued from garage_board.alfort_progress_pending item where item.source_id=p_source_id
      and item.order_id=parent.id and item.lease_token=p_token;
    if not garage_board.alfort_progress_target(p_source_id,issued.source_key,parent.id) then return false; end if;
    select * into intent from garage_board.alfort_progress_intent(parent.id,parent.order_number,parent.status='closed');
    if row(parent.order_number,intent.block,intent.complete) is distinct from
      row(issued.command->>'order_number',issued.command->>'block',(issued.command->>'complete')::boolean)
      or (parent.status='closed' and not intent.complete) or exists(select from garage_board.alfort_progress_pending other where other.order_id=parent.id
        and other.dispatched_at is not null and (other.source_id,other.source_key)<>(issued.source_id,issued.source_key)) then
      return false;
    end if;
  end loop;
  if (select count(*) from public.garage_orders where id=any(seen))<>cardinality(seen) then return false; end if;
  update garage_board.alfort_progress_pending set dispatched_at=clock_timestamp()
    where source_id=p_source_id and lease_token=p_token and order_id=any(seen) and dispatched_at is null;
  return true;
end $$;

create or replace function public.garage_alfort_progress_dispatch(p_source_id uuid,p_secret text,p_spreadsheet_id text,p_sheet_gid text,p_commands jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare feed public.garage_sheet_pull_feeds%rowtype; source public.garage_sheet_sources%rowtype;
begin
  if jsonb_typeof(p_commands) is distinct from 'array' then return false; end if;
  if jsonb_array_length(p_commands) not between 1 and 20
    or octet_length(p_commands::text)>1677722 then return false; end if;
  select * into source from public.garage_sheet_sources where id=p_source_id for update;
  if not found or not source.active or p_secret is null or source.secret_hash is distinct from public.garage_sheet_hash(p_secret)
    or source.spreadsheet_id is distinct from p_spreadsheet_id then return false; end if;
  perform from public.profiles where id=source.owner_id and active and role='admin' for share;
  if not found then return false; end if;
  select * into feed from public.garage_sheet_pull_feeds where source_id=p_source_id for update;
  if not found or feed.alfort_direct_enabled or not feed.reader_only or feed.sheet_gid is distinct from p_sheet_gid or not garage_board.is_alfort_feed(p_source_id)
    or not garage_board.alfort_complete_lease(p_source_id,feed.alfort_progress_lease) then return false; end if;
  return garage_board.alfort_progress_dispatch(p_source_id,feed.alfort_progress_lease,p_commands);
end $$;


create function garage_board.alfort_direct_sync(c garage_board.alfort_direct_config,p_action text,p_data jsonb)
returns jsonb language plpgsql set search_path=pg_catalog as $$
declare source public.garage_sheet_sources%rowtype; feed public.garage_sheet_pull_feeds%rowtype;
  observed jsonb:=p_data->'rows'; commands jsonb:=p_data->'commands'; next_journal jsonb:=p_data->'journal';
  plan jsonb; issued garage_board.alfort_progress_pending%rowtype; recorded integer:=0;
begin
  if p_action in ('prepare','dispatch') then
    select * into source from public.garage_sheet_sources where id=c.source_id for share;
    if not found or not source.active or source.spreadsheet_id is distinct from c.book then return 'false'; end if;
    perform from public.profiles where id=source.owner_id and active and role='admin' for share;
    if not found then return 'false'; end if;
    select * into feed from public.garage_sheet_pull_feeds where source_id=c.source_id for share;
    if not found or not feed.alfort_direct_enabled or not feed.reader_only or feed.sheet_gid is distinct from '1349432906'
      or exists(select from garage_board.alfort_progress_pending
        where source_id=c.source_id and dispatched_at is not null) then return 'false'; end if;
  end if;
  if p_action='prepare' then
    if c.journal is not null and c.journal->>'phase' is distinct from 'protected' then return 'false'; end if;
    plan:=garage_board.alfort_progress_prepare(c.source_id,c.worker,feed.state_version,observed,clock_timestamp());
    update garage_board.alfort_direct_config set review=plan->'review',
      more_work=(plan->>'waiting')::integer>jsonb_array_length(plan->'commands') where singleton;
    return jsonb_build_object('commands',plan->'commands');
  end if;
  if not garage_board.alfort_direct_journal_valid(c.journal,next_journal,p_action,c.worker_kind) then return 'false'; end if;
  if p_action='dispatch' then
    if jsonb_typeof(commands) is distinct from 'array' then return 'false'; end if;
    if jsonb_array_length(commands) is distinct from jsonb_array_length(next_journal->'rows')
      or exists(select from jsonb_array_elements(commands) command where not exists(
        select from jsonb_array_elements(next_journal->'rows') row_data
        where command->'row_number'=row_data->'row_number' and command->'generation'=row_data->'generation'))
      or not garage_board.alfort_progress_dispatch(c.source_id,c.worker,commands) then return 'false'; end if;
    update garage_board.alfort_direct_config set journal=next_journal where singleton;
    return 'true';
  end if;

  -- Recovery can acknowledge a prior worker's write, but its journal binds
  -- the exact generations the DB dispatched. No new planning occurs here.
  if p_action='ack' then
    if not garage_board.alfort_progress_observation_valid(observed) then return 'false'; end if;
    for issued in select * from garage_board.alfort_progress_pending where source_id=c.source_id
      and dispatched_at is not null order by source_key for update
    loop
      if not exists(
        select from jsonb_to_recordset(observed) as x(row_number integer,source_key text,vin text,notes text,checked boolean,blocked boolean)
        where x.source_key=issued.source_key and x.row_number=(issued.command->>'row_number')::integer
          and not x.blocked and garage_board.alfort_progress_hash(x.notes,x.checked)=issued.after_hash
      ) or exists(
        select from jsonb_to_recordset(observed) as x(row_number integer,source_key text,vin text,notes text,checked boolean,blocked boolean)
        where (x.source_key=issued.source_key and x.row_number<>(issued.command->>'row_number')::integer)
          or (x.source_key is null and upper(x.vin)=split_part(issued.source_key,'|',2))
      ) or not exists(
        select from jsonb_array_elements(next_journal->'rows') row_data
        where issued.command->'row_number'=row_data->'row_number' and issued.command->'generation'=row_data->'generation'
      ) then return 'false'; end if;
      recorded:=recorded+1;
    end loop;
    if recorded<>jsonb_array_length(next_journal->'rows') then return 'false'; end if;
    update garage_board.alfort_report_state saved set confirmed_block=nullif(pending.command->>'block',''),
      confirmed_check=saved.confirmed_check or pending.claims_checkbox, direct_confirmed=true,
      append_prefix_hash=pending.append_prefix_hash
      from garage_board.alfort_progress_pending pending
      where pending.source_id=c.source_id and pending.dispatched_at is not null
        and (saved.source_id,saved.source_key,saved.order_id)=(pending.source_id,pending.source_key,pending.order_id);
    get diagnostics recorded=row_count;
    if recorded<>jsonb_array_length(next_journal->'rows') then raise exception 'Missing ALFORT confirmation state.'; end if;
  elsif p_action<>'reject' then
    return 'false';
  end if;
  delete from garage_board.alfort_progress_pending where source_id=c.source_id and dispatched_at is not null;
  update garage_board.alfort_direct_config set journal=next_journal where singleton;
  return 'true';
end $$;

create function garage_board.alfort_direct_mark_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare parent_id uuid; current_source uuid;
begin
  select source_id into current_source from garage_board.alfort_direct_config where singleton;
  if current_source is null then return null; end if;
  if tg_table_name='garage_orders' then
    if old.status=new.status or new.status<>'closed' then return null; end if;
    parent_id:=new.id;
  elsif tg_table_name='garage_order_tasks' then
    if tg_op='UPDATE' and row(old.order_id,old.status,old.work_code) is not distinct from
      row(new.order_id,new.status,new.work_code) then return null; end if;
    if tg_op='UPDATE' and old.status<>'completed' and new.status<>'completed' then return null; end if;
    if tg_op='DELETE' and old.status<>'completed' then return null; end if;
    if tg_op='INSERT' and new.status<>'completed' then return null; end if;
    parent_id:=case when tg_op='DELETE' then old.order_id else new.order_id end;
  else
    if tg_op='UPDATE' and row(old.task_id,old.mechanic_id,old.status,old.confirmation_origin,old.confirmed_at,old.departed_at)
      is not distinct from row(new.task_id,new.mechanic_id,new.status,new.confirmation_origin,new.confirmed_at,new.departed_at)
      then return null; end if;
    if not ((tg_op<>'INSERT' and old.status='confirmed') or (tg_op<>'DELETE' and new.status='confirmed')) then
      return null;
    end if;
    select order_id into parent_id from public.garage_order_tasks
      where id=case when tg_op='DELETE' then old.task_id else new.task_id end and status='completed';
  end if;
  if parent_id is null or not (
    exists(select from public.garage_sheet_orders where source_id=current_source and order_id=parent_id)
    or exists(select from public.garage_manager_intake where source_id=current_source and order_id=parent_id)
  ) then return null; end if;
  update garage_board.alfort_direct_dirty set seq=seq+1 where singleton;
  perform garage_board.alfort_direct_kick();
  return null;
end $$;

-- Deferred signals acquire the small durable dirty row after application work.
-- Concurrent workers never block the app while it marks a generation dirty.
create constraint trigger garage_alfort_direct_order_work after update of status on public.garage_orders
  deferrable initially deferred for each row execute function garage_board.alfort_direct_mark_work();
create constraint trigger garage_alfort_direct_task_work after insert or update of order_id,status,work_code
  or delete on public.garage_order_tasks deferrable initially deferred
  for each row execute function garage_board.alfort_direct_mark_work();
create constraint trigger garage_alfort_direct_participant_work after insert or
  update of task_id,mechanic_id,status,confirmation_origin,confirmed_at,departed_at or delete on public.garage_task_participants
  deferrable initially deferred for each row execute function garage_board.alfort_direct_mark_work();

create function garage_board.alfort_direct_feed_finished() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform garage_board.alfort_direct_kick();
  return null;
end $$;
create trigger garage_alfort_direct_feed_retry after update of lease_token on public.garage_sheet_pull_feeds
  for each row when (old.lease_token is not null and new.lease_token is null and new.alfort_direct_enabled)
  execute function garage_board.alfort_direct_feed_finished();

revoke all on function garage_board.alfort_progress_observation_valid(jsonb),
  garage_board.alfort_progress_prepare(uuid,uuid,integer,jsonb,timestamptz),
  garage_board.alfort_progress_dispatch(uuid,uuid,jsonb),
  garage_board.alfort_direct_sync(garage_board.alfort_direct_config,text,jsonb),
  garage_board.alfort_direct_mark_work(),garage_board.alfort_direct_feed_finished()
  from public,anon,authenticated,service_role;

insert into public.garage_schema_migrations(version) values('20261206163421');
notify pgrst,'reload schema';
commit;
