begin;

-- A confirmed accrual calculation belongs to one app order. Cash-flow events
-- and document amounts retain their own lifecycle. Permanent deletion of the
-- underlying order also removes its calculation, like other private order data.
create schema garage_results;
revoke all on schema garage_results from public, anon, authenticated, service_role;
grant usage on schema garage_results to authenticated;

create table garage_results.orders (
  standard_order_id uuid unique references public.garage_orders(id) on delete cascade,
  custom_order_id uuid unique references garage_custom.orders(id) on delete cascade,
  version integer not null check (version > 0),
  work_date date not null check (work_date between date '0001-01-01' and date '9999-12-31'),
  revenue_kopeks bigint check (revenue_kopeks between 0 and 999999999999),
  consumables_kopeks bigint check (consumables_kopeks between 0 and 999999999999),
  tint_payee text,
  tint_kopeks bigint check (tint_kopeks between 0 and 999999999999),
  labor_kopeks bigint check (labor_kopeks between 0 and 999999999999),
  rent_kopeks bigint check (rent_kopeks between 0 and 999999999999),
  other_kopeks bigint check (other_kopeks between 0 and 999999999999),
  updated_at timestamptz not null default clock_timestamp(),
  updated_by uuid not null,
  check (num_nonnulls(standard_order_id, custom_order_id) = 1),
  check (num_nonnulls(tint_payee,tint_kopeks) in (0,2))
);
create index garage_order_results_work_date on garage_results.orders(work_date);
alter table garage_results.orders enable row level security;
revoke all on garage_results.orders from public, anon, authenticated, service_role;

create table garage_results.terms (
  singleton boolean primary key default true check (singleton),
  version integer not null check (version >= 0),
  tint_payee text check (length(btrim(tint_payee)) between 1 and 120),
  tint_kopeks bigint check (tint_kopeks between 0 and 999999999999),
  geely_film_kopeks bigint check (geely_film_kopeks between 0 and 999999999999),
  custom_film_kopeks bigint check (custom_film_kopeks between 0 and 999999999999),
  check (num_nonnulls(tint_payee,tint_kopeks) in (0,2))
);
-- Empty version zero also provides the serialization lock before initial setup.
insert into garage_results.terms(version) values(0);
alter table garage_results.terms enable row level security;
revoke all on garage_results.terms from public, anon, authenticated, service_role;

create function garage_results.read_terms() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  return (select to_jsonb(t)-'singleton' from garage_results.terms t);
end $$;

create function garage_results.save_terms(p_expected_version integer,p_terms jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  fields constant text[] := array['tint_payee','tint_kopeks','geely_film_kopeks','custom_film_kopeks'];
  prior garage_results.terms%rowtype;
  saved garage_results.terms%rowtype;
  payload jsonb;
  receipt jsonb;
  input jsonb;
begin
  perform public.garage_lock_actor();
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_expected_version is null or p_expected_version<0 or p_request_id is null
    or jsonb_typeof(p_terms) is distinct from 'object' or not (p_terms ?& fields) or p_terms-fields<>'{}' then
    raise exception using errcode='22023',message='Invalid order result terms.';
  end if;
  if (p_terms->'tint_payee'<>'null' and (jsonb_typeof(p_terms->'tint_payee')<>'string'
        or length(btrim(p_terms->>'tint_payee')) not between 1 and 120))
    or ((p_terms->>'tint_payee' is null)<>(p_terms->>'tint_kopeks' is null))
    or exists (select from jsonb_each(p_terms-'tint_payee') item
      where item.value<>'null' and (jsonb_typeof(item.value)<>'number' or item.value::text !~ '^(0|[1-9][0-9]{0,11})$'))
  then
    raise exception using errcode='22023',message='Invalid order result terms.';
  end if;
  input := p_terms||jsonb_build_object('tint_payee',btrim(p_terms->>'tint_payee'));
  payload := jsonb_build_object('operation','save_order_result_terms','version',p_expected_version,'terms',input);
  receipt := public.garage_begin_request(p_request_id,payload);
  if receipt is not null then return receipt; end if;
  select * into strict prior from garage_results.terms for update;
  if prior.version<>p_expected_version then
    raise exception using errcode='40001',message='Order result terms changed.';
  end if;
  if to_jsonb(prior)-'version'-'singleton'=input then
    return public.garage_finish_request(p_request_id,payload,to_jsonb(prior)-'singleton');
  end if;
  update garage_results.terms set version=prior.version+1,tint_payee=input->>'tint_payee',
    tint_kopeks=(input->>'tint_kopeks')::bigint,geely_film_kopeks=(input->>'geely_film_kopeks')::bigint,
    custom_film_kopeks=(input->>'custom_film_kopeks')::bigint returning * into saved;
  return public.garage_finish_request(p_request_id,payload,to_jsonb(saved)-'singleton');
end $$;

create function garage_results.order_choices(p_query text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare term text := lower(btrim(coalesce(p_query,'')));
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if length(term)>120 then raise exception using errcode='22023',message='Search is too long.'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(choice) order by choice.order_date desc,choice.order_number,choice.order_id),'[]')
    from (
      select * from (
        select id order_id,false custom,vehicle,order_number,
          coalesce(planned_date,due_date,(created_at at time zone 'Europe/Minsk')::date) order_date,
          deleted_at is not null archived
        from public.garage_orders
        where term='' or strpos(lower(concat_ws(' ',vehicle,vin,order_number)),term)>0
        union all
        select id,true,vehicle,null,visit_date,deleted_at is not null
        from garage_custom.orders
        where owner_id=auth.uid() and (term='' or strpos(lower(vehicle),term)>0)
      ) relevant order by order_date desc,order_number,order_id limit 60
    ) choice);
