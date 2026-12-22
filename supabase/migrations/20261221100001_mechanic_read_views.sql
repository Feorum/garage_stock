begin;

-- A saved receipt proves the transition. A later closed-to-closed edit,
-- a visit date or an incomplete stream of revisions does not.
alter table garage_custom.orders add column closed_at timestamptz;
-- Deleted orders and orders with a pending photo cleanup are immutable.
-- Retain the proven historical close separately without touching those rows.
create table garage_pay.custom_close_evidence (
  order_id uuid primary key references garage_custom.orders(id) on delete cascade,
  closed_at timestamptz not null
);
alter table garage_pay.custom_close_evidence enable row level security;
revoke all on garage_pay.custom_close_evidence from public,anon,authenticated,service_role;

with receipts as (
  select o.id,o.version as latest,(r.response->>'version')::integer as version,
    r.response->>'status' as status,r.created_at
  from public.garage_requests r join garage_custom.orders o
    on r.actor_id=o.owner_id and r.response->>'id'=o.id::text
  where r.payload->>'action'='custom_order' and o.status='closed'
    and r.response->>'version' ~ '^[1-9][0-9]{0,8}$'
    and r.response->>'status' in ('open','closed')
), last_open as (
  select id,coalesce(max(version) filter(where status='open'),0) as previous
  from receipts group by id
), known as (
  select r.id,min(r.created_at) filter(where r.version=b.previous+1) as closed_at
  from receipts r join last_open b using(id)
  where r.version between greatest(b.previous,1) and r.latest
  group by r.id,b.previous,r.latest
  having count(*)=count(distinct r.version)
    and count(*)=r.latest-greatest(b.previous,1)+1
    and count(*) filter(where r.status='closed')=r.latest-b.previous
)
insert into garage_pay.custom_close_evidence(order_id,closed_at)
select id,closed_at from known where closed_at is not null;

create function garage_custom.stamp_close() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if new.status<>'closed' then
    new.closed_at:=null;
  elsif tg_op='INSERT' then
    new.closed_at:=clock_timestamp();
  elsif old.status<>'closed' then
    new.closed_at:=clock_timestamp();
  else
    new.closed_at:=old.closed_at;
  end if;
  return new;
end $$;
create trigger garage_custom_stamp_close before insert or update of status,closed_at on garage_custom.orders
  for each row execute function garage_custom.stamp_close();

