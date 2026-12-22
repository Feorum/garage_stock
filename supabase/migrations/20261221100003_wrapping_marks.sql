begin;

-- A mark belongs to a particular commercial task, never to its position or its name.
-- The two OPS rows are retained for older handoffs, team membership and ALFORT.
create table garage_board.wrapping_marks (
  task_id uuid not null references public.garage_order_tasks(id) on delete cascade,
  stage text not null check (stage in ('prep','heat')),
  mechanic_id uuid not null references public.profiles(id),
  confirmed_at timestamptz,
  removable boolean not null,
  primary key (task_id, stage, mechanic_id)
);
create index wrapping_marks_by_mechanic on garage_board.wrapping_marks(mechanic_id, task_id);
create table garage_board.wrapping_events (
  id bigint generated always as identity primary key,
  task_id uuid not null references public.garage_order_tasks(id) on delete cascade,
  stage text not null check (stage in ('prep','heat')),
  mechanic_id uuid not null references public.profiles(id),
  checked boolean not null,
  occurred_at timestamptz not null
);
create index wrapping_events_by_task on garage_board.wrapping_events(task_id, mechanic_id, occurred_at);
create table garage_board.wrapping_transition (
  order_id uuid primary key references public.garage_orders(id) on delete cascade,
  task_ids uuid[] not null,
  needs_review boolean not null
);
alter table garage_board.wrapping_marks enable row level security;
alter table garage_board.wrapping_events enable row level security;
alter table garage_board.wrapping_transition enable row level security;
revoke all on garage_board.wrapping_marks, garage_board.wrapping_events, garage_board.wrapping_transition
  from public, anon, authenticated, service_role;
revoke all on sequence garage_board.wrapping_events_id_seq from public, anon, authenticated, service_role;

-- Capture an open visit only once. There is deliberately no dynamic "all future
-- tasks" membership. Manual role inputs predate OPS and have no check timestamp.
create function garage_board.import_wrapping_marks(p_order_id uuid)
returns void language plpgsql set search_path=pg_catalog as $$
declare
  scope uuid[]; tracked boolean; prep uuid[]; heat uuid[]; ambiguous boolean;
begin
  perform from public.garage_orders where id=p_order_id and status='published' and deleted_at is null for update;
  if not found or exists(select from garage_board.wrapping_transition where order_id=p_order_id) then return; end if;
  select array(select id from public.garage_order_tasks where order_id=p_order_id
    and status<>'cancelled' and work_code ~ '^W(0[1-9]|1[0-8])$' order by id) into scope;
  tracked:=garage_payroll.has_confirmed_wrapping_steps(p_order_id);
  if not tracked then
    select prep_ids,heat_ids into prep,heat from garage_payroll.revisions
      where order_id=p_order_id order by version desc limit 1;
  end if;
  ambiguous:=cardinality(scope)=0 or exists(
    select from public.garage_order_tasks t where t.order_id=p_order_id
      and t.work_code in ('OPS_PREP','OPS_HEAT') and t.status='completed'
      and not exists(select from public.garage_task_participants m where m.task_id=t.id
        and m.status='confirmed' and m.departed_at is null)
  ) or exists(
    select from unnest(prep||heat) helper(id) where not exists(
      select from public.profiles where id=helper.id and role='mechanic')
  );
  insert into garage_board.wrapping_transition values(p_order_id,scope,ambiguous);
  if ambiguous then return; end if;

  with actors as (
    select case t.work_code when 'OPS_PREP' then 'prep' else 'heat' end as stage,
      m.mechanic_id, m.confirmed_at, m.confirmation_origin='mechanic' and
        garage_board.inline_credit(t.id,m.mechanic_id,m.confirmed_at) as removable
    from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
    where t.order_id=p_order_id and t.status<>'cancelled' and t.work_code in ('OPS_PREP','OPS_HEAT')
      and m.status='confirmed' and m.departed_at is null
    union all select 'prep',unnest(prep),null::timestamptz,false
    union all select 'heat',unnest(heat),null::timestamptz,false
  )
  insert into garage_board.wrapping_marks(task_id,stage,mechanic_id,confirmed_at,removable)
    select task.id,a.stage,a.mechanic_id,a.confirmed_at,a.removable
    from unnest(scope) task(id) cross join actors a
    on conflict do nothing;
