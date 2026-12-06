begin;

-- Keep these internal codes outside the selectable service catalogue.
insert into public.garage_works(code,name,sort,active) values
  ('OPS_PREP','Подготовка',-2,false),
  ('OPS_HEAT','Загрев',-1,false);

create unique index garage_wrapping_operations_once on public.garage_order_tasks(order_id,work_code)
  where status<>'cancelled' and work_code in ('OPS_PREP','OPS_HEAT');

create or replace function garage_payroll.has_wrapping(p_order_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists (select from public.garage_order_tasks
    where order_id=p_order_id and status<>'cancelled' and work_code ~ '^W(0[1-9]|1[0-8])$')
$$;

-- The parent lock is already held in the normal create, edit and intake paths.
-- Unstarted stages can be retired when the last wrapping service is removed.
create function garage_board.sync_wrapping_operations(p_order_id uuid) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare parent public.garage_orders%rowtype; owner_assignee uuid;
begin
  select * into parent from public.garage_orders where id=p_order_id for update;
  if not found or parent.status<>'published' or parent.deleted_at is not null then return; end if;
  if garage_payroll.has_wrapping(p_order_id) then
    -- Preserve manually settled role inputs for visits that predate tracked stages.
    if exists (select from garage_payroll.revisions where order_id=p_order_id
      and cardinality(prep_ids||heat_ids)>0)
      and not exists(select from public.garage_order_tasks where order_id=p_order_id
        and work_code in ('OPS_PREP','OPS_HEAT')) then return; end if;
    if parent.source='owner' then
      select t.assigned_to into owner_assignee from public.garage_order_tasks t
        join public.profiles p on p.id=t.assigned_to and p.active and p.role='mechanic'
        where t.order_id=p_order_id and t.status<>'cancelled' and t.work_code ~ '^W(0[1-9]|1[0-8])$'
        order by t.created_at,t.id limit 1;
    end if;
    with created as (
      insert into public.garage_order_tasks(order_id,work_code,work_name,assigned_to,created_at)
      select p_order_id,w.code,w.name,owner_assignee,clock_timestamp()
        from public.garage_works w where w.code in ('OPS_PREP','OPS_HEAT') order by w.sort
      on conflict (order_id,work_code) where status<>'cancelled' and work_code in ('OPS_PREP','OPS_HEAT') do nothing
      returning id
    )
    insert into public.garage_task_events(order_id,task_id,actor_id,action)
      select p_order_id,id,coalesce(auth.uid(),parent.created_by),'created' from created;
  else
    with retired as (
      update public.garage_order_tasks set status='cancelled',version=version+1
        where order_id=p_order_id and work_code in ('OPS_PREP','OPS_HEAT') and status='pending'
        returning id
    )
    insert into public.garage_task_events(order_id,task_id,actor_id,action)
      select p_order_id,id,coalesce(auth.uid(),parent.created_by),'cancel' from retired;
  end if;
end $$;

create function garage_board.add_wrapping_operations() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform garage_board.sync_wrapping_operations(new.order_id);
  return new;
end $$;

create trigger garage_add_wrapping_operations after insert on public.garage_order_tasks
  for each row when (new.work_code ~ '^W(0[1-9]|1[0-8])$')
  execute function garage_board.add_wrapping_operations();

-- Use the regular completion and participant history without a separate pay item.
create or replace function garage_pay.enqueue_completion() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if new.work_code not in ('OPS_PREP','OPS_HEAT') then
    insert into garage_pay.items(task_id) values(new.task_id) on conflict (task_id) do nothing;
  end if;
  return new;
end $$;

-- Existing owner price APIs and acts retain their financial service lists.

create or replace function garage_pay.catalogue_financials(p_order_id uuid) returns jsonb
language plpgsql security definer stable set search_path = pg_catalog, public as $$
declare task_values jsonb; missing boolean; net numeric; vat numeric; gross numeric;
begin
  perform public.garage_require_actor();
  if not public.is_admin() then raise exception using errcode = '42501', message = 'Only the Owner can access financial information.'; end if;
  if not exists (select 1 from public.garage_orders where id = p_order_id) then raise exception 'This order is unavailable.'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('task_id',t.id,'status',f.pricing_status,'net_amount',f.net_amount,
      'vat_amount',f.vat_amount,'gross_amount',f.gross_amount) order by t.created_at,t.id), '[]'::jsonb),
    coalesce(bool_or(f.pricing_status <> 'priced' or f.task_id is null),false),
    coalesce(sum(f.net_amount),0),coalesce(sum(f.vat_amount),0),coalesce(sum(f.gross_amount),0)
  into task_values, missing, net, vat, gross from public.garage_order_tasks t
    left join public.garage_task_financials f on f.task_id = t.id
    where t.order_id = p_order_id and t.status <> 'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT');
  return jsonb_build_object('currency','BYN','status',case when missing then 'needs_pricing' else 'priced' end,
    'net_amount',case when missing then null else net end,'vat_amount',case when missing then null else vat end,
    'gross_amount',case when missing then null else gross end,'tasks',task_values);
