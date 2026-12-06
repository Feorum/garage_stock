begin;

-- Match Cyrillic consistently, including installations with C locale.
create function garage_custom.fold_name(v text) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select lower(translate(regexp_replace(v,'^[[:space:]]+|[[:space:]]+$','','g'),
    'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ','абвгдеёжзийклмнопрстуфхцчшщъыьэюя'))
$$;
revoke all on function garage_custom.fold_name(text) from public,anon,authenticated,service_role;

-- Keep exact, owner-only per-work payment assignments within each custom order.
-- Old clients that omit works retain the existing data and their retry receipts.
alter table garage_custom.orders add column works jsonb not null default '[]'::jsonb
  check (jsonb_typeof(works)='array');

create function garage_custom.services_have_wrapping(services text) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select exists (select from regexp_split_to_table(garage_custom.fold_name(services), E'\\n') as lines(line)
    where line ~* '(^|[^а-яё])(оклейка|поклейка)([^а-яё]|$)'
      and line !~* '(^|[^а-яё])(без|не)[[:space:]]+(оклейк|поклейк)')
$$;
revoke all on function garage_custom.services_have_wrapping(text) from public,anon,authenticated,service_role;

create function garage_custom.normalize_works(input jsonb, prior jsonb, services text) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare work jsonb; payment jsonb; prepared jsonb:='[]'; pays jsonb;
  work_ids uuid[]:='{}'; mechanic_ids uuid[];
  work_id uuid; mechanic_id uuid; saved_name text; work_name text; kind text;
  wrapping boolean; has_wrapping boolean:=garage_custom.services_have_wrapping(services);
  preparation_id constant uuid:='00000000-0000-4000-8000-000000000001';
  heat_id constant uuid:='00000000-0000-4000-8000-000000000002';
