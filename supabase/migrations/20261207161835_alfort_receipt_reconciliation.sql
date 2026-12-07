begin;

create table garage_act.alfort_receipts (
  id uuid primary key,
  received_on date not null,
  amount_kopeks bigint not null check (amount_kopeks between 1 and 9007199254740991),
  recorded_by uuid not null,
  recorded_at timestamptz not null default now()
);
-- Receipt lines survive order and document deletion. The invoice number is reserved permanently.
create table garage_act.alfort_receipt_lines (
  receipt_id uuid not null references garage_act.alfort_receipts(id),
  order_id uuid not null,
  number text not null,
  vehicle text not null,
  amount_kopeks bigint not null check (amount_kopeks > 0),
  prior_version integer not null check (prior_version >= 0),
  prior_channel text not null check (prior_channel in ('unknown','bank_byn')),
  prior_status text not null check (prior_status in ('unknown','unpaid')),
  primary key (receipt_id,order_id)
);
create index alfort_receipt_lines_order on garage_act.alfort_receipt_lines(order_id,number);
create table garage_act.alfort_receipt_cancellations (
  receipt_id uuid primary key references garage_act.alfort_receipts(id),
  recorded_by uuid not null,
  recorded_at timestamptz not null default now()
);
alter table garage_act.alfort_receipts enable row level security;
alter table garage_act.alfort_receipt_lines enable row level security;
alter table garage_act.alfort_receipt_cancellations enable row level security;
revoke all on garage_act.alfort_receipts,garage_act.alfort_receipt_lines,garage_act.alfort_receipt_cancellations
  from public,anon,authenticated,service_role;

create function garage_act.has_alfort_receipt(p_order_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists (
    select from garage_act.documents d
    join garage_act.alfort_receipt_lines l on l.order_id=d.order_id and l.number=d.number
    where d.order_id=p_order_id and not exists (
      select from garage_act.alfort_receipt_cancellations c where c.receipt_id=l.receipt_id
    )
  )
$$;
revoke all on function garage_act.has_alfort_receipt(uuid) from public,anon,authenticated,service_role;

create or replace function garage_act.save_payment(
  p_order_id uuid,p_expected_version integer,p_channel text,p_status text
) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare prior garage_act.payment_revisions%rowtype;
        next_version integer;
begin
  perform public.garage_lock_actor();
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_expected_version is null or p_expected_version<0 or p_channel is null
    or p_channel not in ('unknown','bank_byn','cash','grass','other') or p_status is null
    or p_status not in ('unknown','unpaid','paid') then
    raise exception using errcode='22023',message='Invalid payment status or channel.';
  end if;
  perform 1 from garage_act.documents where order_id=p_order_id for update;
  if not found then
    raise exception using errcode='22023',message='Choose an issued act.';
  end if;
  if garage_act.has_alfort_receipt(p_order_id) then
    raise exception using errcode='55000',message='Cancel the whole ALFORT receipt before changing these acts.';
  end if;
  select * into prior from garage_act.payment_revisions where order_id=p_order_id order by version desc limit 1;
  next_version:=coalesce(prior.version,0);
  -- An identical retry is harmless and does not create another history entry.
  if coalesce(prior.channel,'unknown')=p_channel and coalesce(prior.status,'unknown')=p_status then
    return jsonb_build_object('channel',p_channel,'status',p_status,'version',next_version);
  end if;
  if next_version<>p_expected_version then
    raise exception using errcode='40001',message='Act payment details changed.';
  end if;
  next_version:=next_version+1;
  insert into garage_act.payment_revisions(order_id,version,channel,status,recorded_by)
    values(p_order_id,next_version,p_channel,p_status,auth.uid());
  return jsonb_build_object('channel',p_channel,'status',p_status,'version',next_version);
end $$;

create function garage_act.list_alfort_receipts() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id',r.id,'received_on',r.received_on,'amount_kopeks',r.amount_kopeks,
      'cancelled',c.receipt_id is not null,'lines',(
        select jsonb_agg(jsonb_build_object('order_id',l.order_id,'number',l.number,
          'vehicle',l.vehicle,'amount_kopeks',l.amount_kopeks) order by l.number)
        from garage_act.alfort_receipt_lines l where l.receipt_id=r.id
      )
    ) order by r.received_on desc,r.recorded_at desc,r.id),'[]'::jsonb)
    from garage_act.alfort_receipts r left join garage_act.alfort_receipt_cancellations c on c.receipt_id=r.id
  );