end $$;

create or replace function garage_pay.commercial_lines(p_order_id uuid)
returns table(task_id uuid,catalogue_kopeks bigint,customer_kopeks bigint,basis_kopeks bigint,internal_price_kopeks bigint)
language sql stable set search_path=pg_catalog as $$
  with prices as (
    select t.id,t.created_at,(f.net_amount*100)::bigint as catalogue,
      coalesce(r.override_kopeks,(f.net_amount*100)::bigint) as listed,c.basis,c.agreed_total_kopeks as agreed
    from public.garage_order_tasks t join garage_pay.commercial_terms c on c.order_id=t.order_id
    left join public.garage_task_financials f on f.task_id=t.id
    left join lateral (select override_kopeks from garage_pay.task_pricing_revisions where task_id=t.id order by version desc limit 1) r on true
    where t.order_id=p_order_id and t.status<>'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT')
  ), weights as (
    select *,sum(listed) over() as denominator,count(*) over()=count(listed) over() as known from prices
  ), portions as (
    select *,case when agreed is null then listed when agreed=0 then 0
      when known then div(agreed::numeric*listed,nullif(denominator,0))::bigint end as whole,
      mod(agreed::numeric*listed,nullif(denominator,0)) as remainder from weights
  ), customers as (
    select *,case when agreed is null then listed else whole+
      (row_number() over(order by remainder desc nulls last,created_at,id)<=agreed-sum(whole) over())::int end as customer from portions
  ), basis_values as (
    select *,case when basis='catalogue' then catalogue else customer end as chosen from customers
  ), budgets as (
    select *,div(chosen::numeric*4,5)::bigint as whole_budget,mod(chosen::numeric*4,5) as fraction from basis_values
  )
  select id,catalogue,customer,chosen,whole_budget+
    (row_number() over(order by fraction desc nulls last,created_at,id)<=round(sum(chosen) over()*0.8)-sum(whole_budget) over())::int
  from budgets order by created_at,id
$$;

create or replace function garage_pay.save_order_with_gift(
  p_mode text,p_id uuid,p_expected_version integer,p_order jsonb,p_tasks jsonb,
  p_gift_expected_version integer,p_request_id uuid
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  rule garage_pay.gift_offer%rowtype;
  result jsonb;
  payload jsonb;
  gift_task uuid;
  gift_private jsonb;
  visit uuid;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  payload:=jsonb_build_object('op','save_order_with_gift','mode',p_mode,'id',p_id,'version',p_expected_version,
    'order',p_order,'tasks',p_tasks,'price_version',p_gift_expected_version);
  result:=public.garage_begin_request(p_request_id,payload);
  if result is not null then return result; end if;
  select * into rule from garage_pay.gift_offer where singleton for share;
  if not found then raise exception 'The offer is unavailable.'; end if;
  if p_gift_expected_version is null or p_gift_expected_version<0 then raise exception 'Invalid price version.'; end if;
  result:=public.garage_save_team_order(p_mode,p_id,p_expected_version,p_order,p_tasks,gen_random_uuid());
  visit:=(result->>'order_id')::uuid;
  select t.id into strict gift_task from public.garage_order_tasks t where t.order_id=visit
    and t.status<>'cancelled' and t.work_code=rule.gift_work_code for update;
  if (select count(distinct t.work_code) from public.garage_order_tasks t where t.order_id=visit
      and t.status<>'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT',rule.gift_work_code))<rule.qualifying_count then
    raise exception using errcode='22023',message='The visit does not qualify for the offer.';
  end if;
  gift_private:=garage_pay.price_fields(gift_task,null);
  if (gift_private->>'private_version')::integer<>p_gift_expected_version then
    raise exception using errcode='40001',message='The price changed. Reload the order.';
  end if;
  if (gift_private->>'override_kopeks')::bigint is distinct from 0 then
    perform public.garage_save_task_pricing(gift_task,p_gift_expected_version,0,gift_private->>'private_comment',gen_random_uuid());
  end if;
  return public.garage_finish_request(p_request_id,payload,result);
