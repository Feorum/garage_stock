-- Source-bound, durable ALFORT output. The original workbook evidence remains private.
begin;

create table garage_board.alfort_report_state (
  source_id uuid not null references public.garage_sheet_sources(id) on delete cascade,
  source_key text not null,
  order_id uuid not null,
  confirmed_block text,
  pending_block text,
  pending_baseline text,
  primary key (source_id,source_key),
  check ((pending_block is null)=(pending_baseline is null))
);
alter table garage_board.alfort_report_state enable row level security;
revoke all on garage_board.alfort_report_state from public,anon,authenticated,service_role;

-- A marker alone never authenticates an output. The exact previously issued
-- text must occur once, on its own lines, with no second or damaged marker.
create function garage_board.alfort_report_position(p_notes text,p_block text) returns integer
language sql immutable strict set search_path=pg_catalog as $$
  select case when pos>0 and (pos=1 or substr(p_notes,pos-1,1)=E'\n')
    and (pos+length(p_block)>length(p_notes) or substr(p_notes,pos+length(p_block),1)=E'\n')
    and outside not like '%[Garage ALFORT%' and outside not like '%[/Garage ALFORT%'
    then pos end
  from (select strpos(p_notes,p_block) pos,replace(p_notes,p_block,'') outside) x
  where length(p_notes)-length(outside)=length(p_block)
$$;