end $$;

create function garage_act.save_alfort_receipt(
  p_request_id uuid,p_received_on date,p_amount_kopeks bigint,p_lines jsonb,p_confirm_alfort boolean
) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor();
        receipt garage_act.alfort_receipts%rowtype;
        order_ids uuid[];
        line_count integer;
        locked_count integer;
        submitted_amount numeric;
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_request_id is null or p_received_on is null or p_received_on not between date '0001-01-01'
    and (statement_timestamp() at time zone 'Europe/Minsk')::date
    or p_amount_kopeks is null or p_amount_kopeks not between 1 and 9007199254740991
    or jsonb_typeof(p_lines) is distinct from 'array' or p_confirm_alfort is distinct from true then
    raise exception using errcode='22023',message='Enter the received date, exact amount and confirm ALFORT.';
  end if;
  select array_agg(x.order_id order by x.order_id),count(*),sum(x.amount_kopeks) into order_ids,line_count,submitted_amount
  from jsonb_to_recordset(p_lines) x(order_id uuid,expected_version integer,amount_kopeks bigint);
  if line_count=0 or submitted_amount is distinct from p_amount_kopeks or exists (
    select from jsonb_to_recordset(p_lines) x(order_id uuid,expected_version integer,amount_kopeks bigint)
    where x.order_id is null or x.expected_version is null or x.expected_version<0
      or x.amount_kopeks is null or x.amount_kopeks<=0
  ) or line_count<>(select count(distinct id) from unnest(order_ids) as orders(id)) then
    raise exception using errcode='22023',message='Choose distinct issued acts that exactly match the receipt amount.';
  end if;

  -- The request ID is also the receipt ID. Concurrent repeats wait on its unique key.
  insert into garage_act.alfort_receipts(id,received_on,amount_kopeks,recorded_by)
    values(p_request_id,p_received_on,p_amount_kopeks,actor) on conflict do nothing;
  if not found then
    select * into receipt from garage_act.alfort_receipts where id=p_request_id;
    if receipt.recorded_by=actor and receipt.received_on=p_received_on and receipt.amount_kopeks=p_amount_kopeks
      and line_count=(select count(*) from garage_act.alfort_receipt_lines where receipt_id=p_request_id)
      and not exists (
        select from jsonb_to_recordset(p_lines) x(order_id uuid,expected_version integer,amount_kopeks bigint)
        where not exists (select from garage_act.alfort_receipt_lines l where l.receipt_id=p_request_id
          and l.order_id=x.order_id and l.prior_version=x.expected_version and l.amount_kopeks=x.amount_kopeks)
      ) then return p_request_id; end if;
    raise exception using errcode='22023',message='This request ID was already used for a different receipt.';
  end if;

  -- Match cash settlement and document issuance: lock orders before documents.
  perform o.id from public.garage_orders o where o.id=any(order_ids) order by o.id for update;
  if exists (select from unnest(order_ids) as orders(id) where garage_act.has_cash_receipt(id,false)) then
    raise exception using errcode='40001',message='A selected order is already settled by a cash receipt.';
  end if;
  -- All act writers lock documents; batches lock them in the same UUID order.
  perform d.order_id from garage_act.documents d where d.order_id=any(order_ids) order by d.order_id for update;
  get diagnostics locked_count=row_count;
  if locked_count<>line_count then
    raise exception using errcode='40001',message='An act is no longer available.';
  end if;
  insert into garage_act.alfort_receipt_lines(receipt_id,order_id,number,vehicle,amount_kopeks,prior_version,prior_channel,prior_status)
    select p_request_id,d.order_id,d.number,o.vehicle,a.amount_kopeks,
      coalesce(p.version,0),coalesce(p.channel,'unknown'),coalesce(p.status,'unknown')
    from jsonb_to_recordset(p_lines) x(order_id uuid,expected_version integer,amount_kopeks bigint)
    join garage_act.documents d on d.order_id=x.order_id
    join public.garage_orders o on o.id=d.order_id
    join garage_act.issued_amounts a on a.order_id=d.order_id
    left join lateral (
      select version,channel,status from garage_act.payment_revisions p where p.order_id=d.order_id order by version desc limit 1
    ) p on true
    where a.amount_kopeks=x.amount_kopeks and coalesce(p.version,0)=x.expected_version
      and coalesce(p.channel,'unknown') in ('unknown','bank_byn') and coalesce(p.status,'unknown') in ('unknown','unpaid');
  get diagnostics locked_count=row_count;
  if locked_count<>line_count then
    raise exception using errcode='40001',message='An act amount or payment mark changed.';
  end if;
  insert into garage_act.payment_revisions(order_id,version,channel,status,recorded_by)
    select order_id,prior_version+1,'bank_byn','paid',actor from garage_act.alfort_receipt_lines where receipt_id=p_request_id;
  return p_request_id;
