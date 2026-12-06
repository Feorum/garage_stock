begin;

-- Keep a physical snapshot independent of the intake, which deliberately
-- coalesces occurrences. Only the certified reader may replace its baseline.
create table garage_board.alfort_mirror_reads (
  source_id uuid primary key references public.garage_sheet_sources(id),
  complete_read_at timestamptz,
  complete_lease uuid
);
create table garage_board.alfort_mirror_rows (
  source_id uuid not null references garage_board.alfort_mirror_reads(source_id),
  row_number integer not null check (row_number between 3 and 5000),
  row_id uuid not null default gen_random_uuid(),
  raw jsonb not null,
  vin text,
  visit_key text,
  issues jsonb not null,
  primary key (source_id,row_number)
);
create index alfort_mirror_vin on garage_board.alfort_mirror_rows(source_id,vin);
create index alfort_mirror_visit on garage_board.alfort_mirror_rows(source_id,visit_key);
create table garage_board.alfort_mirror_removed (
  source_id uuid not null references garage_board.alfort_mirror_reads(source_id),
  row_id uuid not null,
  row_number integer not null,
  raw jsonb not null,
  vin text,
  visit_key text,
  reason text not null check (reason in ('source_missing','order_deleted')),
  order_id uuid,
  order_snapshot jsonb,
  primary key(source_id,row_id)
);
create index alfort_removed_visit on garage_board.alfort_mirror_removed(source_id,visit_key);
create index alfort_removed_order on garage_board.alfort_mirror_removed(source_id,order_id);

-- A manifest is a reversible change to the working lists. It never rewrites
-- an order, actuator state, earned pay, an issued document or ledger record.
create table garage_board.alfort_cutovers (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.garage_sheet_sources(id),
  owner_id uuid not null references public.profiles(id),
  applied_at timestamptz not null default clock_timestamp(),
  reverted_at timestamptz,
  audit jsonb not null
);
create unique index alfort_active_cutover on garage_board.alfort_cutovers((true)) where reverted_at is null;
create table garage_board.alfort_cutover_manifest (
  cutover_id uuid not null references garage_board.alfort_cutovers(id),
  order_id uuid not null,
  custom boolean not null,
  primary key(cutover_id,custom,order_id)
);
alter table garage_board.alfort_mirror_reads enable row level security;
alter table garage_board.alfort_mirror_rows enable row level security;
alter table garage_board.alfort_mirror_removed enable row level security;
alter table garage_board.alfort_cutovers enable row level security;
alter table garage_board.alfort_cutover_manifest enable row level security;
revoke all on garage_board.alfort_mirror_reads,garage_board.alfort_mirror_rows,garage_board.alfort_mirror_removed,
  garage_board.alfort_cutovers,garage_board.alfort_cutover_manifest from public,anon,authenticated,service_role;

create function garage_board.is_gpt_alfort(p_source uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from public.garage_sheet_sources s join public.garage_sheet_pull_feeds f on f.source_id=s.id
    where s.id=p_source and s.spreadsheet_id='1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U'
      and f.sheet_gid ~ '^0*1349432906$')
$$;

-- Use the broader normalization only to withhold an absence decision.
-- A malformed or reformatted E never makes a new order link.
create function garage_board.alfort_mirror_vin(p_text text) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select case when value ~ '^[A-HJ-NPR-Z0-9]{17}$' then value end
  from (select upper(regexp_replace(normalize(p_text,NFKC),'[[:space:] ‐‑‒–—−-]','','g')) value) normalized
$$;

create function garage_board.alfort_mirror_bindings(p_source uuid)
returns table(visit_key text,order_id uuid)
language sql stable set search_path=pg_catalog as $$
  with matched as (
    select m.visit_key,(array_agg(distinct k.order_id))[1] as order_id
    from garage_board.alfort_mirror_rows m
    join public.garage_sheet_order_keys(p_source) k on k.source_key=m.visit_key
    join public.garage_orders o on o.id=k.order_id and o.deleted_at is null
    where m.source_id=p_source
      and not exists(select from garage_board.alfort_mirror_removed x
        where x.source_id=p_source and x.reason='order_deleted' and x.visit_key=m.visit_key)
    group by m.visit_key having count(*)=1
  )
  select m.visit_key,m.order_id from matched m
  join (select order_id from matched group by order_id having count(*)=1) unique_orders using(order_id)
$$;

create function garage_board.alfort_complete_lease(p_source uuid,p_lease uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from garage_board.alfort_mirror_reads where source_id=p_source
    and complete_lease=p_lease and complete_read_at is not null)
$$;

-- An unresolved date on a known order is distinct from a new visit. The
-- latter is admitted only when its other known visit is independently present.
create function garage_board.alfort_uncertain_existing_visit(p_source uuid,p_visit text) returns boolean
language sql stable set search_path=pg_catalog as $$
  with known as materialized (select * from public.garage_sheet_order_keys(p_source))
  select p_visit is not null and not exists(select from known where source_key=p_visit) and exists(
    select from public.garage_orders o
    where o.deleted_at is null and garage_board.alfort_mirror_vin(o.vin)=split_part(p_visit,'|',2)
      and (exists(select from public.garage_sheet_orders l where l.source_id=p_source and l.order_id=o.id)
        or exists(select from public.garage_manager_intake i where i.source_id=p_source and i.order_id=o.id))
      and not exists(select from known k join garage_board.alfort_mirror_rows m
        on m.source_id=p_source and m.visit_key=k.source_key where k.order_id=o.id)
  )
$$;

