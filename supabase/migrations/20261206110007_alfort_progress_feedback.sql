-- Progress reports and final checkboxes use individually authorized generations.
begin;

alter table public.garage_sheet_pull_feeds add column alfort_progress_lease uuid;
alter table garage_board.alfort_report_state
  add column append_prefix_hash text,
  add column confirmed_check boolean not null default false;
update garage_board.alfort_report_state set confirmed_check=true where confirmed_block is not null;

create table garage_board.alfort_progress_pending (
  source_id uuid not null references public.garage_sheet_sources(id) on delete cascade,
  source_key text not null,
  order_id uuid not null,
  lease_token uuid not null,
  issued_at timestamptz not null,
  command jsonb not null,
  before_hash text not null,
  after_hash text not null,
  append_prefix_hash text,
  claims_checkbox boolean not null,
  dispatched_at timestamptz,
  primary key (source_id,source_key)
);
create unique index alfort_progress_dispatched_order on garage_board.alfort_progress_pending(order_id)
  where dispatched_at is not null;
alter table garage_board.alfort_progress_pending enable row level security;
revoke all on garage_board.alfort_progress_pending from public,anon,authenticated,service_role;

create function garage_board.alfort_progress_hash(p_notes text,p_checked boolean) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select public.garage_sheet_hash(p_notes||chr(31)||p_checked::text)
$$;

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
  select alfort_progress_lease is not null into progress from public.garage_sheet_pull_feeds where source_id=p_source;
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

