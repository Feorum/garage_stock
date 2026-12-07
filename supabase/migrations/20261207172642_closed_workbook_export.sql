begin;

create schema garage_xlsx;
revoke all on schema garage_xlsx from public,anon,authenticated,service_role;
grant usage on schema garage_xlsx to service_role;

-- Empty until the operator binds the dedicated token digest to a verified owner.
create table garage_xlsx.registrations (
  installation_id uuid primary key,
  owner_uuid uuid not null,
  project_ref text not null check (project_ref collate "C" ~ '^[a-z0-9]{20}$'),
  month_start date not null default date '2026-12-01' check (month_start=date '2026-12-01'),
  token_hash bytea not null check (octet_length(token_hash)=32),
  active boolean not null default false
);
create unique index workbook_one_active_registration on garage_xlsx.registrations(active) where active;
alter table garage_xlsx.registrations enable row level security;
revoke all on garage_xlsx.registrations from public,anon,authenticated,service_role;

create function garage_xlsx.december_snapshot(p_token_hash text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare binding garage_xlsx.registrations%rowtype;
        candidate bytea;
        difference integer:=0;
        previous_claims text:=current_setting('request.jwt.claims',true);
        previous_sub text:=current_setting('request.jwt.claim.sub',true);
        previous_role text:=current_setting('request.jwt.claim.role',true);
        snapshot jsonb;
begin
  if p_token_hash is null or length(p_token_hash)<>64 or p_token_hash collate "C" !~ '^[0-9a-f]{64}$' then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;
  select * into binding from garage_xlsx.registrations where active;
  if not found or binding.month_start<>date '2026-12-01' then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;
  candidate:=decode(p_token_hash,'hex');
  -- Compare the entire fixed-length digest without indexing by the supplied value.
  for offset_byte in 0..31 loop
    difference:=difference | (get_byte(candidate,offset_byte) # get_byte(binding.token_hash,offset_byte));
  end loop;
  if difference<>0 or not exists (
    select from public.profiles p where p.id=binding.owner_uuid and p.role='admin' and p.active
      and not p.registration_pending and p.removed_at is null
  ) then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;

  perform set_config('request.jwt.claims',jsonb_build_object('sub',binding.owner_uuid,'role','authenticated')::text,true);
  perform set_config('request.jwt.claim.sub',binding.owner_uuid::text,true);
  perform set_config('request.jwt.claim.role','authenticated',true);
  if auth.uid() is distinct from binding.owner_uuid or not public.garage_is_owner() then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;

  with bounds as (
    select date '2026-12-01' as first_day,date '2027-01-01' as next_month
  ), order_rows as (
    select o.id as order_id,o.order_number as number,((o.closed_at at time zone 'Europe/Minsk')::date) as date,
      o.vehicle,o.vin,o.source,o.status
    from jsonb_to_recordset(public.garage_list_orders()) as o(
      id uuid,order_number text,closed_at timestamptz,vehicle text,vin text,source text,status text
    )
    where o.order_number<>''
  ), visits as (
    select v.order_id,v.number,v.date,v.vehicle,v.vin,v.source
    from order_rows v cross join bounds b where v.status='closed' and v.date>=b.first_day and v.date<b.next_month
  ), acts as (
    select a.order_id,a.number,a.act_date as date,a.amount_kopeks,a.status,coalesce(o.vehicle,a.vehicle) as vehicle,
      o.number as order_number
    from bounds b cross join lateral jsonb_to_recordset(public.garage_act_payments()) as a(
      order_id uuid,number text,act_date date,amount_kopeks bigint,status text,vehicle text
    )
    left join order_rows o on o.order_id=a.order_id
    where a.act_date>=b.first_day and a.act_date<b.next_month
  ), receipts as (
    select r.id,r.received_on as date,r.amount_kopeks,
      (select jsonb_agg(to_jsonb(l) order by l.number,l.order_id) from jsonb_to_recordset(r.lines) as l(
        order_id uuid,number text,vehicle text,amount_kopeks bigint
      )) as lines
    from bounds b cross join lateral jsonb_to_recordset(public.garage_alfort_receipts()) as r(
      id uuid,received_on date,amount_kopeks bigint,cancelled boolean,lines jsonb
    )
    where not r.cancelled and r.received_on>=b.first_day and r.received_on<b.next_month
  ), payouts as (
    select p.id,p.moved_on as date,p.order_id,p.vehicle,p.payee,p.amount_kopeks,p.kind,p.custom,p.order_number
    from bounds b cross join lateral jsonb_to_recordset(public.garage_cash_movements(b.first_day)) as p(
      id uuid,moved_on date,order_id uuid,vehicle text,payee text,amount_kopeks bigint,kind text,custom boolean,
      order_number text,voided_at timestamptz
    )
    where p.kind in ('mechanic','contractor') and p.voided_at is null
  )
  select jsonb_build_object(
    'month',to_char(b.first_day,'YYYY-MM'),
    'visits',coalesce((select jsonb_agg(to_jsonb(v) order by v.date,v.number,v.order_id) from visits v),'[]'::jsonb),
    'acts',coalesce((select jsonb_agg(to_jsonb(a) order by a.date,a.number,a.order_id) from acts a),'[]'::jsonb),
    'receipts',coalesce((select jsonb_agg(to_jsonb(r) order by r.date,r.id) from receipts r),'[]'::jsonb),
    'payouts',coalesce((select jsonb_agg(to_jsonb(p) order by p.date,p.id) from payouts p),'[]'::jsonb)
  ) into snapshot from bounds b;

  -- A failed statement rolls back these transaction-local changes automatically.
  perform set_config('request.jwt.claims',coalesce(previous_claims,''),true);
  perform set_config('request.jwt.claim.sub',coalesce(previous_sub,''),true);
  perform set_config('request.jwt.claim.role',coalesce(previous_role,''),true);
  return jsonb_build_object('project_ref',binding.project_ref,'installation_id',binding.installation_id,
    'month','2026-12','owner_uuid',binding.owner_uuid,'snapshot',snapshot);
end $$;

create function public.garage_xlsx_december_snapshot(p_token_hash text) returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$
  select garage_xlsx.december_snapshot(p_token_hash)
$$;

revoke all on function garage_xlsx.december_snapshot(text),public.garage_xlsx_december_snapshot(text)
  from public,anon,authenticated,service_role;
grant execute on function garage_xlsx.december_snapshot(text),public.garage_xlsx_december_snapshot(text) to service_role;

insert into public.garage_schema_migrations(version) values('20261207172642');
notify pgrst,'reload schema';
commit;
