begin;

-- Cash movements are actual dated receipts and disbursements, independent of
-- price, payroll accrual, document status, work completion and sheet feedback.
create schema garage_cash;
revoke all on schema garage_cash from public, anon, authenticated, service_role;
grant usage on schema garage_cash to authenticated;

create table garage_cash.movements (
  id uuid primary key,
  kind text not null check (kind in ('customer_cash','mechanic','mechanic_unpaid','contractor','materials','rent','other')),
  moved_on date not null,
  amount_kopeks bigint not null check (amount_kopeks between 0 and 999999999999),
  method text not null check (method in ('cash','bank_byn','none')),
  order_id uuid,
  custom boolean not null,
  order_number text,
  vehicle text,
  mechanic_id uuid,
  payee text,
  note text not null check (length(note)<=500),
  known_customer_kopeks bigint check (known_customer_kopeks=amount_kopeks),
  confirmed_from_source boolean not null,
  recorded_by uuid not null,
  recorded_at timestamptz not null default clock_timestamp(),
  voided_at timestamptz,
  voided_by uuid,
  void_reason text,
  check ((order_id is not null)=(kind in ('customer_cash','mechanic','mechanic_unpaid','contractor'))),
  check ((vehicle is not null)=(order_id is not null)),
  check (not custom or order_id is not null),
  check ((amount_kopeks=0)=(kind='mechanic_unpaid') and (method='none')=(kind='mechanic_unpaid')),
  check ((mechanic_id is not null)=(kind in ('mechanic','mechanic_unpaid'))),
  check ((payee is not null)=(kind in ('mechanic','mechanic_unpaid','contractor'))),
  check (kind<>'customer_cash' or (method='cash' and (known_customer_kopeks is null)=confirmed_from_source)),
  check (kind='customer_cash' or (known_customer_kopeks is null and not confirmed_from_source)),
  check ((voided_at is not null)=(voided_by is not null)
    and (voided_at is not null)=(void_reason is not null)),
  check (void_reason is null or length(btrim(void_reason)) between 1 and 240)
);
-- Snapshot columns deliberately have no foreign key to a deletable order or
-- account. An accounting movement retains its original participant and vehicle.
alter table garage_cash.movements enable row level security;
revoke all on garage_cash.movements from public, anon, authenticated, service_role;
create unique index garage_one_cash_receipt_per_order
  on garage_cash.movements(custom,order_id) where kind='customer_cash' and voided_at is null;
create unique index garage_one_unpaid_mark_per_mechanic_order
  on garage_cash.movements(mechanic_id,custom,order_id) where kind='mechanic_unpaid' and voided_at is null;
create index garage_cash_movement_month on garage_cash.movements(moved_on desc);
create index garage_cash_own_payouts on garage_cash.movements(mechanic_id,moved_on desc)
  where kind in ('mechanic','mechanic_unpaid') and voided_at is null;

-- For the bank register's guarded write. Both writes lock the standard order
-- first. A cash receipt saved before a subsequent act still prevents bank reuse.
create function garage_act.has_cash_receipt(p_order_id uuid,p_custom boolean) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists (select from garage_cash.movements where
    order_id=p_order_id and custom=p_custom and kind='customer_cash' and voided_at is null)
$$;
revoke all on function garage_act.has_cash_receipt(uuid,boolean) from public, anon, authenticated, service_role;

