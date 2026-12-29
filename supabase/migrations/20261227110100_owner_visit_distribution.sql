begin;

alter table garage_board.owner_visits add column named_amounts jsonb not null default '[]'::jsonb;

create table garage_board.owner_task_amounts (
  task_id uuid not null references public.garage_order_tasks(id) on delete cascade,
  mechanic_id uuid not null references public.profiles(id),
  kopeks bigint not null check (kopeks between 0 and 999999999999),
  primary key(task_id,mechanic_id)
);
alter table garage_board.owner_task_amounts enable row level security;
revoke all on garage_board.owner_task_amounts from public,anon,authenticated,service_role;

create function garage_board.named_visit_amounts(p_order_id uuid,p_values jsonb,p_active boolean) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(item order by pos),'[]'::jsonb)
  from jsonb_array_elements(p_values) with ordinality amounts(item,pos)
  where p_active=(item->>'kind'='cost' or exists(select from public.garage_order_tasks
    where id=(item->>'task_id')::uuid and order_id=p_order_id and status='completed'))
$$;
revoke all on function garage_board.named_visit_amounts(uuid,jsonb,boolean) from public,anon,authenticated,service_role;

create function public.garage_owner_visit_distribution(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  select jsonb_build_object('named',garage_board.named_visit_amounts(v.order_id,v.named_amounts,true),
    'archived_named',garage_board.named_visit_amounts(v.order_id,v.named_amounts,false),'amounts',coalesce((
    select jsonb_agg(jsonb_build_object('task_id',a.task_id,'mechanic_id',a.mechanic_id,'kopeks',a.kopeks)
      order by a.task_id,a.mechanic_id) from garage_board.owner_task_amounts a
    join public.garage_order_tasks t on t.id=a.task_id where t.order_id=p_order_id),'[]'::jsonb)) into result
  from garage_board.owner_visits v join public.garage_orders o on o.id=v.order_id
  where v.order_id=p_order_id and v.owner_id=auth.uid() and o.deleted_at is null;
  if result is null then raise exception using errcode='42501',message='Order unavailable.'; end if;
  return result;
end $$;

create function public.garage_save_owner_visit_distribution(p_order_id uuid,p_version integer,
  p_amounts jsonb,p_named jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); prior public.garage_orders%rowtype; entry jsonb;
  payload jsonb:=jsonb_build_array('owner_visit_distribution',p_order_id,p_version,p_amounts,p_named); cached jsonb;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  cached:=public.garage_begin_request(p_request_id,payload);
  if cached is not null then return cached; end if;
  select * into prior from public.garage_orders where id=p_order_id and deleted_at is null for update;
  if not found or prior.status<>'published' or not exists(select from garage_board.owner_visits
    where order_id=p_order_id and owner_id=actor) then raise exception using errcode='42501',message='Order unavailable.'; end if;
  if prior.version is distinct from p_version then raise exception using errcode='40001',message='Order version changed.'; end if;
  if jsonb_typeof(p_amounts) is distinct from 'array' or jsonb_array_length(p_amounts)>200
    or jsonb_typeof(p_named) is distinct from 'array' or jsonb_array_length(p_named)>50 then
    raise exception using errcode='22023',message='Check order amounts.';
  end if;
  delete from garage_board.owner_task_amounts a using public.garage_order_tasks t,public.garage_task_participants m
    where t.id=a.task_id and t.order_id=p_order_id and t.status='completed'
      and m.task_id=t.id and m.mechanic_id=a.mechanic_id and m.status='confirmed' and m.departed_at is null;
  for entry in select value from jsonb_array_elements(p_amounts) loop
    if coalesce(entry->>'kopeks','') !~ '^(0|[1-9][0-9]{0,11})$' or not exists(
      select from public.garage_order_tasks t join public.garage_task_participants m on m.task_id=t.id
      where t.id=(entry->>'task_id')::uuid and t.order_id=p_order_id and t.status='completed'
        and m.mechanic_id=(entry->>'mechanic_id')::uuid and m.status='confirmed' and m.departed_at is null) then
      raise exception using errcode='22023',message='Use a confirmed work participant and an amount.';
    end if;
    insert into garage_board.owner_task_amounts values((entry->>'task_id')::uuid,(entry->>'mechanic_id')::uuid,(entry->>'kopeks')::bigint);
  end loop;
  for entry in select value from jsonb_array_elements(p_named) loop
    if jsonb_typeof(entry) is distinct from 'object' or entry-array['kind','name','task_id','kopeks']<>'{}'::jsonb
      or length(btrim(coalesce(entry->>'name',''))) not between 1 and 200
      or garage_docs.private_text(entry->>'name') or coalesce(entry->>'kopeks','') !~ '^(0|[1-9][0-9]{0,11})$'
      or coalesce(entry->>'kind','') not in ('contractor','cost')
      or (entry->>'kind'='cost' and entry->>'task_id' is not null)
      or (entry->>'kind'='contractor' and not exists(select from public.garage_order_tasks t
        where t.id=(entry->>'task_id')::uuid and t.order_id=p_order_id and t.status='completed')) then
      raise exception using errcode='22023',message='Check contractor or cost details.';
    end if;
  end loop;
  update garage_board.owner_visits set named_amounts=p_named||garage_board.named_visit_amounts(order_id,named_amounts,false)
    where order_id=p_order_id;
  update public.garage_orders set version=version+1 where id=p_order_id;
  return public.garage_finish_request(p_request_id,payload,public.garage_owner_visit_distribution(p_order_id));
end $$;

revoke all on function public.garage_owner_visit_distribution(uuid),
  public.garage_save_owner_visit_distribution(uuid,integer,jsonb,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.garage_owner_visit_distribution(uuid),
  public.garage_save_owner_visit_distribution(uuid,integer,jsonb,jsonb,uuid) to authenticated;

-- Apply the agreed base to individual rates. Stage and budget formulas retain their existing bases.
create or replace function garage_payroll.calculate(lines jsonb,prep uuid[],heat uuid[],amount_overrides jsonb,
    reserve_override bigint,additional_override bigint,closed boolean,order_basis bigint,
    wrapping_basis bigint,reserve_basis bigint) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with work as (
    select line,(line->>'task_id')::uuid as task_id,(line->>'work_date')::date as work_date,
      (line->>'basis_kopeks')::bigint as basis_kopeks,(line->>'wrapping')::boolean as wrapping,
      nullif(line->'manual_shares','null'::jsonb) as manual_shares
    from jsonb_array_elements(lines) line
  ), main_accruals as (
    select w.task_id,w.work_date,p.mechanic_id,p.name,p.rate_bp,
      case when w.line ? 'manual_rate_amounts' then (w.line->'manual_rate_amounts'->>p.mechanic_id::text)::bigint end as fixed_kopeks,
      round((case when w.line ? 'rate_basis_kopeks' then (w.line->>'rate_basis_kopeks')::numeric
        else w.basis_kopeks::numeric end) * p.rate_bp / 10000)::bigint as payout_kopeks
    from work w cross join lateral jsonb_to_recordset(w.line->'people') p(mechanic_id uuid,name text,rate_bp integer)
    where w.manual_shares is null
  ), credits as materialized (
    select * from garage_payroll.stage_shares(lines,prep,heat)
  ), earnings as (
    select mechanic_id,coalesce(fixed_kopeks,payout_kopeks) as direct,0::bigint as stage,coalesce(fixed_kopeks,0) as manual from main_accruals
    union all
    select shares.mechanic_id,shares.kopeks,0,shares.kopeks from work w
    cross join lateral jsonb_to_recordset(coalesce(w.manual_shares,'[]')) shares(mechanic_id uuid,kopeks bigint)
    union all
    select mechanic_id,0,kopeks,0 from credits
  ), summed as (
    select mechanic_id,
      case when count(*)=count(direct) then sum(direct)::bigint end as direct,
      case when count(*)=count(stage) then sum(stage)::bigint end as stage,
      sum(manual)::bigint as manual
    from earnings group by mechanic_id
  ), rounded as (
    -- Round the automatic earnings once per mechanic. Keep previously saved task shares exact.
    select *,manual+100*round((direct-manual+stage)/100.0)::bigint as automatic
    from summed
  ), amounts as (
    select s.mechanic_id,p.name,s.automatic as automatic_kopeks,o.kopeks as override_kopeks,
      coalesce(o.kopeks,s.automatic) as kopeks,s.stage as automatic_stage_kopeks,
      case when s.stage is not null then least(s.stage,coalesce(o.kopeks,s.stage)) end as stage_kopeks,
      case when o.kopeks is null then s.direct
        when s.stage is not null then greatest(0,o.kopeks-s.stage) end as direct_kopeks,
      case when o.kopeks is not null then 0 else s.automatic-s.direct-s.stage end as rounding_kopeks
    from rounded s join public.profiles p on p.id=s.mechanic_id
    left join jsonb_to_recordset(amount_overrides) o(mechanic_id uuid,kopeks bigint) using(mechanic_id)
  ), budget as (
    select round(wrapping_basis*0.03)::bigint as stage_budget,round(reserve_basis*0.05)::bigint as reserve,
      case when count(*)=count(kopeks) then coalesce(sum(kopeks),0)::bigint end as actual,
      case when count(*)=count(direct_kopeks) then coalesce(sum(direct_kopeks),0)::bigint end as direct,
      case when count(*)=count(rounding_kopeks) then coalesce(sum(rounding_kopeks),0)::bigint end as rounding
    from amounts
  ), summary as (
    select *,order_basis-2*stage_budget as budget_basis,round((order_basis-2*stage_budget)*0.25)::bigint as cap
    from budget
  )
  select jsonb_build_object('formula_version',2,'closed',closed,
    'lines',coalesce((select jsonb_agg(
      case when w.manual_shares is not null then w.line else w.line||jsonb_build_object('people',
        coalesce((select jsonb_agg(jsonb_build_object('mechanic_id',m.mechanic_id,'name',m.name,
          'rate_bp',m.rate_bp,'payout_kopeks',coalesce(m.fixed_kopeks,m.payout_kopeks)) ||
          case when m.fixed_kopeks is null then '{}'::jsonb else jsonb_build_object('fixed_kopeks',m.fixed_kopeks) end order by m.mechanic_id)
          from main_accruals m where m.task_id=w.task_id),'[]')) end
      order by w.work_date,w.task_id) from work w),'[]'),
    'prep_ids',prep,'heat_ids',heat,
    'stage_shares',coalesce((select jsonb_agg(to_jsonb(c) order by task_id,stage,mechanic_id) from credits c),'[]'::jsonb),
    'missing_rates',coalesce((select jsonb_agg(to_jsonb(m) order by work_date,mechanic_id) from (
      select distinct mechanic_id,name,work_date from main_accruals where rate_bp is null and fixed_kopeks is null) m),'[]'),
    'missing_prices',coalesce((select jsonb_agg(task_id order by task_id) from work where basis_kopeks is null),'[]'),
    'people',coalesce((select jsonb_agg(to_jsonb(a) order by a.name,a.mechanic_id) from amounts a),'[]'),
    'basis_kopeks',order_basis,'wrapping_basis_kopeks',wrapping_basis,'reserve_basis_kopeks',reserve_basis,
    'stage_budget_kopeks',stage_budget,'budget_basis_kopeks',budget_basis,
    'cap_kopeks',cap,'direct_kopeks',direct,'total_kopeks',actual,'rounding_kopeks',rounding,
    'excess_kopeks',case when direct is not null and cap is not null then greatest(0,direct-cap) end,
    'automatic_reserve_kopeks',reserve,'reserve_kopeks',coalesce(reserve_override,reserve),'override_reserve_kopeks',reserve_override,
    'automatic_additional_kopeks',case when not closed then 0 when direct is not null and cap is not null then greatest(0,cap-direct) end,
    'additional_kopeks',coalesce(additional_override,case when not closed then 0 when direct is not null and cap is not null then greatest(0,cap-direct) end),
    'override_additional_kopeks',additional_override)
  from summary
$$;

-- Use the same price snapshot for provisional calculations and the closing projection.
create or replace function garage_payroll.calculate_current(p_order_id uuid,prior garage_payroll.revisions,
    prep uuid[],heat uuid[],closed boolean) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with prices as (
    select task_id,wrapping,price_kopeks from garage_payroll.catalogue_prices(p_order_id)
  ), agreed as materialized (
    select t.id as task_id,coalesce(case when v.gift_task_id=t.id and r.override_kopeks=0
      then (f.net_amount*100)::bigint else r.override_kopeks end,(f.net_amount*100)::bigint) as agreed_price,
      coalesce((select jsonb_object_agg(a.mechanic_id,a.kopeks)
        from garage_board.owner_task_amounts a where a.task_id=t.id),'{}'::jsonb) as fixed
    from public.garage_order_tasks t join garage_board.owner_visits v on v.order_id=t.order_id
    left join public.garage_task_financials f on f.task_id=t.id
    left join lateral (select override_kopeks from garage_pay.task_pricing_revisions where task_id=t.id order by version desc limit 1) r on true
    where t.order_id=p_order_id
  ), totals as (
    select case when count(*)=count(price_kopeks) then coalesce(sum(price_kopeks),0)::bigint end as basis,
      case when count(*) filter(where wrapping)=count(price_kopeks) filter(where wrapping)
        then coalesce(sum(price_kopeks) filter(where wrapping),0)::bigint end as wrapping_basis
    from prices
  ), lines as (
    select coalesce(jsonb_agg(l.line||jsonb_build_object('basis_kopeks',p.price_kopeks,'wrapping',p.wrapping)
      ||case when p.wrapping and garage_payroll.has_confirmed_wrapping_steps(p_order_id)
        then jsonb_build_object('stage_members',garage_payroll.stage_members(p.task_id)) else '{}'::jsonb end
      ||case when a.task_id is null then '{}'::jsonb else jsonb_build_object(
        'rate_basis_kopeks',a.agreed_price,'manual_rate_amounts',a.fixed) end
      order by l.position nulls last,p.task_id),'[]') as work
    from jsonb_array_elements(garage_payroll.work_lines(p_order_id,null)) with ordinality l(line,position)
    join prices p on p.task_id=(l.line->>'task_id')::uuid left join agreed a on a.task_id=p.task_id
  ), pending as (
    -- Show the owner performed stages now, without booking a service that
    -- is still open. On completion the ordinary payroll line takes over.
    select jsonb_agg(jsonb_build_object('task_id',t.id,'wrapping',true,'basis_kopeks',p.price_kopeks,
        'stage_members',garage_payroll.stage_members(t.id)) order by t.id) as work
    from public.garage_order_tasks t join prices p on p.task_id=t.id and p.wrapping
    where t.status not in ('completed','cancelled')
      and exists(select from garage_board.wrapping_marks m where m.task_id=t.id)
      and not exists(select from garage_pay.items i where i.task_id=t.id and i.version>0)
  )
  select garage_payroll.calculate(lines.work,prep,heat,coalesce(prior.amounts,'[]'),
    prior.reserve_kopeks,prior.additional_kopeks,closed,totals.basis,totals.wrapping_basis,
    garage_pay.internal_total_kopeks(p_order_id)) ||
    case when pending.work is null then '{}'::jsonb else jsonb_build_object('pending_stage_shares',(
      select jsonb_agg(to_jsonb(c) order by c.task_id,c.stage,c.mechanic_id)
        from garage_payroll.stage_shares(pending.work,prep,heat) c)) end
  from totals cross join lines cross join pending
$$;

create function public.garage_owner_creation_ready() returns boolean
language sql stable security definer set search_path=pg_catalog as $$ select public.garage_is_owner() $$;
revoke all on function public.garage_owner_creation_ready() from public,anon,authenticated,service_role;
grant execute on function public.garage_owner_creation_ready() to authenticated;

insert into public.garage_schema_migrations(version) values('20261227110100');
notify pgrst,'reload schema';
commit;
