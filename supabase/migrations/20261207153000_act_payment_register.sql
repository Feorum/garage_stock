begin;

-- Customer settlement is independent of issued documents and mechanic payouts.
-- An older client can reprint an act that never stored its original prices.
-- Capture the register amount once, so a later reprint cannot establish a debt.
create function garage_act.snapshot_amount(p_snapshot jsonb) returns bigint
language sql immutable strict set search_path=pg_catalog as $$
  select coalesce((p_snapshot->>'agreed_total_kopeks')::bigint,
    (select case when count(*)=count(value) then sum(value::bigint)::bigint end
       from jsonb_each_text(p_snapshot->'allocated')))
$$;
create table garage_act.issued_amounts (
  order_id uuid primary key references garage_act.documents(order_id) on delete cascade,
  amount_kopeks bigint check (amount_kopeks >= 0)
);
alter table garage_act.issued_amounts enable row level security;
revoke all on garage_act.issued_amounts from public,anon,authenticated,service_role;

lock table garage_act.documents in share row exclusive mode;
-- Grouped acts always had a snapshot on issue. Older formats with multiple
-- document versions lack a record of when their first snapshot was taken.
insert into garage_act.issued_amounts(order_id,amount_kopeks)
  select order_id,garage_act.snapshot_amount(pricing_snapshot) from garage_act.documents
  where pricing_snapshot is not null and (version=1 or act_format='grouped');

create function garage_act.capture_issued_amount() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  insert into garage_act.issued_amounts(order_id,amount_kopeks)
    values(new.order_id,garage_act.snapshot_amount(new.pricing_snapshot));
  return null;
end $$;
create trigger capture_issued_amount after insert on garage_act.documents
  for each row when (new.pricing_snapshot is not null) execute function garage_act.capture_issued_amount();
revoke all on function garage_act.snapshot_amount(jsonb),garage_act.capture_issued_amount()
  from public,anon,authenticated,service_role;

-- Neither a bank channel nor a payment can be inferred from issuance.
create table garage_act.payment_revisions (
  order_id uuid not null references garage_act.documents(order_id) on delete cascade,
  version integer not null check (version > 0),
  channel text not null check (channel in ('unknown','bank_byn','cash','grass','other')),
  status text not null check (status in ('unknown','unpaid','paid')),
  recorded_by uuid not null,
  recorded_at timestamptz not null default now(),
  primary key (order_id,version)
);
alter table garage_act.payment_revisions enable row level security;
revoke all on garage_act.payment_revisions from public, anon, authenticated, service_role;

create function garage_act.list_payments() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'order_id',d.order_id,'number',d.number,'act_date',d.act_date,'vehicle',o.vehicle,
    'order_archived',o.deleted_at is not null,'amount_kopeks',a.amount_kopeks,
    'channel',coalesce(p.channel,'unknown'),'status',coalesce(p.status,'unknown'),
    'version',coalesce(p.version,0)
  ) order by d.act_date desc, n.serial_no desc),'[]'::jsonb) into result
  from garage_act.documents d
  join garage_act.reserved_numbers n on n.number=d.number
  join public.garage_orders o on o.id=d.order_id
  left join garage_act.issued_amounts a on a.order_id=d.order_id
  left join lateral (
    select channel,status,version from garage_act.payment_revisions p
      where p.order_id=d.order_id order by version desc limit 1
  ) p on true;
  return result;
end $$;

create function garage_act.save_payment(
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

create function public.garage_act_payments() returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_act.list_payments() $$;
create function public.garage_save_act_payment(p_order_id uuid,p_expected_version integer,p_channel text,p_status text)
returns jsonb language sql security invoker set search_path=pg_catalog as $$
  select garage_act.save_payment(p_order_id,p_expected_version,p_channel,p_status)
$$;

revoke all on function garage_act.list_payments(),garage_act.save_payment(uuid,integer,text,text),
  public.garage_act_payments(),public.garage_save_act_payment(uuid,integer,text,text)
  from public, anon, authenticated, service_role;
grant execute on function garage_act.list_payments(),garage_act.save_payment(uuid,integer,text,text),
  public.garage_act_payments(),public.garage_save_act_payment(uuid,integer,text,text)
  to authenticated;
insert into public.garage_schema_migrations(version) values('20261207153000');
notify pgrst,'reload schema';
commit;