end $$;

create function garage_act.cancel_alfort_receipt(p_receipt_id uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor();
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  perform 1 from garage_act.alfort_receipts where id=p_receipt_id for update;
  if not found then
    raise exception using errcode='22023',message='Choose an ALFORT receipt.';
  end if;
  if exists (select from garage_act.alfort_receipt_cancellations where receipt_id=p_receipt_id) then return p_receipt_id; end if;
  perform d.order_id from garage_act.documents d join garage_act.alfort_receipt_lines l
    on l.order_id=d.order_id and l.number=d.number where l.receipt_id=p_receipt_id order by d.order_id for update of d;
  insert into garage_act.payment_revisions(order_id,version,channel,status,recorded_by)
    select d.order_id,l.prior_version+2,l.prior_channel,l.prior_status,actor
    from garage_act.documents d join garage_act.alfort_receipt_lines l on l.order_id=d.order_id and l.number=d.number
    where l.receipt_id=p_receipt_id;
  insert into garage_act.alfort_receipt_cancellations(receipt_id,recorded_by) values (p_receipt_id,actor);
  return p_receipt_id;
end $$;

create function public.garage_alfort_receipts() returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_act.list_alfort_receipts() $$;
create function public.garage_save_alfort_receipt(
  p_request_id uuid,p_received_on date,p_amount_kopeks bigint,p_lines jsonb,p_confirm_alfort boolean
) returns uuid
language sql security invoker set search_path=pg_catalog as $$
  select garage_act.save_alfort_receipt(p_request_id,p_received_on,p_amount_kopeks,p_lines,p_confirm_alfort)
$$;
create function public.garage_cancel_alfort_receipt(p_receipt_id uuid) returns uuid
language sql security invoker set search_path=pg_catalog as $$ select garage_act.cancel_alfort_receipt(p_receipt_id) $$;

revoke all on function garage_act.list_alfort_receipts(),garage_act.save_alfort_receipt(uuid,date,bigint,jsonb,boolean),
  garage_act.cancel_alfort_receipt(uuid),public.garage_alfort_receipts(),
  public.garage_save_alfort_receipt(uuid,date,bigint,jsonb,boolean),public.garage_cancel_alfort_receipt(uuid)
  from public,anon,authenticated,service_role;
grant execute on function garage_act.list_alfort_receipts(),garage_act.save_alfort_receipt(uuid,date,bigint,jsonb,boolean),
  garage_act.cancel_alfort_receipt(uuid),public.garage_alfort_receipts(),
  public.garage_save_alfort_receipt(uuid,date,bigint,jsonb,boolean),public.garage_cancel_alfort_receipt(uuid) to authenticated;

insert into public.garage_schema_migrations(version) values('20261207161835');
notify pgrst,'reload schema';
commit;