end $$;

-- Scope edits leave automatically managed work in the operational checklist.

create or replace function public.garage_edit_order(p_order_id uuid,p_expected_version integer,p_order jsonb,p_tasks jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
<<edit_order>>
declare
  actor uuid; payload jsonb; cached jsonb; parent public.garage_orders%rowtype; item jsonb;
  old_task public.garage_order_tasks%rowtype; new_id uuid; keep_ids uuid[]:=array[]::uuid[];
  retain boolean; options jsonb; assignee uuid; source_id uuid; original_key text; canonical_key text;
begin
  actor:=public.garage_require_actor();
  if not public.is_admin() then raise exception using errcode='42501',message='Only the Owner can edit orders.'; end if;
  -- Source before actor before order matches the registered-source ingestion path.
  perform 1 from public.garage_sheet_sources s where s.id in(
    select so.source_id from public.garage_sheet_orders so where so.order_id=p_order_id
    union select i.source_id from public.garage_manager_intake i where i.order_id=p_order_id) order by s.id for update;
  actor:=public.garage_lock_actor();
  payload:=jsonb_build_object('operation','edit_order','order_id',p_order_id,'expected',p_expected_version,'order',p_order,'tasks',p_tasks);
  cached:=public.garage_begin_request(p_request_id,payload);if cached is not null then return cached;end if;
  select * into parent from public.garage_orders where id=p_order_id for update;
  if not found then raise exception 'Order unavailable.'; end if;
  if parent.status<>'published' or parent.version is distinct from p_expected_version then
    raise exception using errcode='40001',message='The order changed. Refresh before editing.';
  end if;
  perform 1 from public.garage_order_tasks where order_id=p_order_id order by id for update;
  perform public.garage_validate_edit_fields(p_order);
  perform public.garage_validate_edit_tasks(p_order->>'vehicle_group_code',p_tasks,parent.source);
  canonical_key:=case when upper(btrim(coalesce(p_order->>'vin',''))) ~ '^[A-HJ-NPR-Z0-9]{17}$' and nullif(p_order->>'planned_date','') is not null
    then (p_order->>'planned_date')||'|'||upper(btrim(p_order->>'vin')) else null end;
  if canonical_key is not null and (
    exists(select 1 from public.garage_sheet_orders other_link join public.garage_orders other_order on other_order.id=other_link.order_id
      where other_link.order_id<>p_order_id and other_link.source_id in (
        select so.source_id from public.garage_sheet_orders so where so.order_id=p_order_id
        union select i.source_id from public.garage_manager_intake i where i.order_id=p_order_id)
      and other_order.planned_date=nullif(p_order->>'planned_date','')::date and upper(btrim(other_order.vin))=upper(btrim(p_order->>'vin')))
    or exists(select 1 from public.garage_manager_intake i where i.owner_managed and i.order_id is distinct from p_order_id
      and canonical_key in(i.original_source_key,i.owner_canonical_key) and i.source_id in(
        select so.source_id from public.garage_sheet_orders so where so.order_id=p_order_id
        union select own_intake.source_id from public.garage_manager_intake own_intake where own_intake.order_id=p_order_id))) then
    raise exception using errcode='40001',message='This source visit already belongs to another order.';
  end if;
  if public.garage_private_note(p_order->>'instructions') or exists(select 1 from jsonb_array_elements(p_tasks) t
    where public.garage_private_note(t->>'instructions')) then raise exception 'Keep commercial notes in Owner-only information.'; end if;
  if exists(select 1 from public.garage_order_tasks where order_id=p_order_id and status in ('in_progress','blocked','completed'))
    and parent.vehicle_group_code is distinct from p_order->>'vehicle_group_code' then
    raise exception 'The vehicle group cannot change after work has started.';
  end if;
  for item in select value from jsonb_array_elements(p_tasks) loop
    if nullif(item->>'id','') is not null then
      select * into old_task from public.garage_order_tasks where id=(item->>'id')::uuid and order_id=p_order_id and status<>'cancelled';
      if not found then raise exception 'A selected task no longer belongs to this order.'; end if;
      if old_task.status<>'pending' and (old_task.work_code is distinct from item->>'work_code'
        or old_task.options is distinct from coalesce(item->'options','{}'::jsonb)
        or old_task.instructions is distinct from btrim(coalesce(item->>'instructions',''))
        or old_task.assigned_to is distinct from nullif(item->>'assigned_to','')::uuid) then
        raise exception 'Started and completed work must remain unchanged. Use task actions for reassignment.';
      end if;
      if old_task.status<>'pending' or (old_task.work_code=item->>'work_code'
        and old_task.options=coalesce(item->'options','{}'::jsonb) and parent.vehicle_group_code=p_order->>'vehicle_group_code') then
        keep_ids:=array_append(keep_ids,old_task.id);
      end if;
    end if;
  end loop;
  if exists(select 1 from public.garage_order_tasks where order_id=p_order_id and status in ('in_progress','blocked','completed')
    and work_code not in ('OPS_PREP','OPS_HEAT') and not(id=any(keep_ids))) then raise exception 'Include all started and completed tasks unchanged.'; end if;
  -- No task or financial history is deleted. Removed/replaced pending work is cancelled.
  insert into public.garage_task_events(order_id,task_id,actor_id,action,note)
    select p_order_id,id,actor,'cancel','Replaced or removed by the Owner.' from public.garage_order_tasks
    where order_id=p_order_id and status='pending' and work_code not in ('OPS_PREP','OPS_HEAT') and not(id=any(keep_ids));
  update public.garage_order_tasks set status='cancelled',version=version+1
    where order_id=p_order_id and status='pending' and work_code not in ('OPS_PREP','OPS_HEAT') and not(id=any(keep_ids));
  for item in select value from jsonb_array_elements(p_tasks) loop
    options:=coalesce(item->'options','{}'::jsonb);assignee:=nullif(item->>'assigned_to','')::uuid;
    new_id:=nullif(item->>'id','')::uuid;
    if new_id=any(keep_ids) then
      select * into old_task from public.garage_order_tasks where id=new_id;
      if old_task.status='pending' and (old_task.instructions is distinct from btrim(coalesce(item->>'instructions',''))
        or old_task.assigned_to is distinct from assignee) then
        update public.garage_order_tasks set instructions=btrim(coalesce(item->>'instructions','')),assigned_to=assignee,version=version+1 where id=new_id;
        insert into public.garage_task_events(order_id,task_id,actor_id,action,note)
          values(p_order_id,new_id,actor,'owner_task_edited','Owner changed pending task details.');
      end if;
    else
      insert into public.garage_order_tasks(order_id,work_code,work_name,options,instructions,assigned_to)
        select p_order_id,w.code,w.name,options,btrim(coalesce(item->>'instructions','')),assignee from public.garage_works w
        where w.code=item->>'work_code' returning id into new_id;
      perform public.garage_snapshot_task(new_id,p_order->>'vehicle_group_code');
      insert into public.garage_task_events(order_id,task_id,actor_id,action,note)
        values(p_order_id,new_id,actor,'created','Added by the Owner.');
    end if;
  end loop;
  update public.garage_orders set vehicle=btrim(p_order->>'vehicle'),vin=upper(btrim(coalesce(p_order->>'vin',''))),
    colour=btrim(coalesce(p_order->>'colour','')),vehicle_group_code=p_order->>'vehicle_group_code',
    manager_label=case when parent.source='manager' then btrim(coalesce(p_order->>'manager_label','')) else '' end,
    instructions=btrim(coalesce(p_order->>'instructions','')),due_date=nullif(p_order->>'due_date','')::date,
    planned_date=nullif(p_order->>'planned_date','')::date,priority=coalesce(p_order->>'priority','normal'),version=version+1
    where id=p_order_id;
  perform garage_board.sync_wrapping_operations(p_order_id);
  -- Bind not-yet-acknowledged automatic imports via their durable external ID.
  update public.garage_manager_intake i set order_id=p_order_id
    where i.order_id is null and exists(select 1 from public.garage_sheet_orders so join public.garage_sheet_pull_feeds f on f.source_id=so.source_id
      cross join lateral jsonb_each(f.state->'entries') e where so.order_id=p_order_id and so.source_id=i.source_id
      and e.value->>'external_order_id'=so.external_order_id::text and e.key=i.original_source_key);
  if exists(select 1 from public.garage_sheet_orders where order_id=p_order_id)
    and not exists(select 1 from public.garage_manager_intake where order_id=p_order_id) then
    raise exception using errcode='40001',message='Source details are still synchronizing. Refresh shortly.';
  end if;
  update public.garage_manager_intake set owner_managed=true,owner_canonical_key=canonical_key,version=version+1,updated_at=clock_timestamp()
    where order_id=p_order_id;
  insert into public.garage_task_events(order_id,actor_id,action,note) values(p_order_id,actor,'owner_edited','Owner interpreted or edited the order.');
  return public.garage_finish_request(p_request_id,payload,jsonb_build_object('order_id',p_order_id,'order_number',parent.order_number,
    'version',parent.version+1,'status','published'));
end $$;

create function garage_board.sync_wrapping_on_source_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare linked uuid;
begin
  select s.order_id into linked from public.garage_sheet_orders s
    where s.source_id=new.source_id and s.external_order_id=new.external_order_id;
  if linked is not null then perform garage_board.sync_wrapping_operations(linked); end if;
  return new;
end $$;

create trigger garage_sync_wrapping_on_source_revision after insert on public.garage_sheet_submissions
  for each row when (new.status='accepted' and new.revision>1 and new.scope_snapshot->>'action'='submit')
  execute function garage_board.sync_wrapping_on_source_revision();

create function garage_payroll.has_confirmed_wrapping_steps(p_order_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from public.garage_order_tasks where order_id=p_order_id
    and work_code in ('OPS_PREP','OPS_HEAT') and status<>'cancelled')
$$;

create function garage_payroll.wrapping_step_ids(p_order_id uuid,p_code text) returns uuid[]
language sql stable set search_path=pg_catalog as $$
  select array(select distinct m.mechanic_id
    from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
    where t.order_id=p_order_id and t.work_code=p_code and t.status='completed'
      and m.status='confirmed' and m.departed_at is null order by m.mechanic_id)
$$;

create or replace function garage_payroll.read_order(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare prior garage_payroll.revisions%rowtype; order_status text; lines jsonb; state jsonb; audit jsonb; wrapping_steps boolean; tracked_steps boolean; prep uuid[]; heat uuid[];
begin
  perform garage_payroll.require_owner();
  select status into order_status from public.garage_orders where id=p_order_id;
  if not found or order_status='cancelled' then return '{"applicable":false}'::jsonb; end if;
  if exists(select from garage_payroll.legacy_orders where id=p_order_id) then return '{"applicable":false,"historical":true}'::jsonb; end if;
  select * into prior from garage_payroll.revisions where order_id=p_order_id order by version desc limit 1;
  lines:=garage_payroll.work_lines(p_order_id,prior.frozen_lines);
  wrapping_steps:=garage_payroll.has_wrapping(p_order_id)
    or (order_status='closed' and exists (select from jsonb_array_elements(lines) l
      where (l->>'wrapping')::boolean)
      and (cardinality(prior.prep_ids)>0 or cardinality(prior.heat_ids)>0));
  tracked_steps:=garage_payroll.has_confirmed_wrapping_steps(p_order_id);
  if tracked_steps and order_status='published' then
    prep:=garage_payroll.wrapping_step_ids(p_order_id,'OPS_PREP');
    heat:=garage_payroll.wrapping_step_ids(p_order_id,'OPS_HEAT');
  elsif wrapping_steps then
    prep:=coalesce(prior.prep_ids,'{}');
    heat:=coalesce(prior.heat_ids,'{}');
  else
    prep:='{}';
    heat:='{}';
  end if;
  -- All active services count towards the order budget. Earnings accrue only
  -- on completed lines; preserve the known order budget when settling a closed visit.
  state:=garage_payroll.calculate(lines,prep,heat,
    coalesce(prior.amounts,'[]'),prior.reserve_kopeks,prior.additional_kopeks,order_status='closed',
    coalesce(case when order_status='closed' then (prior.result->>'basis_kopeks')::bigint end,
      garage_pay.internal_total_kopeks(p_order_id)));
  select coalesce(jsonb_agg(jsonb_build_object('version',r.version,'actor_name',p.name,'saved_at',r.saved_at,
      'operation',r.operation,'total_kopeks',r.result->'total_kopeks','reserve_kopeks',r.result->'reserve_kopeks',
      'additional_kopeks',r.result->'additional_kopeks','people',r.result->'people') order by r.version desc),'[]')
    into audit from garage_payroll.revisions r left join public.profiles p on p.id=r.actor_id where r.order_id=p_order_id;
  return state||jsonb_build_object('applicable',true,'historical',false,'wrapping_steps',wrapping_steps,'confirmed_wrapping_steps',tracked_steps,'version',coalesce(prior.version,0),
      'token',md5(state::text||':'||coalesce(prior.version,0)::text||':'||wrapping_steps::text||':'||tracked_steps::text),'history',audit);
end $$;

create or replace function garage_payroll.save_order(p_order_id uuid,p_expected_token text,p_prep_ids uuid[],p_heat_ids uuid[],
    p_amounts jsonb,p_reserve_kopeks bigint,p_additional_kopeks bigint,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); current_view jsonb; next_result jsonb; payload_input jsonb;
  receipt garage_payroll.revisions%rowtype; ordered_prep uuid[]; ordered_heat uuid[]; ordered_amounts jsonb;
begin
  perform garage_payroll.require_owner();
  if p_request_id is null or p_expected_token is null or p_prep_ids is null or p_heat_ids is null
     or p_reserve_kopeks not between 0 and 999999999999 or p_additional_kopeks not between 0 and 999999999999
     or jsonb_typeof(p_amounts) is distinct from 'array' then raise exception using errcode='22023',message='Invalid payroll settings.'; end if;
  if exists(select from jsonb_array_elements(p_amounts) a where jsonb_typeof(a) is distinct from 'object'
    or jsonb_typeof(a->'mechanic_id') is distinct from 'string' or a->>'mechanic_id' !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or jsonb_typeof(a->'kopeks') is distinct from 'number' or a->>'kopeks' !~ '^[0-9]{1,12}$' or a-'mechanic_id'-'kopeks'<>'{}') then
    raise exception using errcode='22023',message='Invalid payout override.';
  end if;
  select array(select distinct id from unnest(p_prep_ids) id order by id),
         array(select distinct id from unnest(p_heat_ids) id order by id),
         (select coalesce(jsonb_agg(to_jsonb(a) order by a.mechanic_id),'[]') from jsonb_to_recordset(p_amounts) a(mechanic_id uuid,kopeks bigint))
    into ordered_prep,ordered_heat,ordered_amounts;
  if cardinality(ordered_prep)<>cardinality(p_prep_ids) or cardinality(ordered_heat)<>cardinality(p_heat_ids)
    or (select count(distinct a.mechanic_id) from jsonb_to_recordset(ordered_amounts) a(mechanic_id uuid))<>jsonb_array_length(ordered_amounts) then
    raise exception using errcode='22023',message='Duplicate mechanic.';
  end if;
  payload_input:=jsonb_build_array(p_order_id,p_expected_token,ordered_prep,ordered_heat,ordered_amounts,p_reserve_kopeks,p_additional_kopeks);
  perform id from public.garage_orders where id=p_order_id for update;
  perform pg_advisory_xact_lock_shared(1863854945,1);
  perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||p_request_id::text,0));
  select * into receipt from garage_payroll.revisions where actor_id=actor and request_id=p_request_id;
  if found then
    if receipt.payload<>payload_input then raise exception using errcode='22023',message='Request ID reused with different settings.'; end if;
    return garage_payroll.read_order(p_order_id);
  end if;
  current_view:=garage_payroll.read_order(p_order_id);
  if (current_view->>'applicable')::boolean is not true then raise exception using errcode='22023',message='Payroll unavailable for this order.'; end if;
  if p_expected_token<>current_view->>'token' then raise exception using errcode='40001',message='Payroll inputs changed. Refresh the order.'; end if;
  if (current_view->>'wrapping_steps')::boolean is not true and cardinality(ordered_prep||ordered_heat)>0 then
    raise exception using errcode='22023',message='Preparation and heating apply to wrapping only.';
  end if;
  if (current_view->>'confirmed_wrapping_steps')::boolean and
     (to_jsonb(ordered_prep)<>current_view->'prep_ids' or to_jsonb(ordered_heat)<>current_view->'heat_ids') then
    raise exception using errcode='22023',message='Preparation and heating use confirmed task participants.';
  end if;
  if exists(select from unnest(ordered_prep||ordered_heat) helper(id) where not exists(select from public.profiles p
    where p.id=helper.id and p.role='mechanic' and (p.active or helper.id::text in (select jsonb_array_elements_text(current_view->'prep_ids'))
      or helper.id::text in (select jsonb_array_elements_text(current_view->'heat_ids'))))) then
    raise exception using errcode='22023',message='Unknown helper.';
  end if;
  next_result:=garage_payroll.calculate(current_view->'lines',ordered_prep,ordered_heat,ordered_amounts,
      p_reserve_kopeks,p_additional_kopeks,(current_view->>'closed')::boolean,(current_view->>'basis_kopeks')::bigint);
  if exists(select from jsonb_to_recordset(ordered_amounts) a(mechanic_id uuid) where not exists (
    select from jsonb_to_recordset(next_result->'people') p(mechanic_id uuid) where a.mechanic_id=p.mechanic_id)) then
    raise exception using errcode='22023',message='Only actual participants may receive a payout override.';
  end if;
  insert into garage_payroll.revisions(order_id,version,actor_id,operation,prep_ids,heat_ids,amounts,reserve_kopeks,
    additional_kopeks,frozen_lines,result,request_id,payload) values(p_order_id,(current_view->>'version')::integer+1,actor,'save',
    ordered_prep,ordered_heat,ordered_amounts,p_reserve_kopeks,p_additional_kopeks,
    case when (current_view->>'closed')::boolean then current_view->'lines' end,next_result,p_request_id,payload_input);
  return garage_payroll.read_order(p_order_id);
