-- Keep proof for the complete observed L value before identifying any plain report.
begin;

alter table garage_board.alfort_report_state add column confirmed_note_hash text;

-- Keep participant evidence, approved work labels and allocation rules in the
-- existing report builder. Only the opted-in direct source gets plain output.
create function garage_board.alfort_source_report_intent(p_direct boolean,p_order uuid,p_order_number text,p_closed boolean)
returns table(block text,complete boolean) language sql stable set search_path=pg_catalog as $$
  select case when p_direct and intent.block<>'' then
    case when starts_with(intent.block,wrapper.opening) and right(intent.block,length(wrapper.closing))=wrapper.closing then
      replace(substr(intent.block,length(wrapper.opening)+1,
        length(intent.block)-length(wrapper.opening)-length(wrapper.closing)),E'\n',', ')
    end
    else intent.block end,
    intent.complete
  from garage_board.alfort_progress_intent(p_order,p_order_number,p_closed) intent
  cross join lateral (select '[Garage ALFORT '||p_order_number||E']\n' as opening,E'\n[/Garage ALFORT]' as closing) wrapper
$$;

-- Marked reports keep their original exact-position proof. Plain reports also
-- require an exact copy of the complete issued or acknowledged note.
create function garage_board.alfort_owned_report_position(p_notes text,p_block text,p_proven boolean)
returns integer language sql immutable set search_path=pg_catalog as $$
  select case when starts_with(p_block,'[Garage ALFORT ') then garage_board.alfort_report_position(p_notes,p_block)
    when p_proven and p_block<>'' and pos>0 and strpos(substr(p_notes,pos+1),p_block)=0
      and (pos=1 or substr(p_notes,pos-1,1)=E'\n' or substr(p_notes,pos-2,2)=', ')
      and (pos+length(p_block)>length(p_notes) or substr(p_notes,pos+length(p_block),1)=E'\n'
        or substr(p_notes,pos+length(p_block),2)=', ')
    then pos end
  from (select strpos(p_notes,p_block) pos) report
$$;

revoke all on function garage_board.alfort_source_report_intent(boolean,uuid,text,boolean),
  garage_board.alfort_owned_report_position(text,text,boolean) from public,anon,authenticated,service_role;