alter function public.garage_alfort_completion_commands(uuid,uuid,integer,jsonb) set schema garage_board;
revoke all on function garage_board.garage_alfort_completion_commands(uuid,uuid,integer,jsonb) from public,anon,authenticated,service_role;
create function public.garage_alfort_completion_commands(p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  if exists(select from public.garage_sheet_pull_feeds where source_id=p_source_id and alfort_progress_lease is not null) then
    return jsonb_build_object('version',p_expected_version,'commands','[]'::jsonb,'review','[]'::jsonb,
      'confirmed',0,'confirmed_rows','[]'::jsonb,'waiting',0);
  end if;
  return garage_board.garage_alfort_completion_commands(p_source_id,p_lease_token,p_expected_version,p_rows);
end $$;

create function garage_board.alfort_progress_target(p_source uuid,p_key text,p_order uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from public.garage_orders o where o.id=p_order and o.deleted_at is null
    and o.status in ('published','closed') and p_key=o.planned_date::text||'|'||upper(btrim(o.vin)))
  and exists(select from public.garage_sheet_order_keys(p_source) k where k.order_id=p_order and k.source_key=p_key)
  and not exists(
    select from garage_board.alfort_cutovers c join garage_board.alfort_cutover_manifest m on m.cutover_id=c.id
    where c.reverted_at is null and not m.custom and m.order_id=p_order
      and not exists(select from garage_board.alfort_mirror_bindings(p_source) b where b.order_id=p_order and b.visit_key=p_key)
  )
$$;

create function garage_board.alfort_progress_intent(p_order uuid,p_order_number text,p_closed boolean)
returns table(block text,complete boolean) language sql stable set search_path=pg_catalog as $$
  select case when some_done then garage_board.alfort_report_block(p_order,p_order_number) else '' end,
    p_closed and some_done and all_settled
  from (select coalesce(bool_or(status='completed'),false) some_done,
    bool_and(status in ('completed','cancelled')) all_settled from public.garage_order_tasks where order_id=p_order) tasks
$$;

create function public.garage_alfort_progress_commands(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare item record; saved garage_board.alfort_report_state%rowtype; issued garage_board.alfort_progress_pending%rowtype;
  parent public.garage_orders%rowtype; intent record; read_at timestamptz; legacy_baseline text;
  code text; baseline text; after_note text; start_pos integer; prefix text; suffix text;
  prefix_hash text; remove_separator boolean; claim_check boolean; command jsonb;
  commands jsonb:='[]'; review jsonb:='[]'; confirmed_rows jsonb:='[]'; waiting integer:=0;
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  select complete_read_at into read_at from garage_board.alfort_mirror_reads where source_id=p_source_id and complete_lease=p_lease_token;
  if read_at is null or not garage_board.is_alfort_feed(p_source_id) or not exists(
    select from public.garage_sheet_pull_feeds where source_id=p_source_id and alfort_capture_lease=p_lease_token and reader_only
  ) then raise exception using errcode='22023',message='A fresh ALFORT observation is required.'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows)>4998 or octet_length(p_rows::text)>12582912 then
    raise exception 'Invalid ALFORT write observations.';
  end if;
  if exists(select from jsonb_to_recordset(p_rows) as x(row_number integer,source_key text,vin text,notes text,checked boolean,blocked boolean)
    where x.row_number is null or x.row_number not between 3 and 5000 or x.vin is null or x.notes is null or x.blocked is null
      or (x.source_key is not null and (x.source_key !~ '^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$'
        or split_part(x.source_key,'|',2)<>x.vin)))
    or exists(select from jsonb_array_elements(p_rows) x group by x->>'row_number' having count(*)>1) then
    raise exception 'Invalid ALFORT write observation.';
  end if;
  update public.garage_sheet_pull_feeds set alfort_progress_lease=p_lease_token where source_id=p_source_id;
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

create function public.garage_alfort_progress_dispatch(p_source_id uuid,p_secret text,p_spreadsheet_id text,p_sheet_gid text,p_commands jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare feed public.garage_sheet_pull_feeds%rowtype; source public.garage_sheet_sources%rowtype;
  issued garage_board.alfort_progress_pending%rowtype; parent public.garage_orders%rowtype; intent record;
  command_value jsonb; seen uuid[]:='{}';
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
  if not found or not feed.reader_only or feed.sheet_gid is distinct from p_sheet_gid or not garage_board.is_alfort_feed(p_source_id)
    or not garage_board.alfort_complete_lease(p_source_id,feed.alfort_progress_lease) then return false; end if;
  for command_value in select x from jsonb_array_elements(p_commands) x order by x->>'source_key'
  loop
    select * into issued from garage_board.alfort_progress_pending where source_id=p_source_id and source_key=command_value->>'source_key';
    if not found or issued.command is distinct from command_value or issued.lease_token is distinct from feed.alfort_progress_lease
      or issued.issued_at<=clock_timestamp()-interval '90 seconds' or issued.order_id=any(seen) then return false; end if;
    seen:=array_append(seen,issued.order_id);
  end loop;
  -- Take locks in the same order as progress planning and hold them through
  -- the dispatch marker. Work operations serialize on the same parent row.
  for parent in select * from public.garage_orders where id=any(seen) order by id for update
  loop
    select * into strict issued from garage_board.alfort_progress_pending item where item.source_id=p_source_id
      and item.order_id=parent.id and item.lease_token=feed.alfort_progress_lease;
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
    where source_id=p_source_id and lease_token=feed.alfort_progress_lease and order_id=any(seen) and dispatched_at is null;
  return true;
end $$;

create function garage_board.alfort_progress_require_idle(p_order uuid) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  perform from public.garage_orders where id=p_order for update;
  if exists(select from garage_board.alfort_progress_pending where order_id=p_order
    and dispatched_at is not null and command->>'complete'='true') then
    raise exception using errcode='40001',message='Синхронизация отчёта ALFORT ещё подтверждается. Повторите изменение после проверки таблицы.';
  end if;
end $$;

create function garage_board.alfort_progress_guard() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare parent_id uuid;
begin
  if tg_table_name='garage_orders' then
    if tg_op='DELETE' or row(old.status,old.vin,old.planned_date,old.deleted_at,old.order_no)
      is distinct from row(new.status,new.vin,new.planned_date,new.deleted_at,new.order_no) then
      perform garage_board.alfort_progress_require_idle(old.id);
    end if;
  elsif tg_table_name in ('garage_order_tasks','garage_task_completions') then
    if tg_op<>'INSERT' then perform garage_board.alfort_progress_require_idle(old.order_id); end if;
    if tg_op='INSERT' or (tg_op='UPDATE' and new.order_id is distinct from old.order_id) then
      perform garage_board.alfort_progress_require_idle(new.order_id);
    end if;
  else
    -- Active confirmed participants affect the published report only after
    -- their task is completed. Task completion itself uses the parent guard.
    if tg_op<>'INSERT' and old.status='confirmed' and old.departed_at is null then
      select order_id into parent_id from public.garage_order_tasks where id=old.task_id and status='completed';
      if parent_id is not null then perform garage_board.alfort_progress_require_idle(parent_id); end if;
    end if;
    if tg_op<>'DELETE' and new.status='confirmed' and new.departed_at is null then
      select order_id into parent_id from public.garage_order_tasks where id=new.task_id and status='completed';
      if parent_id is not null then perform garage_board.alfort_progress_require_idle(parent_id); end if;
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;

create trigger garage_guard_alfort_progress_order before update of status,vin,planned_date,deleted_at,order_no or delete on public.garage_orders
  for each row execute function garage_board.alfort_progress_guard();
create trigger garage_guard_alfort_progress_task before insert or update of order_id,status,work_code or delete on public.garage_order_tasks
  for each row execute function garage_board.alfort_progress_guard();
create trigger garage_guard_alfort_progress_completion before insert or update of order_id,task_id or delete on public.garage_task_completions
  for each row execute function garage_board.alfort_progress_guard();
create trigger garage_guard_alfort_progress_participant before insert or update of task_id,mechanic_id,status,confirmation_origin,confirmed_at,departed_at
  or delete on public.garage_task_participants for each row execute function garage_board.alfort_progress_guard();

revoke all on function garage_board.alfort_progress_hash(text,boolean),garage_board.alfort_progress_target(uuid,text,uuid),
  garage_board.alfort_progress_intent(uuid,text,boolean),garage_board.alfort_progress_require_idle(uuid),garage_board.alfort_progress_guard(),
  public.garage_alfort_completion_commands(uuid,uuid,integer,jsonb),public.garage_alfort_progress_commands(uuid,uuid,integer,jsonb),
  public.garage_alfort_progress_dispatch(uuid,text,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.garage_alfort_completion_commands(uuid,uuid,integer,jsonb),
  public.garage_alfort_progress_commands(uuid,uuid,integer,jsonb),
  public.garage_alfort_progress_dispatch(uuid,text,text,text,jsonb) to service_role;
insert into public.garage_schema_migrations(version) values('20261206110007');
notify pgrst,'reload schema';
commit;