create function garage_cash.entry_orders(p_kind text,p_query text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare needle text:=lower(btrim(coalesce(p_query,'')) collate pg_catalog."und-x-icu");
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_kind is null or p_kind not in ('customer_cash','mechanic','mechanic_unpaid','contractor') or length(needle)>120 then
    raise exception using errcode='22023',message='Invalid movement order search.';
  end if;
  return (select coalesce(jsonb_agg(to_jsonb(row) order by row.order_day desc,row.id),'[]'::jsonb) from (
    select o.id,false as custom,o.order_number as number,o.vehicle,
      coalesce(o.planned_date,o.due_date,(o.created_at at time zone 'Europe/Minsk')::date) as order_day,
      case when p_kind='customer_cash' then c.agreed_total_kopeks end as customer_kopeks
    from public.garage_orders o
    left join garage_pay.commercial_terms c on c.order_id=o.id and p_kind='customer_cash'
    where o.deleted_at is null
      and (needle='' or strpos(lower(concat_ws(' ',o.vehicle,o.order_number,o.vin) collate pg_catalog."und-x-icu"),needle)>0)
      and (p_kind<>'customer_cash' or
        (o.source='owner' and not exists(select from garage_act.documents d where d.order_id=o.id)
          and not garage_act.has_cash_receipt(o.id,false)))
    union all
    select o.id,true,null::text,o.vehicle,o.visit_date,
      case when p_kind='customer_cash' then o.customer_kopeks end
    from garage_custom.orders o
    where o.owner_id=auth.uid() and o.deleted_at is null
      and (needle='' or strpos(lower(o.vehicle collate pg_catalog."und-x-icu"),needle)>0)
      and (p_kind<>'customer_cash' or not garage_act.has_cash_receipt(o.id,true))
    order by order_day desc,id limit 40
  ) row);
end $$;

create function garage_cash.read_month(p_month date) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_month is null or p_month not between date '0001-01-01' and date '9999-12-01'
      or extract(day from p_month)<>1 then
    raise exception using errcode='22023',message='Choose a calendar month.';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',m.id,'kind',m.kind,'moved_on',m.moved_on,'amount_kopeks',m.amount_kopeks,'method',m.method,
    'order_id',m.order_id,'custom',m.custom,'order_number',m.order_number,'vehicle',m.vehicle,
    'order_available',case when m.custom then
      exists(select from garage_custom.orders o where o.id=m.order_id and o.owner_id=auth.uid() and o.deleted_at is null)
      else exists(select from public.garage_orders o where o.id=m.order_id and o.deleted_at is null) end,
    'payee',m.payee,'note',m.note,'voided_at',m.voided_at,'void_reason',m.void_reason
  ) order by m.moved_on desc,m.recorded_at desc,m.id),'[]'::jsonb)
  from garage_cash.movements m
  where m.moved_on>=p_month and m.moved_on<p_month + interval '1 month'
    and (not m.custom or m.recorded_by=auth.uid()));
end $$;

create function garage_cash.notify_mechanic(p_mechanic_id uuid) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  if p_mechanic_id is null then return; end if;
  perform pg_advisory_xact_lock(1734439521,1836214051);
  insert into public.garage_board_updates as board(recipient_id)
    select id from public.profiles where id=p_mechanic_id
    on conflict(recipient_id) do update set revision=board.revision+1;
end $$;

create function garage_cash.add_movement(
  p_request_id uuid,p_kind text,p_moved_on date,p_amount_kopeks bigint,p_method text,
  p_order_id uuid,p_custom boolean,p_mechanic_id uuid,p_contractor text,p_note text,p_confirmed_from_source boolean
) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor();
  customer_total bigint; snapshot_vehicle text; snapshot_number text; selected_payee text;
  previous garage_cash.movements%rowtype;
  contractor text:=nullif(btrim(coalesce(p_contractor,'')),'');
  note text:=btrim(coalesce(p_note,''));
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_request_id is null or p_kind is null or p_kind not in ('customer_cash','mechanic','mechanic_unpaid','contractor','materials','rent','other')
    or p_moved_on is null or p_moved_on not between date '0001-01-01' and (statement_timestamp() at time zone 'Europe/Minsk')::date
    or p_amount_kopeks is null or p_amount_kopeks not between 0 and 999999999999
    or (p_amount_kopeks=0)<>(p_kind='mechanic_unpaid')
    or p_method is null or p_method not in ('cash','bank_byn','none')
    or (p_method='none')<>(p_kind='mechanic_unpaid') or (p_kind='customer_cash' and p_method<>'cash')
    or p_custom is null or (p_custom and p_order_id is null)
    or (p_order_id is not null)<>(p_kind in ('customer_cash','mechanic','mechanic_unpaid','contractor'))
    or (p_mechanic_id is not null)<>(p_kind in ('mechanic','mechanic_unpaid')) or (contractor is not null)<>(p_kind='contractor')
    or length(note)>500 or length(contractor)>120
    or p_confirmed_from_source is null or (p_kind<>'customer_cash' and p_confirmed_from_source) then
    raise exception using errcode='22023',message='Invalid actual movement.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('garage-cash:'||p_request_id::text,0));
  select * into previous from garage_cash.movements where id=p_request_id;
  if found then
    if previous.recorded_by=actor and previous.kind=p_kind and previous.moved_on=p_moved_on
      and previous.amount_kopeks=p_amount_kopeks and previous.method=p_method
      and previous.order_id is not distinct from p_order_id and previous.custom=p_custom
      and previous.mechanic_id is not distinct from p_mechanic_id
      and (p_kind<>'contractor' or previous.payee=contractor) and previous.note=note
      and previous.confirmed_from_source=p_confirmed_from_source then
      return previous.id;
    end if;
    raise exception using errcode='22023',message='Movement request already used.';
  end if;

  if p_order_id is not null then
    if p_custom then
      select o.vehicle,o.customer_kopeks into snapshot_vehicle,customer_total
        from garage_custom.orders o where o.id=p_order_id and o.owner_id=actor and o.deleted_at is null for update;
    else
      select o.vehicle,o.order_number into snapshot_vehicle,snapshot_number
        from public.garage_orders o where o.id=p_order_id and o.deleted_at is null
          and (p_kind<>'customer_cash' or o.source='owner') for update;
    end if;
    if snapshot_vehicle is null then
      raise exception using errcode='22023',message='Movement order unavailable.';
    end if;
  end if;
  if p_kind='customer_cash' then
    if not p_custom then
      if exists(select from garage_act.documents where order_id=p_order_id) then
        raise exception using errcode='22023',message='Cash entry requires an order without an issued act.';
      end if;
      select agreed_total_kopeks into customer_total from garage_pay.commercial_terms where order_id=p_order_id;
    end if;
    if garage_act.has_cash_receipt(p_order_id,p_custom) then
      raise exception using errcode='23505',message='Cash receipt already entered for this order.';
    end if;
    if customer_total is not null then
      if customer_total<>p_amount_kopeks or p_confirmed_from_source then
        raise exception using errcode='40001',message='The known customer total changed or does not match.';
      end if;
    elsif not p_confirmed_from_source then
      raise exception using errcode='40001',message='Confirm the full cash receipt against the source.';
    end if;
  end if;
  if p_kind in ('mechanic','mechanic_unpaid') then
    select pr.name into selected_payee from public.profiles pr
      where pr.id=p_mechanic_id and pr.active and pr.role='mechanic' for share;
    if not found then
      raise exception using errcode='22023',message='Choose an active mechanic account.';
    end if;
  elsif p_kind='contractor' then
    selected_payee:=contractor;
  end if;
  insert into garage_cash.movements(id,kind,moved_on,amount_kopeks,method,order_id,custom,order_number,
      vehicle,mechanic_id,payee,note,known_customer_kopeks,confirmed_from_source,recorded_by)
    values(p_request_id,p_kind,p_moved_on,p_amount_kopeks,p_method,p_order_id,p_custom,snapshot_number,
      snapshot_vehicle,p_mechanic_id,selected_payee,note,
      case when p_kind='customer_cash' then customer_total end,p_confirmed_from_source,actor);
  perform garage_cash.notify_mechanic(p_mechanic_id);
  return p_request_id;
