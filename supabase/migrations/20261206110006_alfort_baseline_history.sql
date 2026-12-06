begin;
-- A checkbox present in the new baseline is sheet history even when a
-- different, prior release retired the order. Never revive its ID or work.
-- Keep the original snapshots; removals made after rollout remain visible.
create view garage_board.alfort_current_removals with (security_invoker=true) as
select x.* from garage_board.alfort_mirror_removed x
where not (x.reason='order_deleted' and exists (
  select from public.garage_orders o join public.garage_schema_migrations rollout
    on rollout.version='20261206110004' and o.deleted_at<rollout.applied_at
  join garage_board.alfort_mirror_rows m on m.source_id=x.source_id and m.visit_key=x.visit_key
  where o.id=x.order_id and lower(btrim(m.raw->>'completion'))='true'
));
revoke all on garage_board.alfort_current_removals from public,anon,authenticated,service_role;

create or replace function public.garage_alfort_mirror() returns jsonb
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
          'state',case
            when b.order_id is null and lower(btrim(m.raw->>'completion'))='true' then 'completed'
            when garage_board.alfort_uncertain_existing_visit(v_source,m.visit_key)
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
          where x.source_id=m.source_id and not x.source_missing and (x.order_id is null or x.order_id=b.order_id)
            and (x.intake_key='identity:'||m.visit_key or
              (m.visit_key is null and x.row_numbers=array[m.row_number] and
                x.latest_snapshot=m.raw-array['date_display','wrapping_note','tint_note']))
          limit 1
        ) i on true
        where m.source_id=v_source and not exists(select from garage_board.alfort_current_removals x
          where x.source_id=v_source and x.reason='order_deleted' and x.visit_key=m.visit_key)
      ), removed_rows as (
        select x.row_number,x.row_id,true as removed,jsonb_build_object(
          'row_number',x.row_number,'id',x.row_id,'raw',x.raw,'state','removed',
          'removal_reason',x.reason,'order_snapshot',x.order_snapshot,'issues','[]'::jsonb) as item
        from garage_board.alfort_current_removals x where x.source_id=v_source
      )
      select jsonb_agg(item order by row_number,removed desc,row_id)
        from (select * from current_rows union all select * from removed_rows) rows
    ),'[]'::jsonb));
end $$;

create or replace function public.garage_list_orders() returns jsonb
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
      and not exists(select from garage_board.alfort_current_removals x
        where x.source_id=m.source_id and x.reason='order_deleted' and x.visit_key=m.visit_key)
      and not garage_board.alfort_checkbox_conflict(true,o.status,garage_board.alfort_order_impact(o.id))
      and not exists(select from actual v where v.item->>'id'=b.order_id::text)
  )
  select coalesce((select jsonb_agg(item order by position) from actual),'[]'::jsonb)
    ||coalesce((select jsonb_agg(item order by row_number) from history),'[]'::jsonb)
$$;

insert into public.garage_schema_migrations(version) values('20261206110006');
commit;
