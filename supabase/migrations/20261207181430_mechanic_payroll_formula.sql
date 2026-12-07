begin;

-- Keep the existing calculator available for corrections to earlier closures.
-- New payroll always uses the catalogue price captured for the order task.
create function garage_payroll.catalogue_prices(p_order_id uuid)
returns table(task_id uuid, wrapping boolean, price_kopeks bigint)
language sql stable set search_path=pg_catalog as $$
  with listed as (
    select t.id,t.created_at,t.work_code ~ '^W(0[1-9]|1[0-8])$' as wrapping,
      f.net_amount*100 as catalogue_kopeks
    from public.garage_order_tasks t
    left join public.garage_task_financials f on f.task_id=t.id
    where t.order_id=p_order_id and t.status<>'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT')
  ), portions as (
    select *,div(catalogue_kopeks*4,5) as whole,mod(catalogue_kopeks*4,5) as fraction
    from listed
  )
  select id,wrapping,(whole+
    (row_number() over(order by fraction desc nulls last,created_at,id)
      <=round(sum(catalogue_kopeks) over()*0.8)-sum(whole) over())::int)::bigint
  from portions
$$;

create function garage_payroll.calculate(lines jsonb,prep uuid[],heat uuid[],amount_overrides jsonb,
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
      round(w.basis_kopeks::numeric*p.rate_bp/10000)::bigint as payout_kopeks
    from work w cross join lateral jsonb_to_recordset(w.line->'people') p(mechanic_id uuid,name text,rate_bp integer)
    where w.manual_shares is null
  ), stage as (
    select case when count(*)=count(basis_kopeks) then round(coalesce(sum(basis_kopeks),0)*0.03)::bigint end as kopeks
    from work where wrapping and manual_shares is null
    having count(*)>0
  ), stage_workers as (
    select mechanic_id,count(*) over(partition by stage_name) as workers,
      row_number() over(partition by stage_name order by mechanic_id) as position
    from (select 'prep' as stage_name,unnest(prep) as mechanic_id union all select 'heat',unnest(heat)) roles
  ), earnings as (
    select mechanic_id,payout_kopeks as direct,0::bigint as stage,0::bigint as manual from main_accruals
    union all
    select shares.mechanic_id,shares.kopeks,0,shares.kopeks from work w
    cross join lateral jsonb_to_recordset(coalesce(w.manual_shares,'[]')) shares(mechanic_id uuid,kopeks bigint)
    union all
    select mechanic_id,0,kopeks/workers+(position<=kopeks%workers)::int,0 from stage_workers cross join stage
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
          'rate_bp',m.rate_bp,'payout_kopeks',m.payout_kopeks) order by m.mechanic_id)
          from main_accruals m where m.task_id=w.task_id),'[]')) end
      order by w.work_date,w.task_id) from work w),'[]'),
    'prep_ids',prep,'heat_ids',heat,
    'missing_rates',coalesce((select jsonb_agg(to_jsonb(m) order by work_date,mechanic_id) from (
      select distinct mechanic_id,name,work_date from main_accruals where rate_bp is null) m),'[]'),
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
create function garage_payroll.calculate_current(p_order_id uuid,prior garage_payroll.revisions,
    prep uuid[],heat uuid[],closed boolean) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with prices as (
    select task_id,wrapping,price_kopeks from garage_payroll.catalogue_prices(p_order_id)
  ), totals as (
    select case when count(*)=count(price_kopeks) then coalesce(sum(price_kopeks),0)::bigint end as basis,
      case when count(*) filter(where wrapping)=count(price_kopeks) filter(where wrapping)
        then coalesce(sum(price_kopeks) filter(where wrapping),0)::bigint end as wrapping_basis
    from prices
  ), lines as (
    select coalesce(jsonb_agg(l.line||jsonb_build_object('basis_kopeks',p.price_kopeks,'wrapping',p.wrapping)
      order by l.position),'[]') as work
    from jsonb_array_elements(garage_payroll.work_lines(p_order_id,null)) with ordinality l(line,position)
    join prices p on p.task_id=(l.line->>'task_id')::uuid
  )
  select garage_payroll.calculate(lines.work,prep,heat,coalesce(prior.amounts,'[]'),
    prior.reserve_kopeks,prior.additional_kopeks,closed,totals.basis,totals.wrapping_basis,
    garage_pay.internal_total_kopeks(p_order_id))
  from totals cross join lines