create function garage_board.alfort_strip_report(p_source uuid,p_raw jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare saved garage_board.alfort_report_state%rowtype; note text:=p_raw->>'notes'; block text; pos integer; prefix text;
begin
  if note is null or p_raw->>'profile' is distinct from 'alfort_v1' or note not like '%[Garage ALFORT%' then return p_raw; end if;
  select * into saved from garage_board.alfort_report_state
    where source_id=p_source and source_key=garage_board.alfort_day_key(p_raw->>'date')||'|'||upper(btrim(p_raw->>'vin'));
  if not found then return p_raw; end if;
  block:=saved.pending_block;
  pos:=garage_board.alfort_report_position(note,block);
  if pos is null then
    block:=saved.confirmed_block;
    pos:=garage_board.alfort_report_position(note,block);
  end if;
  if pos is null then return p_raw; end if;
  prefix:=left(note,pos-1);
  if right(prefix,2)=E'\n\n' then prefix:=left(prefix,-2); end if;
  return jsonb_set(p_raw,'{notes}',to_jsonb(prefix||substr(note,pos+length(block))));
end $$;

-- These public labels are fixed by work code. Work snapshots, progress notes,
-- tint options, rates and payroll records cannot enter a report.
create function garage_board.alfort_report_work(p_code text) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select case p_code
    when 'OPS_PREP' then 'Подготовка' when 'OPS_HEAT' then 'Загрев'
    when 'W01' then 'Капот полностью' when 'W02' then 'Бампер'
    when 'W03' then 'Полоса капота 45 см' when 'W04' then 'Полоса капота 25 см'
    when 'W05' then 'Крылья целиком' when 'W06' then 'Часть крыльев'
    when 'W07' then 'Фары передние' when 'W08' then 'ПТФ'
    when 'W09' then 'Лобач' when 'W10' then 'Стойки'
    when 'W11' then 'Зона маникюра' when 'W12' then 'Погрузочная зона'
    when 'W13' then 'Зеркала' when 'W14' then 'Нижняя часть передних дверей'
    when 'W15' then 'Нижняя часть задних дверей' when 'W16' then 'Канты дверей'
    when 'W17' then 'Внутренние пороги' when 'W18' then 'Арки' when 'W19' then 'Тонировка задней полусферы'
  end
$$;

create function garage_board.alfort_report_block(p_order uuid,p_number text) returns text
language sql stable set search_path=pg_catalog as $$
  with work as (
    select t.id,t.work_code,garage_board.alfort_report_work(t.work_code) label,
      case t.work_code when 'OPS_PREP' then '0' when 'OPS_HEAT' then '1' else t.work_code end sort,
      exists(select 1 from public.garage_task_completions c where c.order_id=p_order and c.task_id=t.id) evidenced
    from public.garage_order_tasks t where t.order_id=p_order and t.status='completed'
  ), actual as (
    select work.*,m.mechanic_id,btrim(p.name) name,count(*) over(partition by work.id) team_size
    from work join public.garage_task_participants m on m.task_id=work.id and m.status='confirmed'
      and m.confirmation_origin in ('mechanic','owner_recorded') and m.confirmed_at is not null and m.departed_at is null
    join public.profiles p on p.id=m.mechanic_id and p.role='mechanic'
  ), lines as (
    select mechanic_id,name,min(sort) first_work,
      name||' - '||string_agg(label||case team_size when 2 then ' 50%' when 3 then ' 33%' else '' end,', ' order by sort,id) line
    from actual group by mechanic_id,name
  )
  select '[Garage ALFORT '||p_number||']'||E'\n'||string_agg(line,E'\n' order by first_work,name collate "C",mechanic_id)||E'\n[/Garage ALFORT]'
  from lines
  having count(*)>0 and count(distinct garage_custom.fold_name(name))=count(*) and not exists (
    select from work w where not w.evidenced or w.label is null or not exists(select from actual a where a.id=w.id)
  ) and not exists (
    -- Never turn a mixed or unverifiable team into a smaller apparent team.
    select from work w join public.garage_task_participants p on p.task_id=w.id
    where p.status='confirmed' and p.departed_at is null
      and not exists(select from actual a where a.id=w.id and a.mechanic_id=p.mechanic_id)
  ) and not exists (
    select from actual a where a.team_size not between 1 and 3
      or length(a.name) not between 1 and 120 or a.name !~ '^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё. ''’\-]*$'
  ) and not exists (
    select from work group by work_code having count(*)>1
  )
$$;

create function public.garage_alfort_completion_commands(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb
) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare item record; saved garage_board.alfort_report_state%rowtype; parent public.garage_orders%rowtype;
  desired text; persisted text; code text; baseline text;
  commands jsonb:='[]'; review jsonb:='[]'; confirmed_rows jsonb:='[]'; waiting integer:=0;
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  if not garage_board.is_alfort_feed(p_source_id) or not garage_board.alfort_complete_lease(p_source_id,p_lease_token) or not exists(
    select from public.garage_sheet_pull_feeds f where f.source_id=p_source_id and f.alfort_capture_lease=p_lease_token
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
  for item in
    with observed as (
      select * from jsonb_to_recordset(p_rows) as x(row_number integer,source_key text,vin text,notes text,checked boolean,blocked boolean)
    ), unresolved as (
      select distinct vin from observed where source_key is null
    ), matched as (
      select x.*,k.order_id,u.vin is not null as uncertain_vin,count(*) over (partition by k.order_id) order_matches
      from observed x join public.garage_sheet_order_keys(p_source_id) k on k.source_key=x.source_key
      left join unresolved u on u.vin=x.vin
    )
    select * from matched order by row_number
  loop
    select * into parent from public.garage_orders where id=item.order_id for share;
    if not found or parent.status<>'closed' or parent.deleted_at is not null or exists(
      select from garage_board.alfort_cutovers c join garage_board.alfort_cutover_manifest m on m.cutover_id=c.id
      where c.reverted_at is null and not m.custom and m.order_id=parent.id
        and not exists(select from garage_board.alfort_mirror_bindings(p_source_id) b
          where b.order_id=parent.id and b.visit_key=item.source_key)
    ) or not exists(
      select from public.garage_order_tasks where order_id=parent.id and status='completed'
    ) or exists(
      select from public.garage_order_tasks where order_id=parent.id and status not in ('completed','cancelled')
    ) then continue; end if;
    code:=null;
    if item.order_matches<>1 or item.source_key is distinct from parent.planned_date::text||'|'||upper(btrim(parent.vin))
      or item.uncertain_vin then
      code:='ALFORT_REPORT_IDENTITY_REVIEW';
    elsif item.blocked or item.checked is null then
      code:='ALFORT_REPORT_CELL_REVIEW';
    end if;
    if code is null then
      select * into saved from garage_board.alfort_report_state
        where source_id=p_source_id and source_key=item.source_key;
      -- An already checked source row without an exact app-issued report is
      -- Manager history; the app neither claims nor modifies its checkbox.
      if item.checked and saved.order_id is null and item.notes not like '%[Garage ALFORT%'
        and item.notes not like '%[/Garage ALFORT%' then continue; end if;
      if saved.order_id is not null and saved.order_id<>parent.id then
        code:='ALFORT_REPORT_IDENTITY_REVIEW';
      else
        persisted:=saved.confirmed_block;
        if item.checked and garage_board.alfort_report_position(item.notes,saved.pending_block) is not null then
          persisted:=saved.pending_block;
          update garage_board.alfort_report_state set confirmed_block=persisted,pending_block=null,pending_baseline=null
            where source_id=p_source_id and source_key=item.source_key;
          saved.pending_baseline:=null;
        end if;
        baseline:=public.garage_sheet_hash(item.notes||chr(31)||item.checked::text);
        if (item.checked and persisted is null)
          or (persisted is not null and garage_board.alfort_report_position(item.notes,persisted) is null)
          or (persisted is null and (item.notes like '%[Garage ALFORT%' or item.notes like '%[/Garage ALFORT%'))
          or (saved.pending_baseline is not null and saved.pending_baseline<>baseline) then
          code:='ALFORT_REPORT_BLOCK_REVIEW';
        else
          desired:=garage_board.alfort_report_block(parent.id,parent.order_number);
          if desired is null or length(desired)>20000 or length(item.notes)+length(desired)+2-coalesce(length(persisted),0)>50000 then
            code:='ALFORT_REPORT_WORK_REVIEW';
          elsif item.checked and persisted=desired then
            confirmed_rows:=confirmed_rows||jsonb_build_array(item.row_number);
          else
            waiting:=waiting+1;
            if jsonb_array_length(commands)<20 then
              insert into garage_board.alfort_report_state(source_id,source_key,order_id,confirmed_block,pending_block,pending_baseline)
                values(p_source_id,item.source_key,parent.id,persisted,desired,baseline)
                on conflict(source_id,source_key) do update set pending_block=excluded.pending_block,pending_baseline=excluded.pending_baseline;
              commands:=commands||jsonb_build_array(jsonb_build_object('row_number',item.row_number,'source_key',item.source_key,
                'order_number',parent.order_number,'block',desired,'previous_block',persisted));
            end if;
          end if;
        end if;
      end if;
    end if;
    if code is not null then
      review:=review||jsonb_build_array(jsonb_build_object('row_number',item.row_number,'source_key',item.source_key,
        'vehicle',parent.vehicle,'planned_date',parent.planned_date,'reason_codes',jsonb_build_array(code)));
    end if;
  end loop;
  return jsonb_build_object('version',p_expected_version,'commands',commands,'review',review,
    'confirmed',jsonb_array_length(confirmed_rows),'confirmed_rows',confirmed_rows,'waiting',waiting);
end $$;

revoke all on function garage_board.alfort_report_position(text,text),garage_board.alfort_strip_report(uuid,jsonb),
  garage_board.alfort_report_work(text),garage_board.alfort_report_block(uuid,text),
  public.garage_alfort_completion_commands(uuid,uuid,integer,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.garage_alfort_completion_commands(uuid,uuid,integer,jsonb) to service_role;
insert into public.garage_schema_migrations(version) values('20261206110003');
notify pgrst,'reload schema';
commit;