end $$;

create function garage_results.order_value(p_row garage_results.orders) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select to_jsonb(p_row)-array['standard_order_id','custom_order_id','updated_at','updated_by']
    ||jsonb_build_object(
      'after_consumables_kopeks',p_row.revenue_kopeks-p_row.consumables_kopeks,
      'tint_assigned',p_row.tint_kopeks is not null,
      'total_labor_kopeks',p_row.labor_kopeks+coalesce(p_row.tint_kopeks,0),
      'result_kopeks',p_row.revenue_kopeks-p_row.consumables_kopeks-p_row.labor_kopeks-p_row.rent_kopeks-p_row.other_kopeks
        -coalesce(p_row.tint_kopeks,0))
$$;

create function garage_results.read_order(p_order_id uuid,p_custom boolean) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  custom_order garage_custom.orders%rowtype;
  standard_order public.garage_orders%rowtype;
  saved garage_results.orders%rowtype;
  reference_revenue bigint;
  reference_film bigint;
  reference_labor bigint;
  separate_custom_amounts boolean := false;
  reference_date date;
  reference_pricing_revision jsonb;
  reference_film_revision jsonb;
  issued boolean := false;
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_custom is true then
    select * into custom_order from garage_custom.orders where id=p_order_id and owner_id=auth.uid();
    if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
    select * into saved from garage_results.orders where custom_order_id=p_order_id;
    reference_revenue := custom_order.customer_kopeks;
    separate_custom_amounts := custom_order.payments<>'[]';
    if custom_order.status='closed' and custom_order.works<>'[]'
      and not exists(select from jsonb_array_elements(custom_order.works) w where w->'payments'='[]') then
      select sum((pay->>'kopeks')::bigint)::bigint into reference_labor
      from jsonb_array_elements(custom_order.works) w
      cross join lateral jsonb_array_elements(w->'payments') pay;
    end if;
  elsif p_custom is false then
    select * into standard_order from public.garage_orders where id=p_order_id;
    if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
    select * into saved from garage_results.orders where standard_order_id=p_order_id;
    select a.amount_kopeks,true into reference_revenue,issued
    from garage_act.documents d
    left join garage_act.issued_amounts a using(order_id)
    where d.order_id=p_order_id;
    select response into reference_film_revision from garage_pay.film_revisions
      where order_id=p_order_id order by version desc limit 1;
    if reference_film_revision->>'mode'='order' then
      reference_film := (reference_film_revision->>'amount_kopeks')::bigint;
    elsif reference_film_revision->>'mode'='works' then
      select case when count(*)=count(amount) then sum(amount)::bigint end into reference_film
      from (
        select (reference_film_revision->'work_amounts'->>t.id::text)::bigint amount
        from public.garage_order_tasks t where t.order_id=p_order_id and t.status<>'cancelled'
      ) amounts;
    end if;
    if standard_order.status='closed' then
      select (max(c.completed_at) at time zone 'Europe/Minsk')::date into reference_date
      from public.garage_task_completions c join public.garage_order_tasks t on t.id=c.task_id
      where c.order_id=p_order_id and t.status='completed';

      select result into reference_pricing_revision from garage_payroll.revisions
        where order_id=p_order_id order by version desc limit 1;
      if reference_pricing_revision->'closed'='true' and reference_pricing_revision->'people'<>'[]'
        and reference_pricing_revision->'missing_rates'='[]' and reference_pricing_revision->'missing_prices'='[]'
        and not exists (
          select from public.garage_order_tasks t
          where t.order_id=p_order_id and t.status<>'cancelled'
            and (t.status<>'completed' or not exists (
              select from jsonb_array_elements(reference_pricing_revision->'lines') l
              where l->>'task_id'=t.id::text and (l->'people'<>'[]' or l->'manual_shares'<>'null')
            ))
        ) then
        reference_labor := (reference_pricing_revision->>'total_kopeks')::bigint;
      end if;
    end if;
  else
    raise exception using errcode='22023',message='Choose an order type.';
  end if;
  return jsonb_build_object(
    'saved',case when saved.version is not null then garage_results.order_value(saved) end,
    'reference',jsonb_build_object(
      'work_date',reference_date,'revenue_kopeks',reference_revenue,'issued_act',coalesce(issued,false),
      'film_kopeks',reference_film,'labor_kopeks',reference_labor,'separate_custom_amounts',separate_custom_amounts));