$$;

revoke all on function garage_payroll.catalogue_prices(uuid),
  garage_payroll.calculate(jsonb,uuid[],uuid[],jsonb,bigint,bigint,boolean,bigint,bigint,bigint),
  garage_payroll.calculate_current(uuid,garage_payroll.revisions,uuid[],uuid[],boolean)
  from public,anon,authenticated,service_role;

create or replace function garage_payroll.read_order(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare prior garage_payroll.revisions%rowtype; order_status text; lines jsonb; state jsonb; audit jsonb; wrapping_steps boolean; tracked_steps boolean; prep uuid[]; heat uuid[];
begin
  perform garage_payroll.require_owner();
  select status into order_status from public.garage_orders where id=p_order_id;
  if not found or order_status='cancelled' then return '{"applicable":false}'::jsonb; end if;
  if exists(select from garage_payroll.legacy_orders where id=p_order_id) then return '{"applicable":false,"historical":true}'::jsonb; end if;
  select * into prior from garage_payroll.revisions where order_id=p_order_id order by version desc limit 1;
  lines:=case when order_status='closed' then prior.result->'lines' end;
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
  -- A closed calculation is a snapshot. Explicit edits use its saved formula and prices.
  if order_status='closed' and prior.result is not null then
    state:=prior.result;
  else
    state:=garage_payroll.calculate_current(p_order_id,prior,prep,heat,order_status='closed');
  end if;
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
  if current_view->>'formula_version'='2' then
    next_result:=garage_payroll.calculate(current_view->'lines',ordered_prep,ordered_heat,ordered_amounts,
      p_reserve_kopeks,p_additional_kopeks,(current_view->>'closed')::boolean,(current_view->>'basis_kopeks')::bigint,
      (current_view->>'wrapping_basis_kopeks')::bigint,(current_view->>'reserve_basis_kopeks')::bigint);
  else
    next_result:=garage_payroll.calculate(current_view->'lines',ordered_prep,ordered_heat,ordered_amounts,
      p_reserve_kopeks,p_additional_kopeks,(current_view->>'closed')::boolean,(current_view->>'basis_kopeks')::bigint);
  end if;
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
  return garage_payroll.calculate_current(p_order_id,prior,prep,heat,true);
end $$;

create or replace function garage_payroll.on_close() returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare prior garage_payroll.revisions%rowtype; snapshot jsonb; prep uuid[]; heat uuid[];
begin
  perform pg_advisory_xact_lock_shared(1863854945,1);
  select * into prior from garage_payroll.revisions where order_id=new.id order by version desc limit 1;
  snapshot:=garage_payroll.closing_projection(new.id,prior);
  select array(select jsonb_array_elements_text(snapshot->'prep_ids')::uuid),
         array(select jsonb_array_elements_text(snapshot->'heat_ids')::uuid) into prep,heat;
  insert into garage_payroll.revisions(order_id,version,actor_id,operation,prep_ids,heat_ids,amounts,reserve_kopeks,additional_kopeks,
    frozen_lines,result) values(new.id,coalesce(prior.version,0)+1,auth.uid(),'close',prep,heat,
    coalesce(prior.amounts,'[]'),prior.reserve_kopeks,prior.additional_kopeks,snapshot->'lines',snapshot);
  return new;
end $$;

insert into public.garage_schema_migrations(version) values('20261207181430');
notify pgrst,'reload schema';
commit;