end $$;

create or replace function garage_payroll.closing_projection(p_order_id uuid, prior garage_payroll.revisions)
returns jsonb language plpgsql stable set search_path=pg_catalog as $$
declare prep uuid[]:='{}'; heat uuid[]:='{}';
begin
  if garage_payroll.has_confirmed_wrapping_steps(p_order_id) then
    prep:=garage_payroll.wrapping_step_ids(p_order_id,'OPS_PREP');
    heat:=garage_payroll.wrapping_step_ids(p_order_id,'OPS_HEAT');
  elsif garage_payroll.has_wrapping(p_order_id) then
    prep:=coalesce(prior.prep_ids,'{}');
    heat:=coalesce(prior.heat_ids,'{}');
  end if;
  return garage_payroll.calculate(garage_payroll.work_lines(p_order_id,null),prep,heat,
    coalesce(prior.amounts,'[]'),prior.reserve_kopeks,prior.additional_kopeks,true,
    garage_pay.internal_total_kopeks(p_order_id));
end $$;

create or replace function garage_payroll.on_close() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare prior garage_payroll.revisions%rowtype; lines jsonb; snapshot jsonb; prep uuid[]; heat uuid[];
begin
  perform pg_advisory_xact_lock_shared(1863854945,1);
  select * into prior from garage_payroll.revisions where order_id=new.id order by version desc limit 1;
  lines:=garage_payroll.work_lines(new.id,null);
  snapshot:=garage_payroll.closing_projection(new.id,prior);
  select array(select jsonb_array_elements_text(snapshot->'prep_ids')::uuid),
         array(select jsonb_array_elements_text(snapshot->'heat_ids')::uuid) into prep,heat;
  insert into garage_payroll.revisions(order_id,version,actor_id,operation,prep_ids,heat_ids,amounts,reserve_kopeks,additional_kopeks,
    frozen_lines,result) values(new.id,coalesce(prior.version,0)+1,auth.uid(),'close',prep,heat,
    coalesce(prior.amounts,'[]'),prior.reserve_kopeks,prior.additional_kopeks,lines,snapshot);
  return new;