end $$;

create function garage_results.month(p_month date) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_month is null or p_month not between date '0001-01-01' and date '9999-12-01'
    or extract(day from p_month)<>1 then
    raise exception using errcode='22023',message='Choose the first day of a month.';
  end if;
  return (select coalesce(jsonb_agg(garage_results.order_value(r)
    ||jsonb_build_object(
      'order_id',coalesce(o.id,c.id),'custom',c.id is not null,'vehicle',coalesce(o.vehicle,c.vehicle),
      'order_number',o.order_number,'archived',coalesce(o.deleted_at,c.deleted_at) is not null
    ) order by r.work_date desc,coalesce(o.id,c.id)),'[]')
    from garage_results.orders r
    left join public.garage_orders o on o.id=r.standard_order_id
    left join garage_custom.orders c on c.id=r.custom_order_id and c.owner_id=auth.uid()
    where (o.id is not null or c.id is not null)
      and r.work_date>=p_month and r.work_date<p_month+interval '1 month');
end $$;

create function garage_results.save_order(
  p_order_id uuid,p_custom boolean,p_expected_version integer,p_result jsonb,p_request_id uuid,p_expected_terms_version integer default null
) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor uuid := public.garage_lock_actor();
  fields constant text[] := array['work_date','revenue_kopeks','consumables_kopeks','labor_kopeks','rent_kopeks','other_kopeks'];
  next garage_results.orders%rowtype;
  prior garage_results.orders%rowtype;
  terms garage_results.terms%rowtype;
  confirmed jsonb;
  payload jsonb;
  receipt jsonb;
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_order_id is null or p_custom is null or p_request_id is null or p_expected_version is null or p_expected_version<0 or p_expected_terms_version<0
    or jsonb_typeof(p_result) is distinct from 'object' or not (p_result ?& fields) or p_result-fields-'tint_assigned'<>'{}'
    or (p_result ? 'tint_assigned' and jsonb_typeof(p_result->'tint_assigned')<>'boolean')
    or jsonb_typeof(p_result->'work_date') is distinct from 'string' or p_result->>'work_date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or exists (
      select from jsonb_each(p_result-'work_date'-'tint_assigned') item
      where item.value<>'null' and (jsonb_typeof(item.value)<>'number' or item.value::text !~ '^(0|[1-9][0-9]{0,11})$')
    ) then
    raise exception using errcode='22023',message='Invalid order result.';
  end if;
  confirmed := '{"tint_assigned":false}'::jsonb||p_result;
  payload := jsonb_build_object('operation','save_order_result','order_id',p_order_id,'custom',p_custom,
    'version',p_expected_version,'result',confirmed,'terms_version',p_expected_terms_version);
  receipt := public.garage_begin_request(p_request_id,payload);

  if p_custom then
    perform 1 from garage_custom.orders where id=p_order_id and owner_id=actor for update;
    if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
    next.custom_order_id := p_order_id;
    select * into prior from garage_results.orders where custom_order_id=p_order_id;
  else
    perform 1 from public.garage_orders where id=p_order_id for update;
    if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
    next.standard_order_id := p_order_id;
    select * into prior from garage_results.orders where standard_order_id=p_order_id;
  end if;
  if receipt is not null then return receipt; end if;

  if coalesce(prior.version,0)<>p_expected_version then
    raise exception using errcode='40001',message='Order result changed.';
  end if;
  if p_expected_terms_version is not null or
      ((confirmed->>'tint_assigned')::boolean and prior.tint_kopeks is null) then
    select * into strict terms from garage_results.terms for share;
    if terms.version is distinct from p_expected_terms_version then
      raise exception using errcode='40001',message='Order result terms changed.';
    end if;
  end if;
  if jsonb_build_object('work_date',prior.work_date,'revenue_kopeks',prior.revenue_kopeks,
      'consumables_kopeks',prior.consumables_kopeks,'labor_kopeks',prior.labor_kopeks,'rent_kopeks',prior.rent_kopeks,
      'other_kopeks',prior.other_kopeks,'tint_assigned',prior.tint_kopeks is not null)=confirmed then
    return public.garage_finish_request(p_request_id,payload,garage_results.order_value(prior));
  end if;
  next.work_date := (p_result->>'work_date')::date;
  next.revenue_kopeks := (p_result->>'revenue_kopeks')::bigint;
  next.consumables_kopeks := (p_result->>'consumables_kopeks')::bigint;
  if (confirmed->>'tint_assigned')::boolean then
    next.tint_kopeks := coalesce(prior.tint_kopeks,terms.tint_kopeks);
    next.tint_payee := coalesce(prior.tint_payee,terms.tint_payee);
    if next.tint_kopeks is null then raise exception using errcode='22023',message='Tint terms are unset.'; end if;
  end if;
  next.labor_kopeks := (p_result->>'labor_kopeks')::bigint;
  next.rent_kopeks := (p_result->>'rent_kopeks')::bigint;
  next.other_kopeks := (p_result->>'other_kopeks')::bigint;
  next.updated_by := actor;
  next.updated_at := clock_timestamp();
  next.version := coalesce(prior.version,0)+1;

  if prior.version is null then
    insert into garage_results.orders select (next).*;
  else
    update garage_results.orders
    set (version,work_date,revenue_kopeks,consumables_kopeks,tint_payee,tint_kopeks,labor_kopeks,rent_kopeks,other_kopeks,updated_at,updated_by)
      = (next.version,next.work_date,next.revenue_kopeks,next.consumables_kopeks,next.tint_payee,next.tint_kopeks,next.labor_kopeks,next.rent_kopeks,
        next.other_kopeks,next.updated_at,next.updated_by)
    where standard_order_id=next.standard_order_id or custom_order_id=next.custom_order_id;
  end if;
  return public.garage_finish_request(p_request_id,payload,garage_results.order_value(next));
