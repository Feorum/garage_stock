begin;

-- One server-side preference per profile. No changes to the profiles fields
-- shared with the team directory, or to the owner's separate workspace settings.
create table garage_board.mechanic_calendar_preferences (
  mechanic_id uuid primary key references public.profiles(id) on delete cascade,
  layout text not null check (layout in ('rows', 'columns')),
  version integer not null default 1 check (version > 0)
);
alter table garage_board.mechanic_calendar_preferences enable row level security;
revoke all on garage_board.mechanic_calendar_preferences from public, anon, authenticated, service_role;
grant select, insert (mechanic_id, layout), update (layout, version)
  on garage_board.mechanic_calendar_preferences to authenticated;
create policy own_calendar on garage_board.mechanic_calendar_preferences for all to authenticated
  using (mechanic_id = (select auth.uid()) and exists (
    select from public.profiles where id = (select auth.uid()) and active and role = 'mechanic'))
  with check (mechanic_id = (select auth.uid()) and exists (
    select from public.profiles where id = (select auth.uid()) and active and role = 'mechanic'));

-- A cancelled private assignment can still make a visit visible in history.
-- Do not treat that access as a current mechanic's assignment. Only called
-- inside the protected readers / writes, never with a caller-provided actor.
create function garage_board.mechanic_has_work(p_order_id uuid) returns boolean
language sql stable security invoker set search_path = pg_catalog as $$
  select public.garage_can_view_order(p_order_id) and exists (
    select from public.garage_orders o join public.profiles p on p.id=auth.uid()
    where o.id=p_order_id and o.status='published' and o.deleted_at is null and p.active and p.role='mechanic'
      and (o.source='manager' or exists (
        select from public.garage_vehicle_visits flow
        -- A recorded holder can still attach a photo during review. Opening
        -- the work card and commenting additionally require work_open().
        where flow.order_id=o.id and flow.state in ('active','review') and flow.holder_id=p.id
      ) or exists (
        select from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
        where t.order_id=o.id and t.status<>'cancelled' and m.mechanic_id=p.id and m.departed_at is null
          and (t.work_code not in ('OPS_PREP','OPS_HEAT') or m.status='confirmed')
      ))
  )
$$;
revoke all on function garage_board.mechanic_has_work(uuid) from public,anon,authenticated,service_role;

-- garage_comment_order has already locked this order, validated ALFORT and
-- returned any existing receipt. Recheck assignment only for a new comment.
create function garage_board.guard_mechanic_comment() returns trigger
language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if new.actor_id is distinct from auth.uid() or not garage_board.mechanic_has_work(new.order_id) then
    raise exception using errcode='42501',message='Visit unavailable.';
  end if;
  return new;
end $$;
revoke all on function garage_board.guard_mechanic_comment() from public,anon,authenticated,service_role;
create trigger current_assignment before insert on garage_board.order_comments
  for each row execute function garage_board.guard_mechanic_comment();

-- Preserve the existing owner, review and deletion rules for Storage. The
-- shared row lock serializes the final access check with an assignment edit.
create or replace function garage_photos.can_upload(object_name text) returns boolean
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare visit_id uuid:=garage_photos.order_id(object_name);
begin
  if visit_id is null or not public.garage_can_view_order(visit_id) then return false; end if;
  perform 1 from public.garage_orders o where o.id=visit_id and o.status='published' and o.deleted_at is null for share;
  if not found or exists(select from garage_board.order_photo_cleanup where order_id=visit_id and not custom) then
    return false;
  end if;
  if public.garage_is_owner() then return true; end if;
  if not garage_board.mechanic_has_work(visit_id) then return false; end if;
  perform garage_board.require_current_visit(visit_id);
  return true;
exception when serialization_failure then return false;
end $$;

create or replace function garage_board.guard_alfort_working_list() returns trigger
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

  -- A cached sheet alias can outlive an edit to the visit date or VIN.
  -- Apply the same current-visit check as for stages and comments to every
  -- actual mechanic mutation. Owner and sheet reconciliation retain their rules.
  if exists(select from public.profiles where id=auth.uid() and role='mechanic') then
    perform garage_board.require_current_visit(target);
    return new;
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