-- Keep the existing owner read/save payload compatible with older clients.
create or replace function garage_custom.read_orders(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  if p_order_id is null then
    select coalesce(jsonb_agg(jsonb_build_object('id',id,'vehicle',vehicle,'visit_date',visit_date,'status',status)
      order by visit_date desc,updated_at desc,id),'[]') into result
    from garage_custom.orders where owner_id=auth.uid() and deleted_at is null;
  else
    select (to_jsonb(o)-array['owner_id','deleted_at','closed_at'])||'{"order_type":"custom","source":"owner"}'
      into result from garage_custom.orders o where o.id=p_order_id and o.owner_id=auth.uid() and o.deleted_at is null;
    if result is null then raise exception using errcode='42501',message='Order unavailable.'; end if;
  end if;
  return result;
end $$;

create function garage_board.mechanic_label(p_text text,p_field text) returns text
language sql immutable set search_path=pg_catalog as $$
  select nullif(btrim(garage_board.alfort_scrub(regexp_replace(normalize(p_text,NFKC),
    'G[-‐‑–—][0-9]+|\m[A-HJ-NPR-Z0-9]{17}\M','','gi'),p_field)),'')
$$;

create function garage_board.mechanic_vin_suffix(p_vin text) returns text
language sql immutable set search_path=pg_catalog as $$
  select case when right(vin,4) ~ '^[0-9]{4}$' then right(vin,4) end
  from (select garage_board.alfort_mirror_vin(p_vin) as vin) checked
$$;

-- A historical feed alias can still bind after an owner corrected the VIN
-- or appointment. Use it for reconciliation only, never as visit evidence.
create function garage_board.same_visit(p_vin text,p_day date,p_key text)
returns boolean language sql immutable set search_path=pg_catalog as $$
  select coalesce(p_day::text||'|'||garage_board.alfort_mirror_vin(p_vin)=p_key,false)
$$;
revoke all on function garage_board.same_visit(text,date,text) from public,anon,authenticated,service_role;

-- An authenticated mechanic can see the dated schedule, including private
-- orders. No note, task identifier, assignee, financial field or edit flag is returned.
create function public.garage_mechanic_calendar(p_start date) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not exists(select from public.profiles where id=auth.uid() and active and role='mechanic') then
    raise exception using errcode='42501',message='Active mechanic required.';
  end if;
  if p_start is null or not isfinite(p_start) or p_start not between date '0001-01-01' and date '9999-12-17' then
    raise exception using errcode='22023',message='Calendar start date is unavailable.';
  end if;
  return (
    with cutoff as materialized (
      select id,source_id from garage_board.alfort_cutovers where reverted_at is null
    ), bindings as materialized (
      select b.order_id,m.visit_key,m.raw from cutoff a
      cross join lateral garage_board.alfort_mirror_bindings(a.source_id) b
      join garage_board.alfort_mirror_rows m on m.source_id=a.source_id and m.visit_key=b.visit_key
    ), standard as (
      select o.id,false as custom,coalesce(o.planned_date,o.due_date) as day,
        garage_board.mechanic_label(case
          when b.order_id is null then saved.location
          when garage_board.same_visit(o.vin,o.planned_date,b.visit_key) then b.raw->>'location'
        end,'location') as place,
        coalesce(garage_board.mechanic_label(o.vehicle,'vehicle'),'Автомобиль не указан') as vehicle,
        garage_board.mechanic_vin_suffix(o.vin) as vin_suffix,
        case
          when o.status='cancelled' then 'cancelled'
          when o.status='closed' then 'completed'
          when v.state='review' then 'review'
          when v.returned_at is not null and (v.handed_at is null or v.returned_at>v.handed_at) then 'returned'
          when w.all_completed then 'completed'
          when v.state='active' or w.started or exists(
            select from public.garage_order_tasks stage join public.garage_task_participants n on n.task_id=stage.id
            where stage.order_id=o.id and stage.work_code in ('OPS_PREP','OPS_HEAT') and stage.status<>'cancelled'
              and n.status='confirmed' and n.departed_at is null
          ) then 'work'
          else 'planned' end as status,
        w.works
      from public.garage_orders o
      left join public.garage_vehicle_visits v on v.order_id=o.id
      left join bindings b on b.order_id=o.id
      left join lateral (
        select i.alfort_order_snapshot->>'location' as location
        from public.garage_manager_intake i
        where i.order_id=o.id and i.alfort_order_snapshot is not null and garage_board.is_alfort_order(o.id)
          and not i.source_missing and cardinality(i.row_numbers)=1
          and garage_board.same_visit(o.vin,o.planned_date,
            garage_board.alfort_day_key(i.alfort_order_snapshot->>'date')||'|'||
            garage_board.alfort_mirror_vin(i.alfort_order_snapshot->>'vin'))
        order by i.updated_at desc,i.id limit 1
      ) saved on b.raw is null
      cross join lateral (
        select coalesce(jsonb_agg(label order by t.created_at,t.id) filter(where label is not null),'[]') as works,
          bool_and(t.status='completed') as all_completed,
          bool_or(t.status in ('in_progress','blocked','completed') or exists (
            select from public.garage_task_participants n where n.task_id=t.id and n.departed_at is null and n.status<>'assigned'
          )) as started
        from public.garage_order_tasks t
        cross join lateral (select garage_board.mechanic_label(t.work_name,'work') as label) as name
        where t.order_id=o.id and t.status<>'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT')
      ) w
      where o.deleted_at is null and coalesce(o.planned_date,o.due_date) between p_start and p_start+13
      -- Use the same ALFORT cutover exclusions as the owner's schedule.
      and (b.order_id is not null or not exists (
        select from cutoff a join garage_board.alfort_cutover_manifest m on m.cutover_id=a.id
        where not m.custom and m.order_id=o.id
      ))
      and (not exists (
        select from cutoff a where exists(select from public.garage_sheet_orders s
          where s.source_id=a.source_id and s.order_id=o.id)
          or exists(select from public.garage_manager_intake i where i.source_id=a.source_id and i.order_id=o.id)
      ) or (b.order_id is not null and (
        o.status='closed' or lower(btrim(b.raw->>'completion'))='false'
        or garage_board.alfort_checkbox_conflict(lower(btrim(b.raw->>'completion'))='true',o.status,
          garage_board.alfort_order_impact(o.id))
      )))
    ), custom as (
      select o.id,true as custom,o.visit_date as day,null::text as place,
        coalesce(garage_board.mechanic_label(o.vehicle,'vehicle'),'Автомобиль не указан') as vehicle,
        null::text as vin_suffix,case when o.status='closed' then 'completed' else 'planned' end as status,
        coalesce((select jsonb_agg(label order by position) filter(where label is not null)
          from jsonb_array_elements(o.works) with ordinality as work(w,position)
          cross join lateral (select garage_board.mechanic_label(w->>'name','work') as label) as name
          where w->>'kind'='work'),'[]') as works
      from garage_custom.orders o
      where o.deleted_at is null and o.visit_date between p_start and p_start+13 and not exists (
        select from cutoff a join garage_board.alfort_cutover_manifest m on m.cutover_id=a.id
        where m.custom and m.order_id=o.id
      )
    )
    select coalesce(jsonb_agg(to_jsonb(item) order by item.day,item.custom,item.vehicle,item.id),'[]')
    from (select * from standard union all select * from custom) item
  );
end $$;

