begin;

insert into public.garage_vehicle_groups(code,name,sort) values ('UNLISTED','Без группы прайса',1000);
insert into public.garage_works(code,name,sort,active) values ('OWNER_WORK','Работа по заказу',1000,false);

create table garage_board.owner_visits (
  order_id uuid primary key references public.garage_orders(id) on delete cascade,
  owner_id uuid not null,
  customer_id uuid not null,
  mode text not null check (mode in ('standard','custom','grey')),
  intake_source text not null default 'owner' check (intake_source in ('owner','manager')),
  released boolean not null,
  documents_enabled boolean not null,
  gift_task_id uuid references public.garage_order_tasks(id) on delete set null,
  foreign key (owner_id,customer_id) references garage_docs.clients(owner_id,id)
);
create table garage_board.order_crew (
  order_id uuid not null references garage_board.owner_visits(order_id) on delete cascade,
  mechanic_id uuid not null references public.profiles(id),
  primary key (order_id,mechanic_id)
);
alter table garage_board.owner_visits enable row level security;
alter table garage_board.order_crew enable row level security;
revoke all on garage_board.owner_visits,garage_board.order_crew from public,anon,authenticated,service_role;

create or replace function garage_board.notify_change() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare order_key uuid; source_kind text; was_shared boolean; changed_member uuid;
begin
  if tg_table_name='order_crew' then
    order_key:=old.order_id;
    changed_member:=old.mechanic_id;
  elsif tg_table_name='garage_task_participants' then
    select o.id,o.source into order_key,source_kind
    from public.garage_order_tasks t join public.garage_orders o on o.id=t.order_id where t.id=new.task_id;
    if source_kind is distinct from 'owner' then return null; end if;
    changed_member:=new.mechanic_id;
  else
    order_key:=new.id;
    was_shared:=new.source='manager' and new.status='published';
    if tg_op='UPDATE' then was_shared:=was_shared or (old.source='manager' and old.status='published'); end if;
  end if;
  perform pg_advisory_xact_lock(1734439521,1836214051);
  insert into public.garage_board_updates as board(recipient_id)
  select p.id from public.profiles p where p.active and (
    (changed_member is null and p.role='admin') or
    (p.role='mechanic' and (
      changed_member=p.id or (changed_member is null and (was_shared or
        exists(select from garage_board.order_crew c join garage_board.owner_visits v using(order_id)
          where c.order_id=order_key and c.mechanic_id=p.id and v.released) or
        exists(select from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
          where t.order_id=order_key and m.mechanic_id=p.id and m.departed_at is null) or
        exists(select from public.garage_vehicle_visits v where v.order_id=order_key and v.holder_id=p.id))))))
  order by p.id on conflict(recipient_id) do update set revision=board.revision+1;
  return null;
end $$;
create constraint trigger owner_visit_crew_removed after delete on garage_board.order_crew
  deferrable initially deferred for each row execute function garage_board.notify_change();