end $$;

create function garage_cash.void_movement(p_id uuid,p_reason text) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); previous garage_cash.movements%rowtype;
  why text:=btrim(coalesce(p_reason,''));
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_id is null or length(why) not between 1 and 240 then
    raise exception using errcode='22023',message='Provide a movement and reason.';
  end if;
  select * into previous from garage_cash.movements
    where id=p_id and (not custom or recorded_by=actor) for update;
  if not found then
    raise exception using errcode='22023',message='Movement unavailable.';
  end if;
  if previous.voided_at is not null then
    if previous.voided_by=actor and previous.void_reason=why then return p_id; end if;
    raise exception using errcode='40001',message='Movement was already voided.';
  end if;
  update garage_cash.movements set voided_at=clock_timestamp(),voided_by=actor,void_reason=why where id=p_id;
  perform garage_cash.notify_mechanic(previous.mechanic_id);
  return p_id;
end $$;

create function garage_cash.my_payouts() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare actor uuid:=auth.uid();
begin
  if not exists(select from public.profiles where id=actor and active and role='mechanic') then
    raise exception using errcode='42501',message='Active mechanic access required.';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'order_id',m.order_id,'custom',m.custom,'vehicle',m.vehicle,'paid_on',m.moved_on,'amount_kopeks',m.amount_kopeks
  ) order by m.moved_on desc,m.recorded_at desc,m.id),'[]'::jsonb)
  from garage_cash.movements m where m.kind='mechanic' and m.mechanic_id=actor and m.voided_at is null);
end $$;

create function garage_cash.my_unpaid_marks() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare actor uuid:=auth.uid();
begin
  if not exists(select from public.profiles where id=actor and active and role='mechanic') then
    raise exception using errcode='42501',message='Active mechanic access required.';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'order_id',m.order_id,'custom',m.custom,'vehicle',m.vehicle,'marked_on',m.moved_on
  ) order by m.moved_on desc,m.id),'[]'::jsonb)
  from garage_cash.movements m where m.kind='mechanic_unpaid' and m.mechanic_id=actor and m.voided_at is null);
end $$;