create or replace function garage_pay.my_statement() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare person uuid:=auth.uid();
begin
  if not exists(select from public.profiles where id=person and active and role='mechanic') then
    raise exception using errcode='42501',message='Active mechanic required.';
  end if;
  return (
    with newest as (
      select distinct on (r.order_id) r.order_id,r.result from garage_payroll.revisions r
      join public.garage_orders o on o.id=r.order_id and o.status='closed'
      where not exists(select from garage_payroll.legacy_orders l where l.id=o.id)
      order by r.order_id,r.version desc
    ), shares as (
      select n.order_id,false as custom,(p->>'kopeks')::bigint as amount
      from newest n cross join lateral jsonb_array_elements(n.result->'people') p where p->>'mechanic_id'=person::text
      union all
      select o.id,false,(s->>'kopeks')::bigint
      from garage_payroll.legacy_orders l join public.garage_orders o on o.id=l.id
      join public.garage_order_tasks t on t.order_id=o.id and t.status='completed'
      left join garage_pay.items i on i.task_id=t.id
      left join garage_pay.revisions r on r.task_id=i.task_id and r.version=i.version
      left join lateral jsonb_array_elements(r.shares) s on s->>'mechanic_id'=person::text
      -- Missing allocations for this person make their visit total unknown.
      -- An unpriced task belonging only to a colleague must not affect it.
      where o.status='closed' and (s is not null or exists(
        select from public.garage_task_participants m where m.task_id=t.id
          and m.mechanic_id=person and m.status='confirmed' and m.departed_at is null))
      union all
      select o.id,true,(p->>'kopeks')::bigint from garage_custom.orders o
      cross join lateral jsonb_array_elements(o.works) w
      cross join lateral jsonb_array_elements(w->'payments') p
      where o.status='closed' and p->>'mechanic_id'=person::text
    ), per_visit as (
      select order_id,custom,case when count(amount)=count(*) then sum(amount)::bigint end as accrued_kopeks
      from shares group by order_id,custom
    ), accrual_visits as (
      select order_id,custom from per_visit
      union
      select o.id,false from public.garage_orders o
      where o.status='closed' and o.deleted_at is null and exists (
        select from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
        where t.order_id=o.id and t.status='completed' and m.status='confirmed'
          and m.departed_at is null and m.mechanic_id=person
      )
    ), movements as materialized (
      select m.order_id,m.custom,m.kind,m.vehicle,m.moved_on,m.amount_kopeks,m.recorded_at,m.id
      from garage_cash.movements m
      where m.mechanic_id=person and m.kind in ('mechanic','mechanic_unpaid') and m.voided_at is null
    ), all_visits as (
      select * from accrual_visits union select order_id,custom from movements
    ), metadata as (
      select k.order_id,k.custom,jsonb_build_object(
        'order_id',k.order_id,'custom',k.custom,
        'vehicle',coalesce(garage_board.mechanic_label(coalesce(o.vehicle,c.vehicle),'vehicle'),
          (select garage_board.mechanic_label(m.vehicle,'vehicle') from movements m where m.order_id=k.order_id and m.custom=k.custom
           order by m.recorded_at desc,m.id limit 1),'Автомобиль не указан'),
        'colour',garage_board.mechanic_label(o.colour,'colour'),
        'vin_suffix',garage_board.mechanic_vin_suffix(o.vin),
        'closed_on',(case when k.custom and c.status='closed' then coalesce(c.closed_at,h.closed_at) when o.status='closed' then o.closed_at end
          at time zone 'Europe/Minsk')::date
      ) as item
      from all_visits k left join public.garage_orders o on not k.custom and o.id=k.order_id
      left join garage_custom.orders c on k.custom and c.id=k.order_id
      left join garage_pay.custom_close_evidence h on h.order_id=c.id
    )
    select jsonb_build_object(
      'accruals',coalesce((select jsonb_agg(d.item||jsonb_build_object('accrued_kopeks',v.accrued_kopeks)
        order by d.item->>'vehicle',d.order_id,d.custom)
        from accrual_visits a join metadata d using(order_id,custom) left join per_visit v using(order_id,custom)),'[]'),
      'payouts',coalesce((select jsonb_agg(d.item||jsonb_build_object('paid_on',m.moved_on,'amount_kopeks',m.amount_kopeks)
        order by m.moved_on desc,m.recorded_at desc,m.id)
        from movements m join metadata d using(order_id,custom) where m.kind='mechanic'),'[]'),
      'unpaid',coalesce((select jsonb_agg(d.item||jsonb_build_object('marked_on',m.moved_on) order by m.moved_on desc,m.id)
        from movements m join metadata d using(order_id,custom) where m.kind='mechanic_unpaid'),'[]')
    )
  );
end $$;

revoke all on function garage_custom.stamp_close(),garage_board.mechanic_label(text,text),
  garage_board.mechanic_vin_suffix(text),public.garage_mechanic_calendar(date) from public,anon,authenticated,service_role;
grant execute on function public.garage_mechanic_calendar(date) to authenticated;

insert into public.garage_schema_migrations(version) values('20261221100001');
notify pgrst,'reload schema';
commit;