end $$;

create or replace function garage_board.review_snapshot(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
declare parent public.garage_orders%rowtype; prior garage_payroll.revisions%rowtype;
  financials jsonb; payroll jsonb; projected jsonb; fingerprint jsonb;
  active_tasks integer; completed_tasks integer; missing boolean;
begin
  perform garage_payroll.require_owner();
  select * into parent from public.garage_orders where id=p_order_id and deleted_at is null;
  if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;

  financials:=public.garage_order_financials(p_order_id);
  payroll:=public.garage_order_payroll(p_order_id);
  select count(*) filter(where status<>'cancelled'),count(*) filter(where status='completed')
    into active_tasks,completed_tasks from public.garage_order_tasks
    where order_id=p_order_id and work_code not in ('OPS_PREP','OPS_HEAT');
  if financials->>'currency' is distinct from 'BYN'
     or jsonb_typeof(financials->'tasks') is distinct from 'array'
     or jsonb_array_length(financials->'tasks') is distinct from active_tasks
     or jsonb_typeof(payroll->'applicable') is distinct from 'boolean'
     or ((payroll->>'applicable')::boolean and (
        jsonb_typeof(payroll->'lines') is distinct from 'array'
        or jsonb_array_length(payroll->'lines') is distinct from completed_tasks)) then
    raise exception using errcode='55000',message='The order review could not be calculated.';
  end if;
  if parent.status='published' then
    if (payroll->>'applicable')::boolean is not true then
      raise exception using errcode='55000',message='Payroll could not be calculated for the review.';
    end if;
    select * into prior from garage_payroll.revisions where order_id=p_order_id order by version desc limit 1;
    projected:=garage_payroll.closing_projection(p_order_id,prior);
    -- Retain the open payroll view's editing token and metadata. Surface the
    -- money that would actually be captured by this close.
    payroll:=payroll||(projected-'closed');
  end if;
  missing:=financials->>'effective_total_kopeks' is null
    or exists(select from jsonb_array_elements(financials->'tasks') t where t->>'effective_kopeks' is null)
    or ((payroll->>'applicable')::boolean and (
      payroll->'missing_rates'<>'[]'::jsonb or payroll->'missing_prices'<>'[]'::jsonb
      or payroll->>'basis_kopeks' is null or payroll->>'total_kopeks' is null));

  fingerprint:=jsonb_build_object('order_id',parent.id,'order_version',parent.version,'status',parent.status,
    'financials',financials,'payroll',payroll,'requires_acknowledgement',missing,
    'visit',(select to_jsonb(v) from public.garage_vehicle_visits v where v.order_id=p_order_id),
    'tasks',(select jsonb_agg(to_jsonb(t) order by t.id) from public.garage_order_tasks t where t.order_id=p_order_id),
    'participants',(select jsonb_agg(to_jsonb(m) order by m.id)
      from public.garage_task_participants m join public.garage_order_tasks t on t.id=m.task_id where t.order_id=p_order_id),
    'completions',(select jsonb_agg(to_jsonb(c) order by c.task_id)
      from public.garage_task_completions c where c.order_id=p_order_id),
    'people',(select jsonb_agg(to_jsonb(p) order by p.id) from garage_board.review_people(p_order_id) p));
  return jsonb_build_object('order_id',parent.id,'order_version',parent.version,'financials',financials,'payroll',payroll,
    'requires_acknowledgement',missing,'token',encode(sha256(convert_to(fingerprint::text,'UTF8')),'hex'));
end $$;

revoke all on function garage_board.sync_wrapping_operations(uuid),garage_board.add_wrapping_operations(),
  garage_board.sync_wrapping_on_source_revision(),
  garage_payroll.has_confirmed_wrapping_steps(uuid),garage_payroll.wrapping_step_ids(uuid,text)
  from public,anon,authenticated,service_role;
insert into public.garage_schema_migrations(version) values('20261206110001');
notify pgrst,'reload schema';
commit;