begin
  if jsonb_typeof(input) is distinct from 'array' or jsonb_array_length(input)>102 then
    raise exception using errcode='22023',message='Invalid custom works.';
  end if;
  for work in select value from jsonb_array_elements(input) loop
    if jsonb_typeof(work) is distinct from 'object'
      or not (work ?& array['id','name','kind','wrapping','payments'])
      or (work - array['id','name','kind','wrapping','payments']) <> '{}'::jsonb
      or jsonb_typeof(work->'id') is distinct from 'string'
      or (work->>'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or jsonb_typeof(work->'name') is distinct from 'string'
      or length(regexp_replace(work->>'name','^[[:space:]]+|[[:space:]]+$','','g')) not between 1 and 240
      or jsonb_typeof(work->'kind') is distinct from 'string'
      or work->>'kind' not in ('work','preparation','heat')
      or jsonb_typeof(work->'wrapping') is distinct from 'boolean'
      or jsonb_typeof(work->'payments') is distinct from 'array'
      or jsonb_array_length(work->'payments')>50 then
      raise exception using errcode='22023',message='Invalid custom work.';
    end if;
    work_id := (work->>'id')::uuid; kind := work->>'kind'; wrapping := (work->>'wrapping')::boolean;
    work_name := regexp_replace(work->>'name','^[[:space:]]+|[[:space:]]+$','','g');
    if (kind='work' and garage_custom.fold_name(work_name) in ('подготовка','загрев')) or work_id=any(work_ids) or (kind='preparation')<>(work_id=preparation_id)
      or (kind='heat')<>(work_id=heat_id) or (kind<>'work' and wrapping) then
      raise exception using errcode='22023',message='Duplicate or invalid custom work.';
    end if;
    if kind='preparation' then work_name:='Подготовка'; end if;
    if kind='heat' then work_name:='Загрев'; end if;
    work_ids := array_append(work_ids,work_id);
    has_wrapping := has_wrapping or wrapping or garage_custom.services_have_wrapping(work_name);
    mechanic_ids := '{}'; pays := '[]';
    for payment in select value from jsonb_array_elements(work->'payments') loop
      if jsonb_typeof(payment) is distinct from 'object'
        or not (payment ?& array['mechanic_id','kopeks'])
        or (payment - array['mechanic_id','kopeks','name']) <> '{}'::jsonb
        or jsonb_typeof(payment->'mechanic_id') is distinct from 'string'
        or (payment->>'mechanic_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or jsonb_typeof(payment->'kopeks') is distinct from 'number'
        or (payment->>'kopeks') !~ '^(0|[1-9][0-9]{0,11})$' then
        raise exception using errcode='22023',message='Invalid custom work payment.';
      end if;
      mechanic_id := (payment->>'mechanic_id')::uuid;
      if mechanic_id=any(mechanic_ids) then
        raise exception using errcode='22023',message='Duplicate mechanic for custom work.';
      end if;
      mechanic_ids := array_append(mechanic_ids,mechanic_id);
      -- Preserve the exact name attached to an existing assignment through profile edits and deactivation.
      select pp->>'name' into saved_name from jsonb_array_elements(prior) ww
        cross join lateral jsonb_array_elements(ww->'payments') pp
        where ww->>'id'=work_id::text and pp->>'mechanic_id'=mechanic_id::text;
      if saved_name is null then
        select p.name into saved_name from public.profiles p where p.id=mechanic_id and p.role='mechanic' and p.active;
      end if;
      if saved_name is null then
        raise exception using errcode='22023',message='Unknown or inactive mechanic for custom work.';
      end if;
      pays := pays || jsonb_build_array(jsonb_build_object('mechanic_id',mechanic_id,'name',saved_name,
        'kopeks',(payment->>'kopeks')::bigint));
    end loop;
    prepared := prepared || jsonb_build_array(jsonb_build_object('id',work_id,'name',work_name,
      'kind',kind,'wrapping',wrapping,'payments',pays));
  end loop;
  if (select count(*) from jsonb_array_elements(prepared) w where w->>'kind'='work')>100 then
    raise exception using errcode='22023',message='Too many custom works.';
  end if;
  if has_wrapping and not (preparation_id=any(work_ids)) then
    prepared := prepared || jsonb_build_array(jsonb_build_object('id',preparation_id,'name','Подготовка',
      'kind','preparation','wrapping',false,'payments','[]'::jsonb));
  end if;
  if has_wrapping and not (heat_id=any(work_ids)) then
    prepared := prepared || jsonb_build_array(jsonb_build_object('id',heat_id,'name','Загрев',
      'kind','heat','wrapping',false,'payments','[]'::jsonb));
  end if;
  if not has_wrapping then
    select coalesce(jsonb_agg(w order by n), '[]') into prepared
      from jsonb_array_elements(prepared) with ordinality a(w,n)
      where w->>'kind'='work' or w->'payments'<>'[]'::jsonb;
  end if;
  return prepared;
end $$;
revoke all on function garage_custom.normalize_works(jsonb,jsonb,text) from public,anon,authenticated,service_role;

create or replace function garage_custom.save_order(p_order_id uuid,p_expected_version integer,p_order jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid := public.garage_lock_actor(); payload jsonb; receipt jsonb; saved_id uuid;
  vehicle_input text := btrim(p_order->>'vehicle');
  visit_input date; prior_works jsonb := '[]'::jsonb; works_input jsonb; prior_services text;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  payload := jsonb_build_object('action','custom_order','order_id',p_order_id,'version',p_expected_version,'order',p_order);
  receipt := public.garage_begin_request(p_request_id,payload);
  if receipt is not null then return receipt; end if;

  if jsonb_typeof(p_order) is distinct from 'object'
    or not (p_order ?& array['vehicle','services','visit_date','status','customer_kopeks','payments','allocations'])
    or (p_order - array['vehicle','services','visit_date','status','customer_kopeks','payments','allocations','works']) <> '{}'::jsonb
    or jsonb_typeof(p_order->'vehicle') is distinct from 'string' or length(vehicle_input) not between 1 and 240
    or jsonb_typeof(p_order->'services') is distinct from 'string' or length(p_order->>'services')>12000
    or jsonb_typeof(p_order->'visit_date') is distinct from 'string' or (p_order->>'visit_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or jsonb_typeof(p_order->'status') is distinct from 'string' or p_order->>'status' not in ('open','closed')
    or (p_order->'customer_kopeks' <> 'null'::jsonb and (jsonb_typeof(p_order->'customer_kopeks') <> 'number'
      or p_order->>'customer_kopeks' !~ '^(0|[1-9][0-9]{0,11})$'))
    or not garage_custom.valid_amounts(p_order->'payments') or not garage_custom.valid_amounts(p_order->'allocations') then
    raise exception using errcode='22023',message='Invalid custom order.';
  end if;
  visit_input := (p_order->>'visit_date')::date;
  if p_order_id is not null then
    select o.works,o.services into prior_works,prior_services from garage_custom.orders o
      where o.id=p_order_id and o.owner_id=actor and o.deleted_at is null and o.version=p_expected_version for update;
    if not found then
      if exists(select from garage_custom.orders o where o.id=p_order_id and o.owner_id=actor) then
        raise exception using errcode='40001',message='Order version changed.';
      end if;
      raise exception using errcode='42501',message='Order unavailable.';
    end if;
  end if;
  works_input := garage_custom.normalize_works(
    case when p_order ? 'works' then p_order->'works' else prior_works end, prior_works,
    case when prior_works='[]' and coalesce(p_order->'works','[]')='[]' and prior_services=p_order->>'services'
      then '' else p_order->>'services' end
  );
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
    insert into garage_custom.orders(owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works)
      values(actor,vehicle_input,p_order->>'services',visit_input,p_order->>'status',(p_order->>'customer_kopeks')::bigint,
             p_order->'payments',p_order->'allocations',works_input) returning id into saved_id;
  else
    update garage_custom.orders set vehicle=vehicle_input, services=p_order->>'services', visit_date=visit_input,
      status=p_order->>'status', customer_kopeks=(p_order->>'customer_kopeks')::bigint, payments=p_order->'payments',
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

insert into public.garage_schema_migrations(version) values('20261206110002');
notify pgrst, 'reload schema';
commit;