end $$;
revoke all on function garage_board.import_wrapping_marks(uuid) from public,anon,authenticated,service_role;

-- Prevent overlapping writes while the one-time snapshot is being taken.
lock table public.garage_orders in share row exclusive mode;
select garage_board.import_wrapping_marks(o.id)
from public.garage_orders o where o.status='published' and o.deleted_at is null and (
  exists(select from public.garage_order_tasks t where t.order_id=o.id and t.work_code in ('OPS_PREP','OPS_HEAT')
    and (t.status='completed' or (t.status<>'cancelled' and exists(
      select from public.garage_task_participants m where m.task_id=t.id
        and m.status='confirmed' and m.departed_at is null))))
  or exists(select from garage_payroll.revisions r where r.order_id=o.id and cardinality(r.prep_ids||r.heat_ids)>0)
) order by o.id;

-- Keep the source timestamps when they exist. A manual role assignment is not a recorded mechanic action.
insert into garage_board.wrapping_events(task_id,stage,mechanic_id,checked,occurred_at)
select task_id,stage,mechanic_id,true,confirmed_at from garage_board.wrapping_marks where confirmed_at is not null;

create function garage_board.record_wrapping_event() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='INSERT' then
    if new.confirmed_at is null then return null; end if;
    insert into garage_board.wrapping_events(task_id,stage,mechanic_id,checked,occurred_at)
      values(new.task_id,new.stage,new.mechanic_id,true,new.confirmed_at);
  elsif exists(select from public.garage_order_tasks where id=old.task_id) then
    insert into garage_board.wrapping_events(task_id,stage,mechanic_id,checked,occurred_at)
      values(old.task_id,old.stage,old.mechanic_id,false,clock_timestamp());
  end if;
  return null;
end $$;
revoke all on function garage_board.record_wrapping_event() from public,anon,authenticated,service_role;
create trigger record_wrapping_event after insert or delete on garage_board.wrapping_marks
  for each row execute function garage_board.record_wrapping_event();