-- Keep the existing sanitized projection and ALFORT visibility rules, including
-- for older installed apps. Private membership tables never go to the client.
create function garage_board.mechanic_week_visits(p_start date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog as $$
declare actor constant uuid := auth.uid();
begin
  if not exists (select from public.profiles where id = actor and active and role = 'mechanic') then
    raise exception using errcode = '42501', message = 'Active mechanic required.';
  end if;
  if p_start is null or not isfinite(p_start) or extract(isodow from p_start) <> 1 then
    raise exception using errcode = '22023', message = 'A Monday is required.';
  end if;
  return (
    with visits as materialized (
      select v.item, v.pos, (v.item->>'id')::uuid as id,
        v.item->>'custom' = 'false' as standard
      from jsonb_array_elements(public.garage_mechanic_calendar(p_start)) with ordinality v(item,pos)
      where (v.item->>'day')::date between p_start and p_start + 6
    ), cutover as materialized (
      select id,source_id from garage_board.alfort_cutovers where reverted_at is null
    ), sheet_orders as (
      -- Match require_current_visit in one pass for the entire week. A checked
      -- row may still be visible to resolve a conflict, not to continue work.
      select m.order_id from cutover c join garage_board.alfort_cutover_manifest m on m.cutover_id=c.id where not m.custom
      union select o.order_id from cutover c join public.garage_sheet_orders o on o.source_id=c.source_id
      union select i.order_id from cutover c join public.garage_manager_intake i on i.source_id=c.source_id
    ), current_sheet as materialized (
      select b.order_id
      from cutover c cross join lateral garage_board.alfort_mirror_bindings(c.source_id) b
      join garage_board.alfort_mirror_rows m on m.source_id=c.source_id and m.visit_key=b.visit_key
      join public.garage_orders o on o.id=b.order_id
      where lower(btrim(m.raw->>'completion'))='false'
        and garage_board.same_visit(o.vin,o.planned_date,b.visit_key)
    ), access as materialized (
      select v.*, v.standard and garage_board.work_open(v.id) as work_open,
        garage_board.mechanic_has_work(v.id) and (s.order_id is null or live.order_id is not null) as eligible
      from visits v left join sheet_orders s on s.order_id=v.id
      left join current_sheet live on live.order_id=v.id
    )
    select coalesce(jsonb_agg(a.item || jsonb_build_object(
      -- A fully checked service list can still await the mechanic's handoff.
      'status', case when a.work_open and a.item->>'status'='completed' then 'work'
        else a.item->>'status' end,
      'can_work', a.work_open and a.eligible,
      'personal', a.work_open and a.eligible and exists (
        select from public.garage_order_tasks t
        where t.order_id = a.id and t.status <> 'cancelled'
          and (
            -- Legacy confirmed OPS still count on old visits with no visible
            -- per-detail stage projection. Otherwise only detail marks count.
            t.work_code not in ('OPS_PREP','OPS_HEAT') or not exists (
              select from public.garage_order_tasks detail
              where detail.order_id=a.id and detail.status<>'cancelled' and detail.work_code ~ '^W(0[1-9]|1[0-8])$'
                and (public.garage_can_view_task(detail.id) or exists (
                  select from garage_board.wrapping_marks mine where mine.task_id=detail.id and mine.mechanic_id=actor))
            )
          ) and (
            exists (select from public.garage_task_participants m where m.task_id = t.id
              and m.mechanic_id = actor and m.departed_at is null and m.status = 'confirmed')
            or exists (select from garage_board.wrapping_marks w where w.task_id = t.id
              and w.mechanic_id = actor and w.confirmed_at is not null)
          )
      )
    ) order by a.pos), '[]'::jsonb) from access a
  );
end $$;

create function public.garage_mechanic_week(p_start date) returns jsonb
language sql stable security invoker set search_path = pg_catalog as $$
  select jsonb_build_object('visits',garage_board.mechanic_week_visits(p_start),
    'layout',coalesce(pref.layout,'rows'), 'version',coalesce(pref.version,0))
  from (select auth.uid() as id) viewer
  left join garage_board.mechanic_calendar_preferences pref on pref.mechanic_id = viewer.id
$$;

-- Recheck access against the current week on every card read. Keep all other
-- orders, including any historical sheet rows with the same id, out of the reply.
create function public.garage_mechanic_week_order(p_start date, p_order_id uuid) returns jsonb
language sql stable security invoker set search_path = pg_catalog as $$
  select case when exists (
    select from jsonb_array_elements(garage_board.mechanic_week_visits(p_start)) v
    where v->>'id'=p_order_id::text and v @> '{"custom":false,"can_work":true}'
  ) then (
    select coalesce(jsonb_agg(o), '[]'::jsonb) from jsonb_array_elements(public.garage_list_orders()) o
    where o->>'id'=p_order_id::text and o->>'alfort_sheet_history' is distinct from 'true'
      and o->>'status'='published' and coalesce(o#>>'{vehicle_workflow,state}', 'available') in ('available','active')
  ) else '[]'::jsonb end
$$;

-- Bind the caller to the profile that started the request. A delayed request
-- from another tab or device cannot overwrite a newer choice.
create function public.garage_save_mechanic_calendar(
  p_mechanic_id uuid, p_layout text, p_expected_version integer
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog as $$
declare saved integer;
begin
  if p_mechanic_id is distinct from auth.uid() or not exists (
    select from public.profiles where id = auth.uid() and active and role = 'mechanic'
  ) then
    raise exception using errcode = '42501', message = 'Active mechanic required.';
  end if;
  if p_layout is null or p_layout not in ('rows','columns') or p_expected_version is null or p_expected_version < 0 then
    raise exception using errcode = '22023', message = 'Invalid calendar preference.';
  end if;
  if p_expected_version = 0 then
    insert into garage_board.mechanic_calendar_preferences(mechanic_id,layout)
      values (p_mechanic_id,p_layout)
      on conflict (mechanic_id) do nothing returning version into saved;
  else
    update garage_board.mechanic_calendar_preferences
      set layout = p_layout, version = version + 1
      where mechanic_id = p_mechanic_id and version = p_expected_version
      returning version into saved;
  end if;
  if saved is null then
    raise exception using errcode = '40001', message = 'Calendar preference changed.';
  end if;
  return jsonb_build_object('layout',p_layout,'version',saved);
end $$;

revoke all on function garage_board.mechanic_week_visits(date), public.garage_mechanic_week(date), public.garage_mechanic_week_order(date,uuid),
  public.garage_save_mechanic_calendar(uuid,text,integer) from public, anon, authenticated, service_role;
grant execute on function garage_board.mechanic_week_visits(date), public.garage_mechanic_week(date), public.garage_mechanic_week_order(date,uuid),
  public.garage_save_mechanic_calendar(uuid,text,integer) to authenticated;
insert into public.garage_schema_migrations(version) values ('20261222034541');
notify pgrst, 'reload schema';
commit;