create or replace function garage_board.alfort_strip_report(p_source uuid,p_raw jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare saved garage_board.alfort_report_state%rowtype; issued garage_board.alfort_progress_pending%rowtype;
  note text:=p_raw->>'notes'; source_key_value text; block text; pos integer; prefix text;
  prefix_hash text; progress boolean; checked boolean;
begin
  if note is null or p_raw->>'profile' is distinct from 'alfort_v1' or note='' then return p_raw; end if;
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
  if block is not null then
    -- The exact dispatched postimage proves a plain report during import,
    -- even if the worker has yet to acknowledge the Google write.
    pos:=garage_board.alfort_owned_report_position(note,block,true);
  else
    block:=saved.pending_block;
    pos:=garage_board.alfort_report_position(note,block);
  end if;
  if pos is null then
    block:=saved.confirmed_block;
    prefix_hash:=saved.append_prefix_hash;
    pos:=garage_board.alfort_owned_report_position(note,block,public.garage_sheet_hash(note)=saved.confirmed_note_hash);
  end if;
  if pos is null then return p_raw; end if;
  prefix:=left(note,pos-1);
  if (right(prefix,2)=E'\n\n' and not progress) or (
    (right(prefix,2)=E'\n\n' or (right(prefix,2)=', ' and not starts_with(block,'[Garage ALFORT ')))
    and public.garage_sheet_hash(prefix)=prefix_hash
  ) then prefix:=left(prefix,-2); end if;
  return jsonb_set(p_raw,'{notes}',to_jsonb(prefix||substr(note,pos+length(block))));
end $$;

create or replace function garage_board.alfort_progress_prepare(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb,read_at timestamptz
) returns jsonb language plpgsql set search_path=pg_catalog as $$
declare item record; saved garage_board.alfort_report_state%rowtype; issued garage_board.alfort_progress_pending%rowtype;
  parent public.garage_orders%rowtype; intent record; legacy_baseline text;
  code text; baseline text; after_note text; start_pos integer; prefix text; suffix text;
  prefix_hash text; remove_separator boolean; claim_check boolean; command jsonb; direct boolean;
  commands jsonb:='[]'; review jsonb:='[]'; confirmed_rows jsonb:='[]'; waiting integer:=0;
begin
  if not garage_board.alfort_progress_observation_valid(p_rows) then raise exception 'Invalid ALFORT write observation.'; end if;
  select coalesce((select alfort_direct_enabled from public.garage_sheet_pull_feeds where source_id=p_source_id),false) into direct;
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
    select * into intent from garage_board.alfort_source_report_intent(direct,parent.id,parent.order_number,parent.status='closed');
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
      start_pos:=garage_board.alfort_owned_report_position(item.notes,saved.confirmed_block,
        direct and public.garage_sheet_hash(item.notes)=saved.confirmed_note_hash);
      if (saved.confirmed_block is not null and start_pos is null)
        or (saved.confirmed_block is null and (item.notes like '%[Garage ALFORT%' or item.notes like '%[/Garage ALFORT%'
          or (direct and intent.block<>'' and strpos(item.notes,intent.block)>0))) then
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
          prefix:=case when item.notes='' then '' when direct then item.notes||', ' else item.notes||E'\n\n' end;
          prefix_hash:=case when prefix<>'' then public.garage_sheet_hash(prefix) end;
          suffix:='';
        else
          prefix:=left(item.notes,start_pos-1);
          suffix:=substr(item.notes,start_pos+length(saved.confirmed_block));
          if intent.block='' then
            remove_separator:=coalesce((right(prefix,2)=E'\n\n' or
              (direct and right(prefix,2)=', ' and not starts_with(saved.confirmed_block,'[Garage ALFORT ')))
              and public.garage_sheet_hash(prefix)=prefix_hash,false);
            if remove_separator then prefix:=left(prefix,-2); end if;
            prefix_hash:=null;
          end if;
        end if;
        after_note:=prefix||intent.block||suffix;
        claim_check:=intent.complete and not item.checked;
        if direct and intent.block<>'' and
          garage_board.alfort_owned_report_position(after_note,intent.block,true) is distinct from length(prefix)+1 then
          code:='ALFORT_REPORT_BLOCK_REVIEW';
        elsif length(after_note)>50000 then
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

create or replace function garage_board.alfort_progress_dispatch(p_source_id uuid,p_token uuid,p_commands jsonb)
returns boolean language plpgsql set search_path=pg_catalog as $$
declare issued garage_board.alfort_progress_pending%rowtype; parent public.garage_orders%rowtype; intent record;
  command_value jsonb; seen uuid[]:='{}'; direct boolean;
begin
  if jsonb_typeof(p_commands) is distinct from 'array' then return false; end if;
  if jsonb_array_length(p_commands) not between 1 and 20 or octet_length(p_commands::text)>1677722 then return false; end if;
  select coalesce((select alfort_direct_enabled from public.garage_sheet_pull_feeds where source_id=p_source_id),false) into direct;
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
    select * into intent from garage_board.alfort_source_report_intent(direct,parent.id,parent.order_number,parent.status='closed');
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

create or replace function garage_board.alfort_direct_sync(c garage_board.alfort_direct_config,p_action text,p_data jsonb)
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
      append_prefix_hash=pending.append_prefix_hash, confirmed_note_hash=public.garage_sheet_hash(observation.notes)
      from garage_board.alfort_progress_pending pending
      join jsonb_to_recordset(observed) as observation(row_number integer,source_key text,notes text,checked boolean,blocked boolean)
        on observation.source_key=pending.source_key and observation.row_number=(pending.command->>'row_number')::integer
        and not observation.blocked and garage_board.alfort_progress_hash(observation.notes,observation.checked)=pending.after_hash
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

insert into public.garage_schema_migrations(version) values('20261206191916');
notify pgrst,'reload schema';
commit;