create function public.garage_cash_entry_orders(p_kind text,p_query text) returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_cash.entry_orders(p_kind,p_query) $$;
create function public.garage_cash_movements(p_month date) returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_cash.read_month(p_month) $$;
create function public.garage_add_cash_movement(
  p_request_id uuid,p_kind text,p_moved_on date,p_amount_kopeks bigint,p_method text,
  p_order_id uuid,p_custom boolean,p_mechanic_id uuid,p_contractor text,p_note text,p_confirmed_from_source boolean
) returns uuid language sql security invoker set search_path=pg_catalog as $$
  select garage_cash.add_movement(p_request_id,p_kind,p_moved_on,p_amount_kopeks,p_method,
    p_order_id,p_custom,p_mechanic_id,p_contractor,p_note,p_confirmed_from_source)
$$;
create function public.garage_void_cash_movement(p_id uuid,p_reason text) returns uuid
language sql security invoker set search_path=pg_catalog as $$ select garage_cash.void_movement(p_id,p_reason) $$;
create function public.garage_my_cash_payouts() returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_cash.my_payouts() $$;

create function public.garage_my_unpaid_marks() returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_cash.my_unpaid_marks() $$;

revoke all on all functions in schema garage_cash from public, anon, authenticated, service_role;
revoke all on function public.garage_cash_entry_orders(text,text),public.garage_cash_movements(date),
  public.garage_add_cash_movement(uuid,text,date,bigint,text,uuid,boolean,uuid,text,text,boolean),
  public.garage_void_cash_movement(uuid,text),public.garage_my_cash_payouts(),public.garage_my_unpaid_marks() from public, anon, authenticated, service_role;
grant execute on function garage_cash.entry_orders(text,text),garage_cash.read_month(date),
  garage_cash.add_movement(uuid,text,date,bigint,text,uuid,boolean,uuid,text,text,boolean),
  garage_cash.void_movement(uuid,text),garage_cash.my_payouts(),garage_cash.my_unpaid_marks(),
  public.garage_cash_entry_orders(text,text),public.garage_cash_movements(date),
  public.garage_add_cash_movement(uuid,text,date,bigint,text,uuid,boolean,uuid,text,text,boolean),
  public.garage_void_cash_movement(uuid,text),public.garage_my_cash_payouts(),public.garage_my_unpaid_marks() to authenticated;

-- Only explicitly identified people can receive a personal statement. Free-text
-- recipients and historical worksheet names cannot establish account ownership.
create function garage_pay.my_statement() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare person uuid:=auth.uid(); accruals jsonb;
begin
  if not exists(select from public.profiles where id=person and active and role='mechanic') then
    raise exception using errcode='42501',message='Active mechanic required.';
  end if;
  with newest as (
    select distinct on (r.order_id) r.order_id,r.result from garage_payroll.revisions r
    join public.garage_orders o on o.id=r.order_id and o.status='closed'
    where not exists(select from garage_payroll.legacy_orders l where l.id=o.id)
    order by r.order_id,r.version desc
  ), shares as (
    select n.order_id,false as custom,o.vehicle,(p->>'kopeks')::bigint as amount
      from newest n join public.garage_orders o on o.id=n.order_id
      cross join lateral jsonb_array_elements(n.result->'people') p where p->>'mechanic_id'=person::text
    union all
    select o.id,false,o.vehicle,(s->>'kopeks')::bigint
      from garage_payroll.legacy_orders l join public.garage_orders o on o.id=l.id
      join public.garage_order_tasks t on t.order_id=o.id and t.status='completed'
      join garage_pay.items i on i.task_id=t.id join garage_pay.revisions r on r.task_id=i.task_id and r.version=i.version
      cross join lateral jsonb_array_elements(r.shares) s where s->>'mechanic_id'=person::text
    union all
    select o.id,true,o.vehicle,(p->>'kopeks')::bigint from garage_custom.orders o
      cross join lateral jsonb_array_elements(o.works) w
      cross join lateral jsonb_array_elements(w->'payments') p
      where o.status='closed' and p->>'mechanic_id'=person::text
  ), per_visit as (
    select order_id,custom,vehicle,case when count(amount)=count(*) then sum(amount)::bigint end as accrued_kopeks
      from shares group by order_id,custom,vehicle
  )
  select coalesce(jsonb_agg(to_jsonb(v) order by vehicle,order_id),'[]') into accruals from per_visit v;
  return jsonb_build_object('accruals',accruals,'payouts',public.garage_my_cash_payouts(),'unpaid',public.garage_my_unpaid_marks());
end $$;
create function public.garage_my_statement() returns jsonb language sql stable security invoker
  set search_path=pg_catalog as $$ select garage_pay.my_statement() $$;
revoke all on function garage_pay.my_statement(),public.garage_my_statement() from public,anon,authenticated,service_role;
grant execute on function garage_pay.my_statement(),public.garage_my_statement() to authenticated;

insert into public.garage_schema_migrations(version) values('20261207161823');
notify pgrst,'reload schema';
commit;
