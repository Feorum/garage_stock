begin;

-- Keep previously agreed customer amounts, including zero and unknown.
alter table garage_custom.orders add column customer_price_mode text not null default 'manual'
  check (customer_price_mode in ('manual','works'));

create function garage_custom.normalize_priced_works(input jsonb, prior jsonb, services text) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare work_input jsonb; normalized jsonb; result jsonb;
begin
  if jsonb_typeof(input) is distinct from 'array' or jsonb_array_length(input)>102 then
    raise exception using errcode='22023',message='Invalid custom works.';
  end if;
  if exists (
    select from jsonb_array_elements(input) w
    where w->>'price_kopeks' is not null and (
      w->>'kind' is distinct from 'work'
      or jsonb_typeof(w->'price_kopeks') is distinct from 'number'
      or w->>'price_kopeks' !~ '^(0|[1-9][0-9]{0,11})$'
    )
  ) then
    raise exception using errcode='22023',message='Invalid custom work price.';
  end if;
  select coalesce(jsonb_agg(case when jsonb_typeof(w)='object' then w-'price_kopeks' else w end order by n),'[]')
    into work_input from jsonb_array_elements(input) with ordinality as a(w,n);

  normalized := garage_custom.normalize_works(work_input,prior,services);

  -- A supplied JSON null clears a price. Omission retains it by stable work ID.
  select coalesce(jsonb_agg(
    case when w->>'kind'='work' and price is not null then w || jsonb_build_object('price_kopeks',price)
      else w end order by n),'[]')
  into result
  from jsonb_array_elements(normalized) with ordinality as a(w,n)
  left join jsonb_array_elements(input) supplied on supplied->>'id'=w->>'id'
  left join jsonb_array_elements(prior) saved on saved->>'id'=w->>'id'
  cross join lateral (select coalesce(supplied->'price_kopeks',saved->'price_kopeks') as price) p;
  return result;
end $$;
revoke all on function garage_custom.normalize_priced_works(jsonb,jsonb,text) from public,anon,authenticated,service_role;