create function garage_board.alfort_saved_order(p_order uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select jsonb_build_object('vehicle',o.vehicle,'order_number',o.order_number,'status',o.status,
    'planned_date',o.planned_date,'closed_at',o.closed_at,'instructions',o.instructions,'vin',o.vin,'colour',o.colour,
    'tasks',coalesce((select jsonb_agg(jsonb_build_object('name',t.work_name,'status',t.status,
      'people',coalesce((select jsonb_agg(jsonb_build_object('name',p.name,'status',m.status) order by p.name,p.id)
        from public.garage_task_participants m join public.profiles p on p.id=m.mechanic_id
        where m.task_id=t.id and m.departed_at is null),'[]'::jsonb)) order by t.created_at,t.id)
      from public.garage_order_tasks t where t.order_id=o.id),'[]'::jsonb))
  from public.garage_orders o where o.id=p_order
$$;

create function garage_board.alfort_mirror_capture(p_source uuid,p_rows jsonb,p_read_at timestamptz,p_lease uuid)
returns void language plpgsql set search_path=pg_catalog as $$
declare previous_complete timestamptz;
begin
  insert into garage_board.alfort_mirror_reads(source_id) values(p_source) on conflict do nothing;
  select complete_read_at into previous_complete from garage_board.alfort_mirror_reads where source_id=p_source for update;
  if p_read_at is null and previous_complete is not null then return; end if;
  if p_read_at is not null and previous_complete is not null and p_read_at<=previous_complete then
    raise exception using errcode='40001',message='The complete ALFORT snapshot is stale.';
  end if;
  if p_read_at is not null then
    -- Provisional data can enrich notes, but cannot create missing VIN evidence.
    if previous_complete is not null then
      with present as (select distinct garage_board.alfort_mirror_vin(r#>>'{raw,vin}') as vin
        from jsonb_array_elements(p_rows) r)
      insert into garage_board.alfort_mirror_removed(source_id,row_id,row_number,raw,vin,visit_key,reason,order_id,order_snapshot)
      select m.source_id,m.row_id,m.row_number,m.raw,m.vin,m.visit_key,'source_missing',b.order_id,garage_board.alfort_saved_order(b.order_id)
      from garage_board.alfort_mirror_rows m left join garage_board.alfort_mirror_bindings(p_source) b using(visit_key)
      where m.source_id=p_source and m.vin is not null
        and not exists(select from present v where v.vin=m.vin)
        and not exists(select from garage_board.alfort_mirror_removed x
          where x.source_id=p_source and x.reason='order_deleted' and x.visit_key=m.visit_key)
      on conflict do nothing;
    end if;
    delete from garage_board.alfort_mirror_removed x where x.source_id=p_source and x.reason='source_missing'
      and x.vin in (select garage_board.alfort_mirror_vin(r#>>'{raw,vin}') from jsonb_array_elements(p_rows) r);
    update garage_board.alfort_mirror_reads set complete_read_at=p_read_at,complete_lease=p_lease where source_id=p_source;
  end if;
  -- Match legacy note evidence by exact values only. A value-only sort must
  -- never move a note to the wrong one of otherwise identical observations.
  with previous_notes as materialized (
    select raw-array['wrapping_note','tint_note'] as raw,
      min((jsonb_build_object('wrapping_note',raw->'wrapping_note','tint_note',raw->'tint_note'))::text)::jsonb as notes
    from garage_board.alfort_mirror_rows where source_id=p_source and raw ?& array['wrapping_note','tint_note']
    group by 1
    having count(distinct (raw->'wrapping_note',raw->'tint_note'))=1
  ), observations as (
    select (r->>'row_number')::integer as row_number,
      (r->'raw')||case when (r->'raw') ?& array['wrapping_note','tint_note'] then '{}'::jsonb else coalesce(n.notes,'{}'::jsonb) end as raw,
      garage_board.alfort_mirror_vin(r#>>'{raw,vin}') as vin,
      case when r->>'source_key'=garage_board.alfort_day_key(r#>>'{raw,date}')||'|'||upper(btrim(r#>>'{raw,vin}'))
        then r->>'source_key' end as visit_key,
      r->'issues' as issues
    from jsonb_array_elements(p_rows) r left join previous_notes n on n.raw=r->'raw'
  ), incoming as (
    select *,count(*) over(partition by visit_key) as visits,row_number() over(partition by raw order by row_number) as occurrence
    from observations
  ), previous as materialized (
    select *,count(*) over(partition by visit_key) as visits,row_number() over(partition by raw order by row_number) as occurrence
    from garage_board.alfort_mirror_rows where source_id=p_source
  )
  insert into garage_board.alfort_mirror_rows as destination(source_id,row_number,row_id,raw,vin,visit_key,issues)
  select p_source,i.row_number,coalesce(key_match.row_id,raw_match.row_id,gen_random_uuid()),i.raw,i.vin,i.visit_key,i.issues
  from incoming i
  left join previous key_match on key_match.visit_key=i.visit_key and key_match.visits=1 and i.visits=1
  left join previous raw_match on key_match.row_id is null and raw_match.raw=i.raw and raw_match.occurrence=i.occurrence
  on conflict (source_id,row_number) do update set
    row_id=excluded.row_id,raw=excluded.raw,vin=excluded.vin,visit_key=excluded.visit_key,issues=excluded.issues
  where row(destination.row_id,destination.raw,destination.vin,destination.visit_key,destination.issues)
    is distinct from row(excluded.row_id,excluded.raw,excluded.vin,excluded.visit_key,excluded.issues);
  delete from garage_board.alfort_mirror_rows m where m.source_id=p_source and not exists(
    select from jsonb_array_elements(p_rows) r where (r->>'row_number')::integer=m.row_number);
  -- Orders removed before this migration still have their original source
  -- bindings. Capture their visible row once the linked visit is unambiguous.
  insert into garage_board.alfort_mirror_removed(source_id,row_id,row_number,raw,vin,visit_key,reason,order_id,order_snapshot)
  select p_source,(array_agg(m.row_id))[1],min(m.row_number),(jsonb_agg(m.raw)->0),min(m.vin),min(m.visit_key),
    'order_deleted',o.id,garage_board.alfort_saved_order(o.id)
  from public.garage_sheet_order_keys(p_source) k join public.garage_orders o on o.id=k.order_id and o.deleted_at is not null
  join garage_board.alfort_mirror_rows m on m.source_id=p_source and m.visit_key=k.source_key
  where not exists(select from garage_board.alfort_mirror_removed x where x.source_id=p_source
    and x.reason='order_deleted' and x.order_id=o.id)
  group by o.id having count(*)=1 on conflict do nothing;
end $$;

create function garage_board.alfort_intake_copy(p_source uuid,p_rows jsonb) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select case when jsonb_typeof(p_rows)='array' then coalesce((
    select jsonb_agg(jsonb_set(r,'{raw}',case when r->>'source_key' is not null and occurrences=1
      then garage_board.alfort_strip_report(p_source,(r->'raw')-'date_display')
      else (r->'raw')-'date_display' end) order by seq)
    from (select r,seq,count(*) over(partition by r->>'source_key') as occurrences
      from jsonb_array_elements(p_rows) with ordinality as rows(r,seq)) checked),'[]'::jsonb) else p_rows end
$$;

alter function public.garage_capture_manager_rows(uuid,uuid,integer,jsonb) rename to capture_values_before_mirror;
alter function public.capture_values_before_mirror(uuid,uuid,integer,jsonb) set schema garage_board;
alter function public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz) rename to capture_notes_before_mirror;
alter function public.capture_notes_before_mirror(uuid,uuid,integer,jsonb,timestamptz) set schema garage_board;
revoke all on function garage_board.capture_values_before_mirror(uuid,uuid,integer,jsonb),
  garage_board.capture_notes_before_mirror(uuid,uuid,integer,jsonb,timestamptz) from public,anon,authenticated,service_role;

create function public.garage_capture_manager_rows(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  if not garage_board.is_alfort_feed(p_source_id) then
    return garage_board.capture_values_before_mirror(p_source_id,p_lease_token,p_expected_version,p_rows);
  end if;
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  result:=garage_board.capture_values_before_mirror(p_source_id,p_lease_token,p_expected_version,
    garage_board.alfort_intake_copy(p_source_id,p_rows));
  update garage_board.alfort_mirror_reads set complete_lease=null
    where source_id=p_source_id and complete_lease is not null;
  if garage_board.is_gpt_alfort(p_source_id) then
    perform garage_board.alfort_mirror_capture(p_source_id,p_rows,null,null);
  end if;
  return result;
end $$;

create function public.garage_capture_alfort_notes(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb,p_notes_read_at timestamptz
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  result:=garage_board.capture_notes_before_mirror(p_source_id,p_lease_token,p_expected_version,
    garage_board.alfort_intake_copy(p_source_id,p_rows),p_notes_read_at);
  update garage_board.alfort_mirror_reads set complete_lease=null
    where source_id=p_source_id and complete_lease is not null;
  if garage_board.is_gpt_alfort(p_source_id) then
    perform garage_board.alfort_mirror_capture(p_source_id,p_rows,null,null);
  end if;
  return result;
end $$;

create function public.garage_capture_alfort_complete(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb,p_notes_read_at timestamptz
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  if not garage_board.is_alfort_feed(p_source_id) then
    raise exception using errcode='22023',message='A complete ALFORT feed is required.';
  end if;
  if jsonb_typeof(p_rows)='array' and exists(select from jsonb_array_elements(p_rows) r
    where (r->'raw') ? 'date_display' and (jsonb_typeof(r#>'{raw,date_display}')<>'string' or length(r#>>'{raw,date_display}')>256)) then
    raise exception using errcode='22023',message='Invalid ALFORT date evidence.';
  end if;
  result:=garage_board.capture_notes_before_mirror(p_source_id,p_lease_token,p_expected_version,
    garage_board.alfort_intake_copy(p_source_id,p_rows),p_notes_read_at);
  if garage_board.is_gpt_alfort(p_source_id) then
    perform garage_board.alfort_mirror_capture(p_source_id,p_rows,p_notes_read_at,p_lease_token);
    result:=result||jsonb_build_object('owner_managed_rows',(
      select coalesce(jsonb_agg(distinct row_number order by row_number),'[]'::jsonb) from (
        select value::integer as row_number from jsonb_array_elements_text(result->'owner_managed_rows')
        union all
        select m.row_number from garage_board.alfort_mirror_rows m where m.source_id=p_source_id
          and garage_board.alfort_uncertain_existing_visit(p_source_id,m.visit_key)
      ) blocked));
  else
    insert into garage_board.alfort_mirror_reads(source_id,complete_read_at,complete_lease)
      values(p_source_id,p_notes_read_at,p_lease_token) on conflict(source_id) do update
        set complete_read_at=excluded.complete_read_at,complete_lease=excluded.complete_lease;
  end if;
  return result;
end $$;
revoke all on function public.garage_capture_manager_rows(uuid,uuid,integer,jsonb),
  public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz),
  public.garage_capture_alfort_complete(uuid,uuid,integer,jsonb,timestamptz) from public,anon,authenticated,service_role;
grant execute on function public.garage_capture_manager_rows(uuid,uuid,integer,jsonb),
  public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz),
  public.garage_capture_alfort_complete(uuid,uuid,integer,jsonb,timestamptz) to service_role;

create function garage_board.alfort_record_order_removal(p_order uuid,p_sources uuid[])
returns void language plpgsql set search_path=pg_catalog as $$
begin
  -- Use verified source identities even after a legacy soft deletion, but do
  -- not resolve duplicate visits by row number. Maintain the earlier snapshot
  -- if the VIN had already been removed from the sheet.
  update garage_board.alfort_mirror_removed set reason='order_deleted'
    where order_id=p_order and source_id=any(p_sources) and reason='source_missing';
  insert into garage_board.alfort_mirror_removed(source_id,row_id,row_number,raw,vin,visit_key,reason,order_id,order_snapshot)
  select m.source_id,m.row_id,m.row_number,m.raw,m.vin,m.visit_key,'order_deleted',p_order,
    garage_board.alfort_saved_order(p_order)
  from garage_board.alfort_mirror_rows m
  cross join lateral public.garage_sheet_order_keys(m.source_id) k
  where m.source_id=any(p_sources) and k.order_id=p_order and k.source_key=m.visit_key
    and (select count(*) from garage_board.alfort_mirror_rows other
      join public.garage_sheet_order_keys(m.source_id) alias on alias.source_key=other.visit_key and alias.order_id=p_order
      where other.source_id=m.source_id)=1
    and not exists(select from garage_board.alfort_mirror_removed x where x.source_id=m.source_id
      and x.reason='order_deleted' and x.visit_key=m.visit_key)
  on conflict do nothing;
  -- A deletion can be the first application operation after migration. Keep
  -- the prior confirmed singleton evidence if the mirror has not polled yet.
  insert into garage_board.alfort_mirror_reads(source_id)
    select source_id from unnest(p_sources) source_id where garage_board.is_gpt_alfort(source_id)
    on conflict do nothing;
  with prior as (
    select i.source_id,i.row_numbers[1] as row_number,
      i.alfort_order_snapshot||case
        when garage_board.alfort_same_noted_row(i.alfort_order_snapshot,i.alfort_confirmed_note_snapshot)
          then garage_board.alfort_note_fields(i.alfort_confirmed_note_snapshot) else '{}'::jsonb end as raw,
      count(*) over(partition by i.source_id) as candidates
    from public.garage_manager_intake i
    where i.order_id=p_order and i.source_id=any(p_sources) and garage_board.is_gpt_alfort(i.source_id)
      and cardinality(i.row_numbers)=1 and i.row_numbers[1] between 3 and 5000 and i.alfort_order_snapshot is not null
  ), evidence as (
    select *,garage_board.alfort_day_key(raw->>'date')||'|'||upper(btrim(raw->>'vin')) as visit_key,
      garage_board.alfort_mirror_vin(raw->>'vin') as vin from prior where candidates=1
  )
  insert into garage_board.alfort_mirror_removed(source_id,row_id,row_number,raw,vin,visit_key,reason,order_id,order_snapshot)
  select e.source_id,gen_random_uuid(),e.row_number,e.raw,e.vin,e.visit_key,'order_deleted',
    p_order,garage_board.alfort_saved_order(p_order)
  from evidence e
  where e.vin is not null and e.visit_key ~ '^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$'
    and not exists(select from garage_board.alfort_mirror_removed x where x.source_id=e.source_id
      and (x.order_id=p_order or x.visit_key=e.visit_key))
    and not exists(select from garage_board.alfort_mirror_rows m where m.source_id=e.source_id and m.visit_key=e.visit_key)
    and (select count(*) from garage_board.alfort_mirror_rows m
      join public.garage_sheet_order_keys(e.source_id) k on k.source_key=m.visit_key
      where m.source_id=e.source_id and k.order_id=p_order)=0;
end $$;

alter function garage_board.remove_sheet_order(uuid,uuid[]) rename to remove_sheet_order_before_mirror;
create function garage_board.remove_sheet_order(p_order_id uuid,p_sources uuid[])
returns void language plpgsql set search_path=pg_catalog as $$
begin
  perform garage_board.alfort_record_order_removal(p_order_id,p_sources);
  perform garage_board.remove_sheet_order_before_mirror(p_order_id,p_sources);
end $$;

create function garage_board.alfort_mirror_soft_removal() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  -- A soft deletion already holds the order lock. Serialize with the source
  -- capture if its lock is free, or let the Owner retry without deadlocking.
  begin
    perform s.id from public.garage_sheet_sources s where s.id in (
      select i.source_id from public.garage_manager_intake i where i.order_id=old.id
      union select o.source_id from public.garage_sheet_orders o where o.order_id=old.id)
      order by s.id for update nowait;
  exception when lock_not_available then
    raise exception using errcode='40001',message='The sheet is refreshing. Retry removal.';
  end;
  perform garage_board.alfort_record_order_removal(old.id,array(
    select i.source_id from public.garage_manager_intake i where i.order_id=old.id
    union select o.source_id from public.garage_sheet_orders o where o.order_id=old.id));
  return new;
end $$;
create trigger alfort_mirror_soft_removal after update of deleted_at on public.garage_orders
for each row when (old.deleted_at is null and new.deleted_at is not null)
execute function garage_board.alfort_mirror_soft_removal();

create function garage_board.alfort_order_impact(p_order uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select jsonb_build_object(
    'act',exists(select from garage_act.documents where order_id=p_order),
    'calculation',exists(select from garage_payroll.revisions where order_id=p_order and operation='close'),
    'pay',exists(select from garage_payroll.revisions where order_id=p_order)
      or exists(select from garage_pay.items pay join public.garage_order_tasks t on t.id=pay.task_id where t.order_id=p_order),
    'pricing',exists(select from public.garage_task_financials price join public.garage_order_tasks t
      on t.id=price.task_id where t.order_id=p_order and price.pricing_status='priced'),
    'ledger',exists(select from garage_ledger.rows r
      where r.cells#>>'{C,origin_order}'='standard:'||p_order::text or r.original_cells#>>'{C,origin_order}'='standard:'||p_order::text)
      or exists(select from garage_ledger.revisions r
      where r.before_state#>>'{cells,C,origin_order}'='standard:'||p_order::text
         or r.after_state#>>'{cells,C,origin_order}'='standard:'||p_order::text),
    'work',exists(select from public.garage_order_tasks t where t.order_id=p_order and
      (t.status not in ('pending','cancelled') or t.assigned_to is not null or t.started_at is not null
        or exists(select from public.garage_task_participants p where p.task_id=t.id)))
      or exists(select from public.garage_task_completions where order_id=p_order)
      or exists(select from public.garage_vehicle_visits where order_id=p_order and state in ('active','review'))
      or exists(select from public.garage_vehicle_events where order_id=p_order),
    'work_open',exists(select from public.garage_order_tasks t where t.order_id=p_order and
      (t.status in ('in_progress','blocked') or (t.status='pending' and
        (t.assigned_to is not null or exists(select from public.garage_task_participants p
          where p.task_id=t.id and p.departed_at is null)))))
      or exists(select from public.garage_vehicle_visits where order_id=p_order and state in ('active','review')),
    'work_log',exists(select from public.garage_task_events where order_id=p_order))
$$;

create function garage_board.alfort_checkbox_conflict(p_checked boolean,p_status text,p_impact jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select coalesce((p_checked and p_status not in ('closed','published'))
    or (p_checked and p_status='published' and
      (p_impact @> '{"work":true}' or p_impact @> '{"calculation":true}' or p_impact @> '{"act":true}'
        or p_impact @> '{"pay":true}' or p_impact @> '{"ledger":true}'))
    or (not p_checked and p_status='closed'),false)
$$;

create function public.garage_alfort_mirror() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare v_source uuid; complete_at timestamptz;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  select s.id,r.complete_read_at into v_source,complete_at from public.garage_sheet_sources s
    join garage_board.alfort_mirror_reads r on r.source_id=s.id
    where s.owner_id=auth.uid() and garage_board.is_gpt_alfort(s.id);
  return jsonb_build_object('complete_read_at',complete_at,'source_id',v_source,
    'cutover_active',exists(select from garage_board.alfort_cutovers where source_id=v_source and reverted_at is null),
    'rows',coalesce((
      with bindings as materialized (select * from garage_board.alfort_mirror_bindings(v_source)),
      current_rows as (
        select m.row_number,m.row_id,false as removed,jsonb_build_object(
          'row_number',m.row_number,'id',m.row_id,'raw',m.raw,'order_id',b.order_id,
          'intake_id',case when cardinality(i.row_numbers)=1 then i.id end,
          'order_snapshot',garage_board.alfort_saved_order(b.order_id),'issues',m.issues
            ||case when b.order_id is null and m.visit_key is not null and lower(btrim(m.raw->>'completion'))='false'
              then '["ALFORT_UNPUBLISHED"]'::jsonb else '[]'::jsonb end
            ||case when m.visit_key is not null and count(*) over(partition by m.visit_key)>1 then '["DUPLICATE_SOURCE_OBSERVATION"]'::jsonb else '[]'::jsonb end
            ||case when garage_board.alfort_uncertain_existing_visit(v_source,m.visit_key)
              or (b.order_id is null and exists(select from public.garage_sheet_order_keys(v_source) k where k.source_key=m.visit_key))
              then '["SOURCE_IDENTITY_CHANGED"]'::jsonb else '[]'::jsonb end
            ||case when b.order_id is not null and (o.planned_date::text||'|'||upper(btrim(o.vin))) is distinct from m.visit_key
              then '["ALFORT_APPLICATION_IDENTITY_CHANGED"]'::jsonb else '[]'::jsonb end
            ||case when garage_board.alfort_checkbox_conflict(lower(btrim(m.raw->>'completion'))='true',o.status,
                garage_board.alfort_order_impact(o.id)) then '["ALFORT_CHECKBOX_CONFLICT"]'::jsonb else '[]'::jsonb end,
          'state',case when garage_board.alfort_uncertain_existing_visit(v_source,m.visit_key)
            or (b.order_id is null and exists(select from public.garage_sheet_order_keys(v_source) k where k.source_key=m.visit_key))
            or (b.order_id is not null and (o.planned_date::text||'|'||upper(btrim(o.vin))) is distinct from m.visit_key)
            or garage_board.alfort_checkbox_conflict(lower(btrim(m.raw->>'completion'))='true',o.status,
              garage_board.alfort_order_impact(o.id)) then 'review'
            when lower(btrim(m.raw->>'completion'))='true' then 'completed'
            when lower(btrim(m.raw->>'completion'))='false' and b.order_id is not null and m.visit_key is not null
              and count(*) over(partition by m.visit_key)=1 and m.issues <@ '["INVALID_SOURCE_LOCATION"]'::jsonb then 'planned'
            else 'review' end) as item
        from garage_board.alfort_mirror_rows m
        left join bindings b using(visit_key)
        left join public.garage_orders o on o.id=b.order_id
        left join lateral (
          select x.id,x.row_numbers from public.garage_manager_intake x
          where x.source_id=m.source_id and not x.source_missing
            and (x.intake_key='identity:'||m.visit_key or
              (m.visit_key is null and x.row_numbers=array[m.row_number] and
                x.latest_snapshot=m.raw-array['date_display','wrapping_note','tint_note']))
          limit 1
        ) i on true
        where m.source_id=v_source and not exists(select from garage_board.alfort_mirror_removed x
          where x.source_id=v_source and x.reason='order_deleted' and x.visit_key=m.visit_key)
      ), removed_rows as (
        select x.row_number,x.row_id,true as removed,jsonb_build_object(
          'row_number',x.row_number,'id',x.row_id,'raw',x.raw,'state','removed',
          'removal_reason',x.reason,'order_snapshot',x.order_snapshot,'issues','[]'::jsonb) as item
        from garage_board.alfort_mirror_removed x where x.source_id=v_source
      )
      select jsonb_agg(item order by row_number,removed desc,row_id)
        from (select * from current_rows union all select * from removed_rows) rows
    ),'[]'::jsonb));
end $$;

create function garage_board.alfort_cutover_plan(p_source uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with mirror as materialized (select row_number,visit_key,raw,issues from garage_board.alfort_mirror_rows where source_id=p_source),
  bound as materialized (select * from garage_board.alfort_mirror_bindings(p_source)),
  standard as materialized (
    select o.id,o.version,o.vehicle,o.order_number,o.status,o.planned_date,o.vin,
      (select jsonb_agg(b.visit_key order by b.visit_key) from bound b where b.order_id=o.id) as matching_visits,
      exists(select from public.garage_sheet_orders s where s.source_id=p_source and s.order_id=o.id)
        or exists(select from public.garage_manager_intake i where i.source_id=p_source and i.order_id=o.id) as linked,
      garage_board.alfort_order_impact(o.id) as impact,
      (select jsonb_agg(jsonb_build_array(t.id,t.version) order by t.id) from public.garage_order_tasks t where t.order_id=o.id) as task_versions
    from public.garage_orders o where o.deleted_at is null
  ), custom as materialized (
    select o.id,o.version,o.vehicle,o.status,o.visit_date,
      jsonb_build_object('pay',coalesce(o.payments<>'[]'::jsonb or o.allocations<>'[]'::jsonb
          or jsonb_path_exists(o.works,'$[*].payments[*]'),false),
        'calculation',o.status='closed',
        'ledger',exists(select from garage_ledger.rows r where r.cells#>>'{C,origin_order}'='custom:'||o.id::text
          or r.original_cells#>>'{C,origin_order}'='custom:'||o.id::text)
          or exists(select from garage_ledger.revisions r where r.before_state#>>'{cells,C,origin_order}'='custom:'||o.id::text
          or r.after_state#>>'{cells,C,origin_order}'='custom:'||o.id::text),
        'work_open',o.status='open') as impact
    from garage_custom.orders o where o.deleted_at is null and o.owner_id=auth.uid()
  ), report as (
    select jsonb_build_object(
      'source_id',p_source,
      'complete_read_at',(select complete_read_at from garage_board.alfort_mirror_reads where source_id=p_source),
      'active',exists(select from garage_board.alfort_cutovers where source_id=p_source and reverted_at is null),
      'source_rows',(select count(*) from mirror),
      'checked_rows',(select count(*) from mirror where lower(btrim(raw->>'completion'))='true'),
      'unchecked_rows',(select count(*) from mirror where lower(btrim(raw->>'completion'))='false'),
      'linked_orders',(select count(*) from standard where linked),
      'matched_orders',(select count(*) from standard where matching_visits is not null),
      'retired_source_orders',(select count(distinct k.order_id) from public.garage_sheet_order_keys(p_source) k
        join public.garage_orders o on o.id=k.order_id and o.deleted_at is not null),
      'archive_standard',coalesce((select jsonb_agg(to_jsonb(a) order by a.id) from standard a where matching_visits is null),'[]'),
      'archive_custom',coalesce((select jsonb_agg(to_jsonb(a) order by a.id) from custom a),'[]'),
      'preserve',coalesce((select jsonb_agg(to_jsonb(a) order by a.order_id,a.visit_key) from (
        select b.order_id,b.visit_key,s.version,s.task_versions,s.impact,s.status,
          (s.planned_date::text||'|'||upper(btrim(s.vin))) is distinct from b.visit_key as application_identity_changed,
          garage_board.alfort_checkbox_conflict(lower(btrim(m.raw->>'completion'))='true',s.status,s.impact) as checkbox_conflict
        from bound b join standard s on s.id=b.order_id join mirror m on m.visit_key=b.visit_key
      ) a),'[]')) as detail,
      (select public.garage_sheet_hash(coalesce(jsonb_agg(to_jsonb(m) order by row_number),'[]')::text) from mirror m) as source_hash
  )
  select detail||jsonb_build_object('fingerprint',public.garage_sheet_hash((detail-'complete_read_at')::text||source_hash)) from report
$$;

create function public.garage_alfort_cutover_audit(p_source_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() or not garage_board.is_gpt_alfort(p_source_id) or not exists(
    select from public.garage_sheet_sources where id=p_source_id and owner_id=auth.uid()) then
    raise exception using errcode='42501',message='GPT ALFORT is unavailable.';
  end if;
  return garage_board.alfort_cutover_plan(p_source_id);
end $$;

create function garage_board.alfort_notify_board() returns void
language plpgsql set search_path=pg_catalog as $$
begin
  perform pg_advisory_xact_lock(1734439521,1836214051);
  insert into public.garage_board_updates as board(recipient_id)
    select id from public.profiles where active and role in ('admin','mechanic') order by id
    on conflict(recipient_id) do update set revision=board.revision+1;
end $$;

create function public.garage_apply_alfort_cutover(p_source_id uuid,p_fingerprint text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare plan jsonb; change_id uuid; active_id uuid; stage_order uuid;
begin
  perform pg_advisory_xact_lock(1863854945,3);
  -- Match the source-before-order lock order of import and deletion.
  perform 1 from public.garage_sheet_sources where id=p_source_id for update;
  if not public.garage_is_owner() or not garage_board.is_gpt_alfort(p_source_id) or not exists(
    select from public.garage_sheet_sources where id=p_source_id and owner_id=auth.uid() and active) then
    raise exception using errcode='42501',message='GPT ALFORT is unavailable.';
  end if;
  select id into active_id from garage_board.alfort_cutovers
    where source_id=p_source_id and reverted_at is null and audit->>'fingerprint'=p_fingerprint;
  if active_id is not null then return jsonb_build_object('id',active_id,'active',true); end if;
  if not exists(select from garage_board.alfort_mirror_reads r join public.garage_sheet_pull_feeds f using(source_id)
      where r.source_id=p_source_id and r.complete_lease is not null
        and r.complete_read_at>=clock_timestamp()-interval '10 minutes' and f.last_error_code is null
        and (f.lease_expires_at is null or f.lease_expires_at<=clock_timestamp())) then
    raise exception using errcode='55000',message='Wait for a successful complete GPT ALFORT poll.';
  end if;
  lock table public.garage_orders,garage_custom.orders,public.garage_order_tasks,
    public.garage_task_participants,public.garage_vehicle_visits in share row exclusive mode nowait;
  plan:=garage_board.alfort_cutover_plan(p_source_id);
  if plan->>'fingerprint' is distinct from p_fingerprint then
    raise exception using errcode='40001',message='The cutover audit changed. Review it again.';
  end if;
  if (plan->>'active')::boolean then
    raise exception using errcode='55000',message='GPT ALFORT cutover is already active.';
  end if;
  insert into garage_board.alfort_cutovers(source_id,owner_id,audit)
    values(p_source_id,auth.uid(),plan) returning id into change_id;
  insert into garage_board.alfort_cutover_manifest(cutover_id,custom,order_id)
    select change_id,false,(a->>'id')::uuid from jsonb_array_elements(plan->'archive_standard') a
    union all select change_id,true,(a->>'id')::uuid from jsonb_array_elements(plan->'archive_custom') a;
  for stage_order in
    select b.order_id from garage_board.alfort_mirror_bindings(p_source_id) b
    join garage_board.alfort_mirror_rows m on m.source_id=p_source_id and m.visit_key=b.visit_key
    join public.garage_orders o on o.id=b.order_id
    where o.status='published' and o.planned_date::text||'|'||upper(btrim(o.vin))=b.visit_key
      and lower(btrim(m.raw->>'completion'))='false' and m.issues <@ '["INVALID_SOURCE_LOCATION"]'::jsonb
      and garage_payroll.has_wrapping(b.order_id)
      and not exists(select from jsonb_each(garage_board.alfort_order_impact(b.order_id)) i
        where i.key in ('act','calculation','pay','ledger','work') and i.value='true'::jsonb)
  loop
    perform garage_board.sync_wrapping_operations(stage_order);
  end loop;
  perform garage_board.alfort_notify_board();
  return jsonb_build_object('id',change_id,'active',true);
end $$;

create function public.garage_rollback_alfort_cutover(p_source_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare change_id uuid;
begin
  if not public.garage_is_owner() or not garage_board.is_gpt_alfort(p_source_id) or not exists(
    select from public.garage_sheet_sources where id=p_source_id and owner_id=auth.uid()) then
    raise exception using errcode='42501',message='GPT ALFORT is unavailable.';
  end if;
  perform pg_advisory_xact_lock(1863854945,3);
  update garage_board.alfort_cutovers set reverted_at=clock_timestamp()
    where source_id=p_source_id and owner_id=auth.uid() and reverted_at is null returning id into change_id;
  if change_id is not null then perform garage_board.alfort_notify_board(); end if;
  return jsonb_build_object('id',change_id,'active',false);
end $$;

-- Match read-only history against the sheet. No synthetic order or task is
-- persisted in the workflow database.
alter function public.garage_list_orders() rename to list_orders_before_alfort_cutover;
alter function public.list_orders_before_alfort_cutover() set schema garage_board;
revoke all on function garage_board.list_orders_before_alfort_cutover() from public,anon,authenticated,service_role;

create function public.garage_list_orders() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  with active as materialized (select id,source_id from garage_board.alfort_cutovers where reverted_at is null),
  bindings as materialized (
    select b.order_id,b.visit_key,m.raw from active a cross join lateral garage_board.alfort_mirror_bindings(a.source_id) b
    join garage_board.alfort_mirror_rows m on m.source_id=a.source_id and m.visit_key=b.visit_key
  ), actual as materialized (
    select item,position from jsonb_array_elements(garage_board.list_orders_before_alfort_cutover())
      with ordinality values_list(item,position)
    where not exists(
      select from active a join garage_board.alfort_cutover_manifest m on m.cutover_id=a.id
      where not m.custom and m.order_id=(item->>'id')::uuid
        and not exists(select from bindings b where b.order_id=m.order_id))
    and (not exists(
      select from active a where exists(select from public.garage_sheet_orders s
        where s.source_id=a.source_id and s.order_id=(item->>'id')::uuid)
        or exists(select from public.garage_manager_intake i
        where i.source_id=a.source_id and i.order_id=(item->>'id')::uuid))
      or exists(select from bindings b where b.order_id=(item->>'id')::uuid and (
        item->>'status'='closed' or lower(btrim(b.raw->>'completion'))='false'
        or garage_board.alfort_checkbox_conflict(lower(btrim(b.raw->>'completion'))='true',item->>'status',
          garage_board.alfort_order_impact(b.order_id))
      )))
  ), history as (
    select jsonb_build_object('id',m.row_id,'order_number','','source','manager','status','closed',
      'vehicle',coalesce(nullif(garage_board.alfort_scrub(m.raw->>'vehicle','vehicle'),''),'Автомобиль не указан'),
      'vin',split_part(m.visit_key,'|',2),'planned_date',split_part(m.visit_key,'|',1),'priority','normal','version',0,
      'alfort_sheet_history',true,'tasks','[]'::jsonb) as item,m.row_number
    from active a join garage_board.alfort_mirror_rows m on m.source_id=a.source_id
    left join bindings b using(visit_key)
    left join public.garage_orders o on o.id=b.order_id
    where not public.garage_is_owner() and lower(btrim(m.raw->>'completion'))='true'
      and not exists(select from garage_board.alfort_mirror_removed x
        where x.source_id=m.source_id and x.reason='order_deleted' and x.visit_key=m.visit_key)
      and not garage_board.alfort_checkbox_conflict(true,o.status,garage_board.alfort_order_impact(o.id))
      and not exists(select from actual v where v.item->>'id'=b.order_id::text)
  )
  select coalesce((select jsonb_agg(item order by position) from actual),'[]'::jsonb)
    ||coalesce((select jsonb_agg(item order by row_number) from history),'[]'::jsonb)
$$;

alter function public.garage_custom_orders(uuid) rename to list_custom_before_alfort_cutover;
alter function public.list_custom_before_alfort_cutover(uuid) set schema garage_board;
revoke all on function garage_board.list_custom_before_alfort_cutover(uuid) from public,anon,authenticated,service_role;

create function public.garage_custom_orders(p_order_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare listed jsonb;
begin
  listed:=garage_board.list_custom_before_alfort_cutover(p_order_id);
  if p_order_id is not null then return listed; end if;
  return coalesce((select jsonb_agg(item order by position)
    from jsonb_array_elements(listed) with ordinality values_list(item,position)
    where not exists(select from garage_board.alfort_cutovers a
      join garage_board.alfort_cutover_manifest m on m.cutover_id=a.id
      where a.reverted_at is null and m.custom and m.order_id=(item->>'id')::uuid)),'[]'::jsonb);
end $$;

-- A checkpoint made by an older reader may contain an outstanding submission.
-- After the switch, it must be reobserved by the certified reader before it
-- can create an active order. Previously accepted requests retain their receipt.
alter function public.garage_ingest_sheet(uuid,text,jsonb) rename to ingest_before_alfort_cutover;
alter function public.ingest_before_alfort_cutover(uuid,text,jsonb) set schema garage_board;
revoke all on function garage_board.ingest_before_alfort_cutover(uuid,text,jsonb) from public,anon,authenticated,service_role;

create function public.garage_ingest_sheet(p_source_id uuid,p_secret text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare selected uuid; visit text;
begin
  perform pg_advisory_xact_lock_shared(1863854945,3);
  select source_id into selected from garage_board.alfort_cutovers where reverted_at is null;
  if selected is not null then
    perform 1 from public.garage_sheet_sources where id=p_source_id for update;
    perform public.garage_sheet_authenticate(p_source_id,p_secret);
    if not exists(select from public.garage_sheet_submissions s where s.source_id=p_source_id
        and s.submission_id::text=p_payload->>'submission_id') then
      visit:=(p_payload#>>'{order,planned_date}')||'|'||upper(btrim(p_payload#>>'{order,vin}'));
      if p_source_id is distinct from selected or not exists(
        select from garage_board.alfort_mirror_reads r join public.garage_sheet_pull_feeds f using(source_id)
        where r.source_id=p_source_id and garage_board.alfort_complete_lease(p_source_id,f.lease_token)
          and f.lease_expires_at>clock_timestamp()
          and (select count(*) from garage_board.alfort_mirror_rows m where m.source_id=p_source_id and m.visit_key=visit)=1
          and exists(select from garage_board.alfort_mirror_rows m where m.source_id=p_source_id and m.visit_key=visit
            and lower(btrim(m.raw->>'completion'))='false')
      ) then
        return jsonb_build_object('status','conflict','submission_id',p_payload->'submission_id',
          'external_order_id',p_payload->'external_order_id','revision',p_payload->'revision',
          'error',jsonb_build_object('code','SOURCE_UNAVAILABLE','message','Use the current complete GPT ALFORT snapshot.'));
      end if;
    end if;
  end if;
  if garage_board.is_gpt_alfort(p_source_id) then
    perform 1 from public.garage_sheet_sources where id=p_source_id for update;
    perform public.garage_sheet_authenticate(p_source_id,p_secret);
    visit:=(p_payload#>>'{order,planned_date}')||'|'||upper(btrim(p_payload#>>'{order,vin}'));
    if not exists(select from public.garage_sheet_submissions s where s.source_id=p_source_id
        and s.submission_id::text=p_payload->>'submission_id')
      and garage_board.alfort_uncertain_existing_visit(p_source_id,visit) then
      return jsonb_build_object('status','conflict','submission_id',p_payload->'submission_id',
        'external_order_id',p_payload->'external_order_id','revision',p_payload->'revision',
        'error',jsonb_build_object('code','ORDER_CHANGED','message','Reconcile the known visit for this VIN.'));
    end if;
  end if;
  return garage_board.ingest_before_alfort_cutover(p_source_id,p_secret,p_payload);
end $$;

alter function public.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid) rename to publish_before_alfort_cutover;
alter function public.publish_before_alfort_cutover(uuid,integer,jsonb,jsonb,uuid) set schema garage_board;
revoke all on function garage_board.publish_before_alfort_cutover(uuid,integer,jsonb,jsonb,uuid) from public,anon,authenticated,service_role;

create function public.garage_publish_manager_intake(p_intake_id uuid,p_expected_version integer,p_order jsonb,p_tasks jsonb,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare selected uuid; visit text;
begin
  perform public.garage_lock_actor();
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  perform pg_advisory_xact_lock_shared(1863854945,3);
  select source_id into selected from garage_board.alfort_cutovers where reverted_at is null;
  if selected is not null then
    perform 1 from public.garage_sheet_sources where id=selected for update;
    visit:=(p_order->>'planned_date')||'|'||upper(btrim(p_order->>'vin'));
    if not exists(select from public.garage_requests where actor_id=auth.uid() and request_id=p_request_id) and not exists(
      select from public.garage_manager_intake i join garage_board.alfort_mirror_rows m on (m.source_id,m.visit_key)=(i.source_id,visit)
      where i.id=p_intake_id and i.source_id=selected and not i.source_missing
        and not garage_board.alfort_uncertain_existing_visit(selected,visit)
        and cardinality(i.row_numbers)=1 and lower(btrim(m.raw->>'completion'))='false'
        and (select count(*) from garage_board.alfort_mirror_rows x where x.source_id=selected and x.visit_key=visit)=1
        and garage_board.alfort_strip_report(selected,m.raw-array['wrapping_note','tint_note','date_display'])=i.latest_snapshot
    ) then
      raise exception using errcode='40001',message='Use the current complete GPT ALFORT observation.';
    end if;
  end if;
  return garage_board.publish_before_alfort_cutover(p_intake_id,p_expected_version,p_order,p_tasks,p_request_id);
end $$;

revoke all on function garage_board.is_gpt_alfort(uuid),garage_board.alfort_mirror_vin(text),
  garage_board.alfort_mirror_bindings(uuid),garage_board.alfort_complete_lease(uuid,uuid),
  garage_board.alfort_uncertain_existing_visit(uuid,text),garage_board.alfort_saved_order(uuid),
  garage_board.alfort_mirror_capture(uuid,jsonb,timestamptz,uuid),garage_board.alfort_intake_copy(uuid,jsonb),
  garage_board.remove_sheet_order(uuid,uuid[]),garage_board.alfort_record_order_removal(uuid,uuid[]),
  garage_board.alfort_mirror_soft_removal(),garage_board.alfort_order_impact(uuid),
  garage_board.alfort_checkbox_conflict(boolean,text,jsonb),garage_board.alfort_cutover_plan(uuid),
  garage_board.alfort_notify_board(),public.garage_alfort_mirror(),
  public.garage_alfort_cutover_audit(uuid),public.garage_apply_alfort_cutover(uuid,text),public.garage_rollback_alfort_cutover(uuid),
  public.garage_list_orders(),public.garage_custom_orders(uuid),public.garage_ingest_sheet(uuid,text,jsonb),
  public.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.garage_alfort_mirror(),public.garage_alfort_cutover_audit(uuid),
  public.garage_apply_alfort_cutover(uuid,text),public.garage_rollback_alfort_cutover(uuid),
  public.garage_list_orders(),public.garage_custom_orders(uuid),
  public.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid) to authenticated;
grant execute on function public.garage_ingest_sheet(uuid,text,jsonb) to service_role;

-- A stale tab can still have a task UUID after its order leaves both lists.
-- Guard real workflow writes, including the legacy APIs, without changing the
-- read paths or any of the frozen financial records.
create function garage_board.guard_alfort_working_list() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare
  active_id uuid; source_book uuid; target uuid;
begin
  select id,source_id into active_id,source_book from garage_board.alfort_cutovers where reverted_at is null;
  if not found then return new; end if;
  if tg_table_name='garage_task_participants' then
    select order_id into target from public.garage_order_tasks where id=new.task_id;
  elsif tg_table_name='garage_orders' then
    target:=new.id;
  else
    target:=new.order_id;
  end if;

  if (exists(select from garage_board.alfort_cutover_manifest where cutover_id=active_id and not custom and order_id=target)
      or exists(select from public.garage_sheet_orders where source_id=source_book and order_id=target)
      or exists(select from public.garage_manager_intake where source_id=source_book and order_id=target))
    and not exists(select from garage_board.alfort_mirror_bindings(source_book) b
      join garage_board.alfort_mirror_rows m on m.source_id=source_book and m.visit_key=b.visit_key
      where b.order_id=target and lower(btrim(m.raw->>'completion'))='false') then
    raise exception using errcode='40001',message='Order is no longer open in the working list. Refresh and review the visit.';
  end if;
  return new;
end $$;
revoke all on function garage_board.guard_alfort_working_list() from public,anon,authenticated,service_role;
create trigger alfort_guard_work before insert or update on public.garage_order_tasks
for each row execute function garage_board.guard_alfort_working_list();
create trigger alfort_guard_participant before insert or update on public.garage_task_participants
for each row execute function garage_board.guard_alfort_working_list();
create trigger alfort_guard_visit before insert or update on public.garage_vehicle_visits
for each row execute function garage_board.guard_alfort_working_list();
create trigger alfort_guard_status before update of status on public.garage_orders
for each row when (old.status is distinct from new.status)
execute function garage_board.guard_alfort_working_list();

insert into public.garage_schema_migrations(version) values('20261206110004');
notify pgrst,'reload schema';
commit;
