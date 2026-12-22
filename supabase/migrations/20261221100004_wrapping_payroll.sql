begin;

-- Keep the role editor for pre-tracking orders. A migrated order with a saved
-- manual roster must not fall back to applying that roster to newly added work.
create or replace function garage_payroll.has_confirmed_wrapping_steps(p_order_id uuid)
returns boolean language sql stable set search_path=pg_catalog as $$
  select exists(select from public.garage_order_tasks
    where order_id=p_order_id and work_code in ('OPS_PREP','OPS_HEAT') and status<>'cancelled')
    or exists(select from garage_board.wrapping_transition where order_id=p_order_id)
$$;

create or replace function garage_payroll.wrapping_step_ids(p_order_id uuid,p_code text)
returns uuid[] language sql stable set search_path=pg_catalog as $$
  select array(select distinct m.mechanic_id
    from public.garage_order_tasks t join garage_board.wrapping_marks m on m.task_id=t.id
    where t.order_id=p_order_id and t.status<>'cancelled'
      and m.stage=case p_code when 'OPS_PREP' then 'prep' when 'OPS_HEAT' then 'heat' end
    order by m.mechanic_id)
$$;

-- Freeze the assigned crew with each line. Older snapshots have no stage_members
-- field: their original per-order roles remain the source for explicit corrections.
create function garage_payroll.stage_members(p_task_id uuid)
returns jsonb language sql stable set search_path=pg_catalog as $$
  select coalesce(jsonb_object_agg(stage,crew),'{}'::jsonb) from (
    select stage, jsonb_agg(mechanic_id order by mechanic_id) crew
    from garage_board.wrapping_marks where task_id=p_task_id group by stage
  ) by_stage
$$;

-- Round 3% once per stage. Allocate the last kopeks by largest fractional
-- remainder, then rotate the indivisible kopeks among identical ordered crews.
-- A crew marking every task receives exactly the former aggregate allocation.
create function garage_payroll.stage_shares(lines jsonb,prep uuid[],heat uuid[])
returns table(task_id uuid,stage text,mechanic_id uuid,kopeks bigint)
language sql immutable set search_path=pg_catalog as $$
  with selected as (
    select (line->>'task_id')::uuid task_id, kind.stage,
      (line->>'basis_kopeks')::numeric * 3 / 100 as exact_amount,
      case when line ? 'stage_members' then
        array(select distinct id::uuid from jsonb_array_elements_text(line->'stage_members'->kind.stage) a(id) order by 1)
      else kind.workers end as crew
    from jsonb_array_elements(lines) line
      cross join (values('prep',prep),('heat',heat)) kind(stage,workers)
    where (line->>'wrapping')::boolean and nullif(line->'manual_shares','null'::jsonb) is null
  ), per_stage as (
    select *,cardinality(crew) as members, floor(exact_amount)::bigint as whole,
      row_number() over(partition by stage order by exact_amount-floor(exact_amount) desc nulls last,task_id) as rank,
      round(sum(exact_amount) over pool)-sum(floor(exact_amount)) over pool as spare
    from selected where cardinality(crew)>0 window pool as (partition by stage)
  ), allocated as (
    select *,whole+(rank<=spare)::integer as amount from per_stage
  ), rotating as (
    select *,coalesce(sum(amount%members) over(partition by stage,crew order by task_id
      rows between unbounded preceding and 1 preceding),0)::bigint % members as start_at from allocated
  )
  select t.task_id,t.stage,p.id,t.amount/t.members+
    ((p.pos-1+t.members-t.start_at)%t.members<t.amount%t.members)::integer
  from rotating t cross join lateral unnest(t.crew) with ordinality p(id,pos)
$$;
revoke all on function garage_payroll.stage_members(uuid),garage_payroll.stage_shares(jsonb,uuid[],uuid[])
  from public,anon,authenticated,service_role;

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
      round(w.basis_kopeks::numeric*p.rate_bp/10000)::bigint as payout_kopeks
    from work w cross join lateral jsonb_to_recordset(w.line->'people') p(mechanic_id uuid,name text,rate_bp integer)
    where w.manual_shares is null
  ), credits as materialized (
    select * from garage_payroll.stage_shares(lines,prep,heat)
  ), earnings as (
    select mechanic_id,payout_kopeks as direct,0::bigint as stage,0::bigint as manual from main_accruals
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
          'rate_bp',m.rate_bp,'payout_kopeks',m.payout_kopeks) order by m.mechanic_id)
          from main_accruals m where m.task_id=w.task_id),'[]')) end
      order by w.work_date,w.task_id) from work w),'[]'),
    'prep_ids',prep,'heat_ids',heat,
    'stage_shares',coalesce((select jsonb_agg(to_jsonb(c) order by task_id,stage,mechanic_id) from credits c),'[]'::jsonb),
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
create or replace function garage_payroll.calculate_current(p_order_id uuid,prior garage_payroll.revisions,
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
      ||case when p.wrapping and garage_payroll.has_confirmed_wrapping_steps(p_order_id)
        then jsonb_build_object('stage_members',garage_payroll.stage_members(p.task_id)) else '{}'::jsonb end
      order by l.position nulls last,p.task_id),'[]') as work
    from jsonb_array_elements(garage_payroll.work_lines(p_order_id,null)) with ordinality l(line,position)
    join prices p on p.task_id=(l.line->>'task_id')::uuid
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

insert into public.garage_schema_migrations(version) values('20261221100004');
notify pgrst,'reload schema';
commit;