-- Only the compatibility task for the caller's own stage becomes available.
-- The new RPC checks each actual wrapping assignment before creating a mark.
create or replace function public.garage_can_view_task(p_task_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select exists(
    select from public.garage_order_tasks t join public.garage_orders o on o.id=t.order_id
      join public.profiles p on p.id=auth.uid()
    where t.id=p_task_id and o.deleted_at is null and p.active and (
      p.role='admin' or public.garage_team_member(p_task_id)
      or (p.role='mechanic' and o.status='published' and (
        o.source='manager' or (t.work_code in ('OPS_PREP','OPS_HEAT') and exists(
          select from garage_board.wrapping_marks m join public.garage_order_tasks w on w.id=m.task_id
          where w.order_id=t.order_id and w.status<>'cancelled' and m.mechanic_id=p.id
            and m.stage=case t.work_code when 'OPS_PREP' then 'prep' else 'heat' end))))));
$$;

-- Older clients can still check an aggregate OPS task. Translate their first
-- confirmation under the same visit lock, only for the actor's visible scope.
-- Explicit per-task writes already have authoritative marks when this fires.
create function garage_board.sync_legacy_stage_credit() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare
  member public.garage_task_participants%rowtype;
  parent uuid; kind text; was_checked boolean; is_checked boolean;
begin
  was_checked:=tg_op<>'INSERT' and old.status='confirmed' and old.departed_at is null;
  is_checked:=tg_op<>'DELETE' and new.status='confirmed' and new.departed_at is null;
  if was_checked=is_checked then return null; end if;
  if is_checked then member:=new; else member:=old; end if;
  select t.order_id,case t.work_code when 'OPS_PREP' then 'prep' else 'heat' end into parent,kind
    from public.garage_order_tasks t join public.garage_orders o on o.id=t.order_id
    where t.id=member.task_id and t.work_code in ('OPS_PREP','OPS_HEAT')
      and t.status<>'cancelled' and o.status='published' and o.deleted_at is null;
  if not found then return null; end if;
  if not is_checked then
    if public.garage_is_owner() then return null; end if;
    if member.mechanic_id<>auth.uid() or exists(
      select from garage_board.wrapping_marks m join public.garage_order_tasks t on t.id=m.task_id
      where t.order_id=parent and m.stage=kind and m.mechanic_id=member.mechanic_id
        and (not m.removable or not public.garage_can_view_task(t.id))) then
      raise exception using errcode='42501',message='Stage participation is locked.';
    end if;
    delete from garage_board.wrapping_marks m using public.garage_order_tasks t
      where m.task_id=t.id and t.order_id=parent and m.stage=kind and m.mechanic_id=member.mechanic_id;
    return null;
  end if;
  if exists(select from garage_board.wrapping_marks m join public.garage_order_tasks t on t.id=m.task_id
    where t.order_id=parent and m.stage=kind and m.mechanic_id=member.mechanic_id) then return null; end if;
  if exists(select from garage_board.wrapping_transition where order_id=parent and needs_review) then
    raise exception using errcode='40001',message='Review the prior stage assignments.';
  end if;
  insert into garage_board.wrapping_marks(task_id,stage,mechanic_id,confirmed_at,removable)
    select t.id,kind,member.mechanic_id,member.confirmed_at,
      member.confirmation_origin='mechanic' and garage_board.inline_credit(member.task_id,member.mechanic_id,member.confirmed_at)
    from public.garage_order_tasks t
    where t.order_id=parent and t.work_code ~ '^W(0[1-9]|1[0-8])$' and t.status<>'cancelled'
      and public.garage_can_view_task(t.id);
  if not found then raise exception using errcode='42501',message='No available wrapping work.'; end if;
  return null;
end $$;
revoke all on function garage_board.sync_legacy_stage_credit() from public,anon,authenticated,service_role;
create trigger sync_legacy_stage_credit after insert or update of status,departed_at or delete
 on public.garage_task_participants for each row execute function garage_board.sync_legacy_stage_credit();

-- A team confirmation made through the older roster flow is locked. Its inline
-- counterpart has a matching event which is written after the participant row.
create function garage_board.allow_inline_stage() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare parent uuid; kind text;
begin
  select order_id,case work_code when 'OPS_PREP' then 'prep' else 'heat' end into parent,kind
    from public.garage_order_tasks where id=new.task_id and work_code in ('OPS_PREP','OPS_HEAT');
  if found then
    update garage_board.wrapping_marks m set removable=true
    from public.garage_order_tasks t join public.garage_task_events e on e.id=new.event_id
    where t.id=m.task_id and t.order_id=parent and m.stage=kind
      and m.mechanic_id=new.subject_mechanic_id and m.confirmed_at=e.created_at;
  end if;
  return null;
end $$;
revoke all on function garage_board.allow_inline_stage() from public,anon,authenticated,service_role;
create trigger allow_inline_stage after insert on public.garage_team_changes
  for each row when (new.action='check_work') execute function garage_board.allow_inline_stage();

create function public.garage_set_wrapping_stage(p_order_id uuid, p_stage text, p_task_id uuid,
  p_checked boolean, p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor uuid:=public.garage_lock_actor();
  payload jsonb:=jsonb_build_object('operation','wrapping_stage','order_id',p_order_id,
    'stage',p_stage,'task_id',p_task_id,'checked',p_checked);
  receipt jsonb; eligible uuid[]; parent_version integer; changed integer;
  code text; aggregate_task public.garage_order_tasks%rowtype;
  contributor boolean; projected boolean;
begin
  if public.garage_is_owner() then
    raise exception using errcode='42501',message='Only mechanics can mark their own stages.';
  end if;
  if p_stage is null or p_stage not in ('prep','heat') or p_checked is null then
    raise exception using errcode='22023',message='Choose a stage and an explicit action.';
  end if;
  receipt:=public.garage_begin_request(p_request_id,payload);
  if receipt is not null then return receipt; end if;
  select version into parent_version from public.garage_orders
    where id=p_order_id and public.garage_can_view_order(id) for update;
  if not found or not public.garage_can_view_order(p_order_id) then
    raise exception using errcode='42501',message='Visit unavailable.';
  end if;
  if not garage_board.work_open(p_order_id) or exists(
    select from garage_board.wrapping_transition where order_id=p_order_id and needs_review
  ) then raise exception using errcode='40001',message='The order is no longer available for stage changes.'; end if;
  perform garage_board.require_current_visit(p_order_id);
  perform garage_board.alfort_progress_require_idle(p_order_id);
  select array(select t.id from public.garage_order_tasks t
    where t.order_id=p_order_id and t.status<>'cancelled' and t.work_code ~ '^W(0[1-9]|1[0-8])$'
      and (p_task_id is null or t.id=p_task_id) and public.garage_can_view_task(t.id)
    order by t.id for update) into eligible;
  if cardinality(eligible)=0 then
    raise exception using errcode='42501',message='No available wrapping work.';
  end if;
  code:=case p_stage when 'prep' then 'OPS_PREP' else 'OPS_HEAT' end;
  select * into aggregate_task from public.garage_order_tasks
    where order_id=p_order_id and work_code=code and status<>'cancelled' for update;
  if p_checked then
    insert into garage_board.wrapping_marks(task_id,stage,mechanic_id,confirmed_at,removable)
    select id,p_stage,actor,statement_timestamp(),true from unnest(eligible) id on conflict do nothing;
  else
    delete from garage_board.wrapping_marks m where m.task_id=any(eligible)
      and m.stage=p_stage and m.mechanic_id=actor and m.removable;
  end if;
  get diagnostics changed=row_count;
  if changed>0 then
    select exists(select from garage_board.wrapping_marks m join public.garage_order_tasks t on m.task_id=t.id
      where t.order_id=p_order_id and t.status<>'cancelled' and m.stage=p_stage and m.mechanic_id=actor)
      into contributor;
    if aggregate_task.id is null and contributor then
      -- Orders with legacy manual roles can predate the aggregate rows.
      insert into public.garage_order_tasks(order_id,work_code,work_name)
        select p_order_id,w.code,w.name from public.garage_works w where w.code=code
        returning * into strict aggregate_task;
      insert into public.garage_task_events(order_id,task_id,actor_id,action)
        values(p_order_id,aggregate_task.id,actor,'created');
    end if;
    select exists(select from public.garage_task_participants m where m.task_id=aggregate_task.id
      and m.mechanic_id=actor and m.departed_at is null and m.status='confirmed') into projected;
    if contributor and not projected then
      perform garage_board.check_work(aggregate_task.id,gen_random_uuid());
    elsif projected and not contributor then
      perform garage_board.uncheck_work(aggregate_task.id,aggregate_task.version,gen_random_uuid());
    else
      -- A partial change must also invalidate open handoff and review snapshots.
      update public.garage_orders set version=version+1 where id=p_order_id;
    end if;
    select version into parent_version from public.garage_orders where id=p_order_id;
  end if;
  return public.garage_finish_request(p_request_id,payload,jsonb_build_object(
    'order_id',p_order_id,'version',parent_version,'stage',p_stage,'checked',p_checked));
end $$;
revoke all on function public.garage_set_wrapping_stage(uuid,text,uuid,boolean,uuid) from public,anon,authenticated,service_role;
grant execute on function public.garage_set_wrapping_stage(uuid,text,uuid,boolean,uuid) to authenticated;

-- Unstarted film with recorded work is no longer an empty, replaceable task.
create function garage_board.protect_wrapping_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from garage_board.wrapping_marks where task_id=old.id)
    and (new.work_code<>old.work_code or new.status='cancelled' or new.order_id<>old.order_id) then
    if new.status='cancelled' and exists(
      select from public.garage_task_events where task_id=old.id and action='cancel'
        and note is distinct from 'Replaced or removed by the Owner.' and created_at>=transaction_timestamp()
    ) then return new; end if;
    raise exception using errcode='40001',message='The wrapping task already has stage contributors.';
  end if;
  return new;
end $$;
revoke all on function garage_board.protect_wrapping_work() from public,anon,authenticated,service_role;
create trigger protect_wrapping_work before update of status,work_code,order_id on public.garage_order_tasks
  for each row when (old.work_code ~ '^W(0[1-9]|1[0-8])$' and old.status<>'cancelled')
  execute function garage_board.protect_wrapping_work();

-- Apply this helper only to an already-authorized task. An auxiliary-only
-- history entry contains just that actor's participation and the service label.
create function garage_board.stage_view(p_task_id uuid,p_editable boolean,p_personal boolean) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select jsonb_object_agg(k.stage,jsonb_build_object(
    'participants',coalesce(v.people,'[]'::jsonb),
    'can_check_work',p_editable and v.own is not true,
    'can_uncheck_work',p_editable and v.reversible is true))
  from (values('prep'),('heat')) k(stage) cross join lateral (
    select jsonb_agg(jsonb_build_object('mechanic_id',m.mechanic_id,'name',p.name,'status','confirmed',
        'confirmed_at',m.confirmed_at,'color',garage_board.mechanic_color(m.mechanic_id))
      order by m.confirmed_at,m.mechanic_id) as people,
      bool_or(m.mechanic_id=auth.uid()) as own,
      bool_or(m.mechanic_id=auth.uid() and m.removable) as reversible
    from garage_board.wrapping_marks m join public.profiles p on p.id=m.mechanic_id
    where m.task_id=p_task_id and m.stage=k.stage and (not p_personal or exists(
      select from garage_board.wrapping_marks own where own.task_id=p_task_id
        and own.stage=k.stage and own.mechanic_id=auth.uid()))
  ) v
$$;

create function garage_board.visit_stage_tasks(p_order_id uuid,p_tasks jsonb,p_editable boolean) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with visible as materialized (
    select v.item,(v.item->>'id')::uuid as id, v.pos from jsonb_array_elements(p_tasks) with ordinality v(item,pos)
  ), cards as (
    select case when item->>'work_code' ~ '^W(0[1-9]|1[0-8])$' and item->>'status'<>'cancelled'
      then item||jsonb_build_object('stages',garage_board.stage_view(id,p_editable,false))
      else item end as body, pos, id
    from visible
    union all
    select jsonb_build_object('id',t.id,'work_code',t.work_code,'work_name',t.work_name,
      'status',t.status,'version',t.version,'can_check_work',false,'can_uncheck_work',false,
      'participants','[]'::jsonb,'stages',garage_board.stage_view(t.id,false,true)),null,t.id
    from public.garage_order_tasks t
    where t.order_id=p_order_id and t.status<>'cancelled'
      and not exists(select from visible v where v.id=t.id)
      and exists(select from garage_board.wrapping_marks m where m.task_id=t.id and m.mechanic_id=auth.uid())
  )
  select coalesce(jsonb_agg(body order by pos nulls last,id),'[]'::jsonb) from cards
$$;

alter function public.garage_list_orders() rename to orders_before_wrapping_marks;
alter function public.orders_before_wrapping_marks() set schema garage_board;
revoke all on function garage_board.orders_before_wrapping_marks(),garage_board.stage_view(uuid,boolean,boolean),
  garage_board.visit_stage_tasks(uuid,jsonb,boolean) from public,anon,authenticated,service_role;

create function public.garage_list_orders() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  with listed as materialized (
    select item,pos,(item->>'id')::uuid as id
    from jsonb_array_elements(garage_board.orders_before_wrapping_marks()) with ordinality v(item,pos)
  ), sheet_visits as (
    select m.row_id,m.visit_key,m.source_id,m.raw,
      count(*) over(partition by m.source_id,m.visit_key) as copies
    from garage_board.alfort_cutovers c join garage_board.alfort_mirror_rows m on m.source_id=c.source_id
    where c.reverted_at is null and m.visit_key is not null
  ), visible as materialized (
    select v.item,v.pos,v.id,
      case when (v.item->>'alfort_source_ambiguous')::boolean is not true
        and (v.item->>'alfort_sheet_history' is distinct from 'true' or s.copies=1)
        then garage_board.alfort_mirror_vin(v.item->>'vin') end as vin,
      case when s.copies=1 then garage_board.hide_order_references(
        garage_board.alfort_operational_source(garage_board.alfort_strip_report(s.source_id,s.raw)))
      end as source
    from listed v left join sheet_visits s on v.item->>'alfort_sheet_history'='true'
      and s.row_id=v.id and s.visit_key=(v.item->>'planned_date')||'|'||(v.item->>'vin')
  ), grouped as (
    select vin,array_agg(id order by pos) ids from visible where vin is not null group by vin having count(*)>1
  ), viewer as (select public.garage_is_owner() as owner)
  select coalesce(jsonb_agg(v.item||case
    when v.item->>'alfort_sheet_history'='true' then jsonb_build_object(
      'alfort_source_ambiguous',v.source is null,'alfort_source',v.source,
      'colour',v.source->>'colour','manager_comment',v.source->>'notes')
    else jsonb_build_object('tasks',garage_board.visit_stage_tasks(v.id,v.item->'tasks',
      not a.owner and x.needs_review is not true and v.item->>'status'='published'
      and coalesce(v.item#>>'{vehicle_workflow,state}','available') in ('available','active')))
    end || case when a.owner then jsonb_build_object('wrapping_needs_review',x.needs_review is true)
      when g.ids is not null then jsonb_build_object('related_visit_ids',array_remove(g.ids,v.id))
      else '{}'::jsonb end order by v.pos),'[]'::jsonb)
  from visible v cross join viewer a left join grouped g on g.vin=v.vin
    left join garage_board.wrapping_transition x on x.order_id=v.id
$$;

-- Preserve the existing authorized handoff timeline. Add only the current
-- mechanic's own actions, scoped to this visit, including withdrawn marks.
create or replace function public.garage_order_timeline(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb:=garage_board.order_timeline(p_order_id); history jsonb;
begin
  if public.garage_is_owner() then return result; end if;
  select jsonb_agg(jsonb_build_object('action',e.action,'work_name',e.work_name,'stage',e.stage,
    'created_at',e.occurred_at) order by e.occurred_at,e.task_id) into history
  from (
    select case when w.checked then 'check' else 'uncheck' end as action,
      t.work_name,w.stage,w.occurred_at,w.task_id
    from garage_board.wrapping_events w join public.garage_order_tasks t on t.id=w.task_id
    where t.order_id=p_order_id and w.mechanic_id=auth.uid()
    union all
    select case when e.action='uncheck_work' then 'uncheck' else 'check' end,
      t.work_name,null,e.created_at,t.id
    from public.garage_task_events e join public.garage_order_tasks t on t.id=e.task_id
    where e.order_id=p_order_id and t.order_id=p_order_id and t.work_code not in ('OPS_PREP','OPS_HEAT')
      and e.actor_id=auth.uid() and e.action in ('check_work','uncheck_work','confirm')
  ) e;
  return result||case when history is null then '{}'::jsonb else jsonb_build_object('work_events',history) end;
end $$;
revoke all on function public.garage_list_orders(),public.garage_order_timeline(uuid) from public,anon,authenticated,service_role;
grant execute on function public.garage_list_orders(),public.garage_order_timeline(uuid) to authenticated;

insert into public.garage_schema_migrations(version) values('20261221100003');
notify pgrst,'reload schema';
commit;