create function garage_board.on_order_crew(p_order_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select exists(select from garage_board.owner_visits v join garage_board.order_crew c using(order_id)
    join public.profiles p on p.id=c.mechanic_id
    where v.order_id=p_order_id and v.released and p.id=auth.uid() and p.active and p.role='mechanic')
$$;
revoke all on function garage_board.on_order_crew(uuid) from public,anon,authenticated,service_role;

create or replace function public.garage_can_view_order(p_order_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select exists(
    select from public.garage_orders o join public.profiles p on p.id=auth.uid()
    left join garage_board.owner_visits manual on manual.order_id=o.id
    where o.id=p_order_id and o.deleted_at is null and p.active and case
      when p.role='admin' then manual.owner_id is null or manual.owner_id=p.id
      when p.role<>'mechanic' then false
      when manual.order_id is not null then garage_board.on_order_crew(o.id)
      else (o.source='manager' and o.status='published')
        or exists(select from public.garage_vehicle_visits v where v.order_id=o.id and v.holder_id=p.id)
        or exists(select from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
          where t.order_id=o.id and m.mechanic_id=p.id and m.departed_at is null)
    end)
$$;

create or replace function public.garage_can_view_task(p_task_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select exists(
    select from public.garage_order_tasks t join public.garage_orders o on o.id=t.order_id
    join public.profiles p on p.id=auth.uid() left join garage_board.owner_visits manual on manual.order_id=o.id
    where t.id=p_task_id and o.deleted_at is null and p.active and case
      when p.role='admin' then manual.owner_id is null or manual.owner_id=p.id
      when p.role<>'mechanic' then false
      when manual.order_id is not null then garage_board.on_order_crew(o.id)
      else public.garage_team_member(t.id) or (o.status='published' and (o.source='manager'
        or (t.work_code in ('OPS_PREP','OPS_HEAT') and exists(
          select from garage_board.wrapping_marks m join public.garage_order_tasks w on w.id=m.task_id
          where w.order_id=o.id and w.status<>'cancelled' and m.mechanic_id=p.id
            and m.stage=case t.work_code when 'OPS_PREP' then 'prep' else 'heat' end))))
    end)
$$;

alter function garage_board.mechanic_has_work(uuid) rename to mechanic_has_legacy_work;
create function garage_board.mechanic_has_work(p_order_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select public.garage_can_view_order(p_order_id) and (garage_board.mechanic_has_legacy_work(p_order_id)
    or (garage_board.on_order_crew(p_order_id) and exists(select from public.garage_orders
      where id=p_order_id and status='published' and deleted_at is null)))
$$;
revoke all on function garage_board.mechanic_has_work(uuid) from public,anon,authenticated,service_role;

alter function public.garage_mechanic_calendar(date) rename to calendar_before_owner_creation;
alter function public.calendar_before_owner_creation(date) set schema garage_board;
revoke all on function garage_board.calendar_before_owner_creation(date) from public,anon,authenticated,service_role;
create function public.garage_mechanic_calendar(p_start date) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(item order by pos),'[]'::jsonb)
  from jsonb_array_elements(garage_board.calendar_before_owner_creation(p_start)) with ordinality visits(item,pos)
  where (item->>'custom')::boolean or not exists(select from garage_board.owner_visits v
    where v.order_id=(item->>'id')::uuid and not garage_board.on_order_crew(v.order_id))
$$;
revoke all on function public.garage_mechanic_calendar(date) from public,anon,authenticated,service_role;
grant execute on function public.garage_mechanic_calendar(date) to authenticated;

create function garage_board.owner_visit_raw_visible(p_order_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select not exists(select from garage_board.owner_visits v
    where v.order_id=p_order_id and not public.garage_can_view_order(v.order_id))
$$;
revoke all on function garage_board.owner_visit_raw_visible(uuid) from public,anon,authenticated,service_role;
grant execute on function garage_board.owner_visit_raw_visible(uuid) to authenticated;

create policy garage_owner_visit_tasks_scope on public.garage_order_tasks as restrictive for select to authenticated
  using (garage_board.owner_visit_raw_visible(order_id));
create policy garage_owner_visit_completions_scope on public.garage_task_completions as restrictive for select to authenticated
  using (garage_board.owner_visit_raw_visible(order_id));
create policy garage_owner_visit_events_scope on public.garage_task_events as restrictive for select to authenticated
  using (garage_board.owner_visit_raw_visible(order_id));

alter policy garage_financials_owner on public.garage_task_financials
  using (public.garage_is_owner() and public.garage_can_view_task(task_id));

-- Individually priced lines have a frozen price, with no price list snapshot.
alter table public.garage_task_financials add column owner_price boolean not null default false;
alter table public.garage_task_financials drop constraint garage_task_financials_check;
alter table public.garage_task_financials add check (
  (pricing_status='needs_pricing' and price_list_id is null and net_amount is null
    and vat_rate is null and vat_amount is null and gross_amount is null)
  or (pricing_status='priced' and ((price_list_id is null)=owner_price) and net_amount>=0
    and vat_rate between 0 and 1 and vat_amount=round(net_amount*vat_rate,2) and gross_amount=net_amount+vat_amount
    and net_amount is not null and vat_rate is not null and vat_amount is not null and gross_amount is not null));

create function public.garage_save_owner_visit(p_order_id uuid,p_version integer,p_visit jsonb,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog set timezone='Europe/Minsk' as $$
declare actor uuid:=public.garage_lock_actor(); saved uuid; saved_task uuid; member uuid; group_code text;
  payload jsonb:=jsonb_build_array('owner_visit',p_order_id,p_version,p_visit); replay jsonb; row_data jsonb;
  mode text:=p_visit->>'mode'; customer uuid:=(p_visit->>'customer_id')::uuid; draft boolean;
  intake_source text:=coalesce(p_visit->>'intake_source','owner');
  crew uuid[]; catalogue jsonb; manual_amount bigint; customer_rate numeric; prior public.garage_orders%rowtype;
  prior_visit garage_board.owner_visits%rowtype; prior_task public.garage_order_tasks%rowtype;
  keep uuid[]:='{}'; row_id uuid; changed boolean;
  gift_rule garage_pay.gift_offer%rowtype; gift_task uuid; gift_pricing jsonb;
  commercial garage_pay.commercial_terms%rowtype; requested_total bigint; manual_pricing jsonb;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  replay:=public.garage_begin_request(p_request_id,payload);
  if replay is not null then return replay; end if;
  if mode is null or mode not in ('standard','custom','grey') or customer is null or intake_source not in ('owner','manager')
    or jsonb_typeof(p_visit->'services') is distinct from 'array' or jsonb_array_length(p_visit->'services')>50
    or jsonb_typeof(p_visit->'crew') is distinct from 'array' or jsonb_array_length(p_visit->'crew')>40
    or (p_visit->>'agreed_total' is not null and (mode='standard' or p_visit->>'agreed_total' !~ '^(0|[1-9][0-9]{0,11})$')) then
    raise exception using errcode='22023',message='Check order details.';
  end if;
  if p_visit ? 'new_customer' then
    perform garage_docs.save_client(customer,0,p_visit->'new_customer');
  end if;
  perform from garage_docs.clients where owner_id=actor and id=customer and profile is not null for share;
  if not found then raise exception using errcode='42501',message='Customer unavailable.'; end if;
  select array(select distinct id::uuid from jsonb_array_elements_text(p_visit->'crew') c(id) order by 1) into crew;
  foreach member in array crew loop
    perform public.garage_lock_mechanic(member);
  end loop;
  draft:=cardinality(crew)=0 or jsonb_array_length(p_visit->'services')=0;
  if draft and mode='standard' then raise exception using errcode='22023',message='Select services and mechanics.'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('work_code',item->>'code','options',coalesce(item->'options','{}'::jsonb))),'[]'::jsonb)
    into catalogue from jsonb_array_elements(p_visit->'services') item where item ? 'code';
  group_code:=coalesce(nullif(p_visit->>'vehicle_group_code',''),'UNLISTED');
  perform public.garage_validate_edit_fields(jsonb_build_object('vehicle',p_visit->>'vehicle',
    'vehicle_group_code',group_code,'vin',p_visit->>'vin','colour',p_visit->>'colour','planned_date',p_visit->>'planned_date',
    'priority',p_visit->>'priority','instructions',p_visit->>'instructions'));
  if public.garage_private_note(p_visit->>'instructions') or garage_docs.private_text(p_visit->>'instructions') then
    raise exception using errcode='22023',message='Use workshop instructions without customer or payment details.';
  end if;
  if catalogue<>'[]' then perform public.garage_validate_edit_tasks(group_code,catalogue); end if;

  if p_order_id is null then
    if p_version is distinct from 0 then raise exception using errcode='40001',message='Order version changed.'; end if;
    insert into public.garage_orders(vehicle,vin,colour,vehicle_group_code,source,planned_date,created_by,priority,instructions)
      values(btrim(p_visit->>'vehicle'),upper(btrim(coalesce(p_visit->>'vin',''))),btrim(coalesce(p_visit->>'colour','')),
        group_code,'owner',nullif(p_visit->>'planned_date','')::date,actor,coalesce(p_visit->>'priority','normal'),
        btrim(coalesce(p_visit->>'instructions',''))) returning id into saved;
    insert into garage_board.owner_visits(order_id,owner_id,customer_id,mode,intake_source,released,documents_enabled)
      values(saved,actor,customer,mode,intake_source,not draft,mode<>'grey');
  else
    select * into prior from public.garage_orders o where o.id=p_order_id and o.deleted_at is null for update;
    select * into prior_visit from garage_board.owner_visits v where v.order_id=prior.id and v.owner_id=actor;
    if not found or prior.status<>'published' or exists(select from public.garage_vehicle_visits
        where order_id=prior.id and state='review') then
      raise exception using errcode='42501',message='Order unavailable.';
    end if;
    if prior.version is distinct from p_version then raise exception using errcode='40001',message='Order version changed.'; end if;
    if prior_visit.released and (draft or prior_visit.mode is distinct from mode) then
      raise exception using errcode='22023',message='A published order keeps its mode and crew.';
    end if;
    if exists(select from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
      where t.order_id=prior.id and m.status='confirmed' and m.departed_at is null and not (m.mechanic_id=any(crew))) then
      raise exception using errcode='22023',message='Keep mechanics who have confirmed work.';
    end if;
    saved:=prior.id;
    for row_data in select value from jsonb_array_elements(p_visit->'services') where value ? 'id' loop
      row_id:=(row_data->>'id')::uuid;
      select * into prior_task from public.garage_order_tasks where id=row_id and order_id=saved and status<>'cancelled'
        and work_code not in ('OPS_PREP','OPS_HEAT') for update;
      if not found or row_id=any(keep) then raise exception using errcode='22023',message='Invalid service identity.'; end if;
      if prior_task.work_code='OWNER_WORK' then
        select garage_pay.price_fields(row_id,(net_amount*100)::bigint) into manual_pricing
          from public.garage_task_financials where task_id=row_id;
        changed:=row_data ? 'code' or btrim(row_data->>'name') is distinct from prior_task.work_name or
          (row_data ? 'price' and (row_data->>'price')::bigint is distinct from (manual_pricing->>'effective_kopeks')::bigint);
        if changed and (row_data->>'price_version') is distinct from (manual_pricing->>'private_version') then
          raise exception using errcode='40001',message='Service price changed. Reload the order.';
        end if;
        if changed and not (row_data ? 'code' or row_data ? 'price') then
          raise exception using errcode='22023',message='Provide the price when replacing a service.';
        end if;
      else
        changed:=row_data->>'code' is distinct from prior_task.work_code or prior.vehicle_group_code<>group_code
          or coalesce(row_data->'options','{}'::jsonb) is distinct from prior_task.options;
      end if;
      if not changed then keep:=array_append(keep,row_id); end if;
    end loop;
    if exists(select from public.garage_order_tasks t where t.order_id=saved
      and t.status not in ('pending','cancelled') and t.work_code not in ('OPS_PREP','OPS_HEAT') and not t.id=any(keep)) then
      raise exception using errcode='22023',message='Started and completed services must be kept.';
    end if;
    update public.garage_orders set vehicle=btrim(p_visit->>'vehicle'),vin=upper(btrim(coalesce(p_visit->>'vin',''))),
      colour=btrim(coalesce(p_visit->>'colour','')),vehicle_group_code=group_code,
      planned_date=nullif(p_visit->>'planned_date','')::date,priority=coalesce(p_visit->>'priority',prior.priority),
      instructions=btrim(coalesce(p_visit->>'instructions',prior.instructions)),version=version+1 where id=saved;
    update garage_board.owner_visits set customer_id=customer,mode=p_visit->>'mode',released=not draft,
      intake_source=coalesce(p_visit->>'intake_source',garage_board.owner_visits.intake_source),
      documents_enabled=case when garage_board.owner_visits.mode=p_visit->>'mode' then documents_enabled else p_visit->>'mode'<>'grey' end
      where order_id=saved;
    delete from garage_board.order_crew where order_id=saved and not (mechanic_id=any(crew));
    update public.garage_order_tasks set status='cancelled',version=version+1
      where order_id=saved and status='pending' and work_code not in ('OPS_PREP','OPS_HEAT') and not id=any(keep);
  end if;

  insert into garage_board.order_crew select saved,unnest(crew) on conflict do nothing;
  if p_visit ? 'agreed_total' and (mode<>'standard' or prior_visit.mode<>'standard') then
    requested_total:=(p_visit->>'agreed_total')::bigint;
    select * into strict commercial from garage_pay.commercial_terms where order_id=saved;
    if requested_total is distinct from commercial.agreed_total_kopeks then
      if p_order_id is not null and (p_visit->>'commercial_version') is distinct from commercial.version::text then
        raise exception using errcode='40001',message='Commercial terms changed.';
      end if;
      update garage_pay.commercial_terms set agreed_total_kopeks=requested_total,
        basis=case when commercial.version=0 and requested_total is not null then 'agreed' else commercial.basis end,
        version=commercial.version+1 where order_id=saved;
    end if;
  end if;
  customer_rate:=case when mode='grey' then 0 else 0.20 end;
  if prior_visit.mode is distinct from mode then
    update public.garage_task_financials f set vat_rate=customer_rate,
      vat_amount=round(f.net_amount*customer_rate,2),gross_amount=f.net_amount+round(f.net_amount*customer_rate,2)
    where f.task_id=any(keep) and f.pricing_status='priced';
  end if;
  for row_data in select value from jsonb_array_elements(p_visit->'services') loop
    if p_order_id is not null and (row_data->>'id')::uuid=any(keep) then continue; end if;
    if row_data ? 'code' then
      insert into public.garage_order_tasks(order_id,work_code,work_name,options,created_at)
        select saved,code,name,coalesce(row_data->'options','{}'::jsonb),clock_timestamp()
        from public.garage_works where code=row_data->>'code' returning id into saved_task;
      perform public.garage_snapshot_task(saved_task,group_code);
      update public.garage_task_financials f set vat_rate=customer_rate,
        vat_amount=round(f.net_amount*customer_rate,2),gross_amount=f.net_amount+round(f.net_amount*customer_rate,2)
        where f.task_id=saved_task and f.pricing_status='priced';
    else
      if length(btrim(coalesce(row_data->>'name',''))) not between 1 and 200
        or public.garage_private_note(row_data->>'name') or garage_docs.private_text(row_data->>'name')
        or (row_data->>'price' is not null and row_data->>'price' !~ '^(0|[1-9][0-9]{0,11})$') then
        raise exception using errcode='22023',message='Check the service name and price.';
      end if;
      insert into public.garage_order_tasks(order_id,work_code,work_name,created_at)
        values(saved,'OWNER_WORK',btrim(row_data->>'name'),clock_timestamp()) returning id into saved_task;
      manual_amount:=(row_data->>'price')::bigint;
      insert into public.garage_task_financials(task_id,pricing_status,net_amount,vat_rate,vat_amount,gross_amount,owner_price)
        values(saved_task,case when manual_amount is null then 'needs_pricing' else 'priced' end,manual_amount/100.0,
          case when manual_amount is not null then customer_rate end,round(manual_amount*customer_rate)/100.0,
          (manual_amount+round(manual_amount*customer_rate))/100.0,true);
    end if;
    insert into public.garage_task_events(order_id,task_id,actor_id,action) values(saved,saved_task,actor,'created');
  end loop;
  if p_visit->>'gift_code' is not null then
    select * into gift_rule from garage_pay.gift_offer where singleton for share;
    if not found or p_visit->>'gift_code'<>gift_rule.gift_work_code or (select count(distinct t.work_code)
      from public.garage_order_tasks t where t.order_id=saved and t.status<>'cancelled'
        and t.work_code not in ('OPS_PREP','OPS_HEAT','OWNER_WORK',gift_rule.gift_work_code))<gift_rule.qualifying_count then
      raise exception using errcode='22023',message='The order does not qualify for the offer.';
    end if;
    select t.id into strict gift_task from public.garage_order_tasks t where t.order_id=saved
      and t.work_code=gift_rule.gift_work_code and t.status<>'cancelled' for update;
    gift_pricing:=garage_pay.price_fields(gift_task,null);
    if (gift_pricing->>'private_version')::integer is distinct from (p_visit->>'gift_version')::integer then
      raise exception using errcode='40001',message='The gift price changed. Reload the order.';
    end if;
    if (gift_pricing->>'override_kopeks')::bigint is distinct from 0 then
      perform garage_pay.save_task_pricing(gift_task,(gift_pricing->>'private_version')::integer,
        0,gift_pricing->>'private_comment',gen_random_uuid());
    end if;
    update garage_board.owner_visits set gift_task_id=gift_task where order_id=saved;
  end if;
  perform garage_board.sync_wrapping_operations(saved);
  return public.garage_finish_request(p_request_id,payload,jsonb_build_object('order_id',saved));
end $$;

create function public.garage_set_owner_visit_documents(p_order_id uuid,p_enabled boolean) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  perform from public.garage_orders where id=p_order_id and deleted_at is null and status<>'cancelled' for update;
  if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
  update garage_board.owner_visits set documents_enabled=p_enabled
    where order_id=p_order_id and owner_id=auth.uid() and mode='grey';
  if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
  return p_enabled;
end $$;

alter function garage_docs.require_visit(uuid,boolean) rename to require_legacy_visit;
create function garage_docs.require_visit(p_order_id uuid,p_custom boolean) returns void
language plpgsql stable set search_path=pg_catalog as $$
begin
  perform garage_docs.require_legacy_visit(p_order_id,p_custom);
  if not p_custom and exists(select from garage_board.owner_visits v where v.order_id=p_order_id
    and (v.owner_id<>auth.uid() or not v.documents_enabled)) then
    raise exception using errcode='42501',message='Order documents are disabled.';
  end if;
end $$;

alter function public.garage_list_orders() rename to orders_before_owner_creation;
alter function public.orders_before_owner_creation() set schema garage_board;
revoke all on function garage_board.orders_before_owner_creation() from public,anon,authenticated,service_role;
create function public.garage_list_orders() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(item||case when v.order_id is null then '{}'::jsonb else jsonb_build_object(
    'owner_creation',jsonb_build_object('mode',v.mode,'customer_id',v.customer_id,'intake_source',v.intake_source,
      'documents_enabled',v.documents_enabled,'released',v.released,'crew',array(
        select c.mechanic_id from garage_board.order_crew c where c.order_id=v.order_id order by c.mechanic_id),
      'draft_total',commercial.agreed_total_kopeks,'commercial_version',commercial.version,
      'gift_code',(select t.work_code from public.garage_order_tasks t where t.id=v.gift_task_id and t.status<>'cancelled'
        and (select r.override_kopeks from garage_pay.task_pricing_revisions r
          where r.task_id=t.id order by r.version desc limit 1)=0),
      'draft_prices',manual.prices,'draft_price_versions',manual.versions)) end
    order by pos),'[]'::jsonb)
  from jsonb_array_elements(garage_board.orders_before_owner_creation()) with ordinality visits(item,pos)
  left join garage_board.owner_visits v on public.garage_is_owner() and v.owner_id=auth.uid() and v.order_id=(item->>'id')::uuid
  left join garage_pay.commercial_terms commercial on commercial.order_id=v.order_id
  left join lateral (
    select jsonb_object_agg(t.id,price.fields->'effective_kopeks') as prices,
      jsonb_object_agg(t.id,price.fields->'private_version') as versions
    from public.garage_order_tasks t join public.garage_task_financials p on p.task_id=t.id
    cross join lateral (select garage_pay.price_fields(t.id,(p.net_amount*100)::bigint) as fields) price
    where t.order_id=v.order_id and t.status<>'cancelled' and p.owner_price
  ) manual on v.order_id is not null
$$;

revoke all on function public.garage_save_owner_visit(uuid,integer,jsonb,uuid),public.garage_set_owner_visit_documents(uuid,boolean),
  public.garage_list_orders(),garage_docs.require_visit(uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function public.garage_save_owner_visit(uuid,integer,jsonb,uuid),public.garage_set_owner_visit_documents(uuid,boolean),
  public.garage_list_orders() to authenticated;

insert into public.garage_schema_migrations(version) values('20261227110000');
notify pgrst,'reload schema';
commit;