create or replace function garage_custom.save_order(p_order_id uuid,p_expected_version integer,p_order jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid := public.garage_lock_actor(); payload jsonb; receipt jsonb; saved_id uuid;
  vehicle_input text := btrim(p_order->>'vehicle');
  visit_input date; prior_works jsonb := '[]'::jsonb; works_input jsonb; prior_services text;
  price_mode text; prior_mode text; customer_total bigint; work_total bigint;
  input_customer_total bigint; prior_customer_total bigint;
  work_count integer; priced_count integer;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  payload := jsonb_build_object('action','custom_order','order_id',p_order_id,'version',p_expected_version,'order',p_order);
  receipt := public.garage_begin_request(p_request_id,payload);
  if receipt is not null then return receipt; end if;

  if jsonb_typeof(p_order) is distinct from 'object'
    or not (p_order ?& array['vehicle','services','visit_date','status','customer_kopeks','payments','allocations'])
    or (p_order - array['vehicle','services','visit_date','status','customer_kopeks','payments','allocations','works','customer_price_mode']) <> '{}'::jsonb
    or jsonb_typeof(p_order->'vehicle') is distinct from 'string' or length(vehicle_input) not between 1 and 240
    or jsonb_typeof(p_order->'services') is distinct from 'string' or length(p_order->>'services')>12000
    or jsonb_typeof(p_order->'visit_date') is distinct from 'string' or (p_order->>'visit_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or jsonb_typeof(p_order->'status') is distinct from 'string' or p_order->>'status' not in ('open','closed')
    or (p_order->'customer_kopeks' <> 'null'::jsonb and (jsonb_typeof(p_order->'customer_kopeks') <> 'number'
      or p_order->>'customer_kopeks' !~ '^(0|[1-9][0-9]{0,11})$'))
    or (p_order ? 'customer_price_mode' and (jsonb_typeof(p_order->'customer_price_mode') is distinct from 'string'
      or p_order->>'customer_price_mode' not in ('manual','works')))
    or not garage_custom.valid_amounts(p_order->'payments') or not garage_custom.valid_amounts(p_order->'allocations') then
    raise exception using errcode='22023',message='Invalid custom order.';
  end if;
  visit_input := (p_order->>'visit_date')::date;
  input_customer_total := (p_order->>'customer_kopeks')::bigint;
  if p_order_id is not null then
    select o.works,o.services,o.customer_price_mode,o.customer_kopeks
      into prior_works,prior_services,prior_mode,prior_customer_total from garage_custom.orders o
      where o.id=p_order_id and o.owner_id=actor and o.deleted_at is null and o.version=p_expected_version for update;
    if not found then
      if exists(select from garage_custom.orders o where o.id=p_order_id and o.owner_id=actor) then
        raise exception using errcode='40001',message='Order version changed.';
      end if;
      raise exception using errcode='42501',message='Order unavailable.';
    end if;
  end if;
  price_mode := coalesce(p_order->>'customer_price_mode',prior_mode,'manual');
  works_input := garage_custom.normalize_priced_works(
    case when p_order ? 'works' then p_order->'works' else prior_works end, prior_works,
    case when prior_works='[]' and coalesce(p_order->'works','[]')='[]' and prior_services=p_order->>'services'
      then '' else p_order->>'services' end
  );
  select count(*),count(w->>'price_kopeks'),coalesce(sum((w->>'price_kopeks')::bigint),0)
    into work_count,priced_count,work_total
    from jsonb_array_elements(works_input) w where w->>'kind'='work';
  if work_total>999999999999 then
    raise exception using errcode='22023',message='Total custom work price is out of range.';
  end if;
  customer_total := case
    when price_mode='manual' then input_customer_total
    when work_count>0 and work_count=priced_count then work_total
  end;

  -- Clients that omit pricing mode can still edit other fields. For calculated
  -- totals and saved line prices, the quoted total and work scope must agree.
  if not (p_order ? 'customer_price_mode') and (prior_mode='works' or exists (
    select from jsonb_array_elements(prior_works) w where w->>'price_kopeks' is not null
  )) and (
    input_customer_total is distinct from prior_customer_total
    or customer_total is distinct from prior_customer_total
    or exists (
      select from jsonb_array_elements(prior_works) as before_work(w)
      full join jsonb_array_elements(works_input) as after_work(w) on before_work.w->>'id'=after_work.w->>'id'
      where (before_work.w->>'kind'='work' or after_work.w->>'kind'='work') and (
        before_work.w->>'name' is distinct from after_work.w->>'name'
        or before_work.w->>'price_kopeks' is distinct from after_work.w->>'price_kopeks'
      )
    )
  ) then
    raise exception using errcode='40001',message='Order pricing changed. Reload the order.';
  end if;

  if p_order->>'status'='closed' and exists (
    select from jsonb_array_elements(works_input) w where w->'payments'='[]'
  ) then
    raise exception using errcode='22023',message='Confirm actual mechanics for every work before closing.';
  end if;
  if exists (select from jsonb_array_elements(works_input) w
      cross join lateral jsonb_array_elements(w->'payments') a
      left join public.profiles profile on profile.id=(a->>'mechanic_id')::uuid
      cross join jsonb_array_elements(p_order->'payments') p
      where garage_custom.fold_name(p->>'name') in (garage_custom.fold_name(a->>'name'),
        garage_custom.fold_name(profile.name))) then
    raise exception using errcode='22023',message='A work accrual cannot also be a general payment.';
  end if;
  if p_order_id is null then
    if p_expected_version is distinct from 0 then raise exception using errcode='40001',message='Order version changed.'; end if;
    insert into garage_custom.orders(owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works,customer_price_mode)
      values(actor,vehicle_input,p_order->>'services',visit_input,p_order->>'status',customer_total,
             p_order->'payments',p_order->'allocations',works_input,price_mode) returning id into saved_id;
  else
    update garage_custom.orders set vehicle=vehicle_input, services=p_order->>'services', visit_date=visit_input,
      status=p_order->>'status', customer_kopeks=customer_total, customer_price_mode=price_mode,
      payments=p_order->'payments',
      allocations=p_order->'allocations', works=works_input, version=version+1, updated_at=now()
      where id=p_order_id and owner_id=actor and version=p_expected_version returning id into saved_id;
    if saved_id is null then
      if exists(select 1 from garage_custom.orders where id=p_order_id and owner_id=actor) then
        raise exception using errcode='40001',message='Order version changed.';
      end if;
      raise exception using errcode='42501',message='Order unavailable.';
    end if;
  end if;
  return public.garage_finish_request(p_request_id,payload,garage_custom.read_orders(saved_id));
end $$;

insert into public.garage_schema_migrations(version) values('20261217171432');
notify pgrst, 'reload schema';
commit;