end $$;

create function public.garage_order_result_choices(p_query text default '') returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_results.order_choices(p_query) $$;
create function public.garage_order_result(p_order_id uuid,p_custom boolean) returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_results.read_order(p_order_id,p_custom) $$;
create function public.garage_order_results(p_month date) returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_results.month(p_month) $$;
create function public.garage_save_order_result(
  p_order_id uuid,p_custom boolean,p_expected_version integer,p_result jsonb,p_request_id uuid,p_expected_terms_version integer default null
) returns jsonb language sql security invoker set search_path=pg_catalog as $$
  select garage_results.save_order(p_order_id,p_custom,p_expected_version,p_result,p_request_id,p_expected_terms_version)
$$;
create function public.garage_order_result_terms() returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_results.read_terms() $$;
create function public.garage_save_order_result_terms(p_expected_version integer,p_terms jsonb,p_request_id uuid) returns jsonb
language sql security invoker set search_path=pg_catalog as $$
  select garage_results.save_terms(p_expected_version,p_terms,p_request_id)
$$;
revoke all on all functions in schema garage_results from public,anon,authenticated,service_role;
revoke all on function public.garage_order_result_choices(text),public.garage_order_result(uuid,boolean),
  public.garage_order_results(date),public.garage_save_order_result(uuid,boolean,integer,jsonb,uuid,integer),
  public.garage_order_result_terms(),public.garage_save_order_result_terms(integer,jsonb,uuid)
  from public,anon,authenticated,service_role;
grant execute on function garage_results.order_choices(text),garage_results.read_order(uuid,boolean),garage_results.month(date),
  garage_results.save_order(uuid,boolean,integer,jsonb,uuid,integer),garage_results.read_terms(),
  garage_results.save_terms(integer,jsonb,uuid),
  public.garage_order_result_choices(text),public.garage_order_result(uuid,boolean),
  public.garage_order_results(date),public.garage_save_order_result(uuid,boolean,integer,jsonb,uuid,integer),
  public.garage_order_result_terms(),public.garage_save_order_result_terms(integer,jsonb,uuid) to authenticated;

insert into public.garage_schema_migrations(version) values('20261207161537');
notify pgrst,'reload schema';
commit;
