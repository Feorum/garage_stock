begin;

-- Keep the source used at confirmation separate from the result's money. A
-- manually chosen value may legitimately differ from the then-current quote.
-- Each optional link declares that the corresponding amount on the visit is
-- part of a shared charge. Existing visit-specific costs have no such link.
create table garage_journal.result_sources (
  standard_order_id uuid unique references garage_results.orders(standard_order_id) on delete cascade,
  custom_order_id uuid unique references garage_results.orders(custom_order_id) on delete cascade,
  owner_id uuid not null,
  result_version integer not null check (result_version > 0),
  basis jsonb not null,
  rent_id uuid references garage_journal.expenses(id),
  other_id uuid references garage_journal.expenses(id),
  check (num_nonnulls(standard_order_id,custom_order_id)=1)
);
create index garage_result_rent_source on garage_journal.result_sources(rent_id) where rent_id is not null;
create index garage_result_other_source on garage_journal.result_sources(other_id) where other_id is not null;
alter table garage_journal.result_sources enable row level security;
revoke all on garage_journal.result_sources from public,anon,authenticated,service_role;

create view garage_journal.cost_parts as
select s.owner_id,coalesce(s.standard_order_id,s.custom_order_id) as order_id,
  s.custom_order_id is not null as custom,coalesce(o.vehicle,c.vehicle) as vehicle,
  a.expense_id,a.amount_kopeks,a.category,r.work_date
from garage_journal.result_sources s join garage_results.orders r
  on r.standard_order_id=s.standard_order_id or r.custom_order_id=s.custom_order_id
left join public.garage_orders o on o.id=s.standard_order_id
left join garage_custom.orders c on c.id=s.custom_order_id and c.owner_id=s.owner_id
cross join lateral (values (s.rent_id,r.rent_kopeks,'rent'),(s.other_id,r.other_kopeks,'other'))
  a(expense_id,amount_kopeks,category)
where a.expense_id is not null;
revoke all on garage_journal.cost_parts from public,anon,authenticated,service_role;

-- A legacy editor cannot move a linked visit to another month, remove a share
-- or raise it above the total. The journal replaces these links atomically
-- under the common lock before changing the underlying result.
create function garage_journal.protect_linked_result() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from garage_journal.result_sources s
    where (s.standard_order_id=old.standard_order_id or s.custom_order_id=old.custom_order_id)
      and (s.rent_id is not null or s.other_id is not null)) then
    raise exception using errcode='55000',message='Use the journal to edit allocated expenses.';
  end if;
  return new;
end $$;
create trigger protect_linked_result before update on garage_results.orders
  for each row execute function garage_journal.protect_linked_result();

create function garage_journal.check_cost_split(p_expense uuid) returns void
language plpgsql set search_path=pg_catalog as $$
declare charge garage_journal.expenses%rowtype;
begin
  if p_expense is null then return; end if;
  select * into charge from garage_journal.expenses where id=p_expense and owner_id=auth.uid() for update;
  if not found then raise exception using errcode='42501',message='Expense unavailable.'; end if;
  if exists(
    select from garage_journal.cost_parts p where p.expense_id=charge.id
    having count(*)>0 and (charge.voided_at is not null or charge.amount_kopeks is null
      or bool_or(p.owner_id<>charge.owner_id or p.category<>charge.category or p.amount_kopeks is null
        or p.amount_kopeks<=0 or p.work_date<charge.period_start or p.work_date>=charge.period_start+interval '1 month')
      or sum(p.amount_kopeks)>charge.amount_kopeks)
  ) then raise exception using errcode='55000',message='Expense allocation does not match the category, month or amount.';
  end if;
end $$;
create function garage_journal.protect_cost_split() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform garage_journal.check_cost_split(new.id);
  return new;
end $$;
create trigger protect_cost_split after update of period_start,category,amount_kopeks,voided_at on garage_journal.expenses
  for each row execute function garage_journal.protect_cost_split();

create view garage_journal.unpriced_visits as
select o.id as order_id,false as custom,o.vehicle,right(nullif(btrim(o.vin),''),4) as vin_suffix,
  (o.closed_at at time zone 'Europe/Minsk')::date as closed_on
from public.garage_orders o
where o.status='closed' and o.deleted_at is null
  and not exists(select from garage_results.orders r where r.standard_order_id=o.id)
union all
select c.id,true,c.vehicle,null,(coalesce(c.closed_at,h.closed_at) at time zone 'Europe/Minsk')::date
from garage_custom.orders c left join garage_pay.custom_close_evidence h on h.order_id=c.id
where c.owner_id=auth.uid() and c.status='closed' and c.deleted_at is null
  and not exists(select from garage_results.orders r where r.custom_order_id=c.id);
revoke all on garage_journal.unpriced_visits from public,anon,authenticated,service_role;

-- A visit result has already subtracted its assigned part. Only the remainder
-- of each shared charge is taken at month level. Missing fields are counted,
-- never replaced with an assumed zero in a complete total.
create function garage_journal.work_summary(p_month date) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with visit as (
    select count(*) as n,count(r->>'result_kopeks') as known,
      sum((r->>'result_kopeks')::numeric) as subtotal
    from jsonb_array_elements(garage_results.month(p_month)) r
  ), pending as (
    select count(*) as n from garage_journal.unpriced_visits
    where closed_on>=p_month and closed_on<p_month+interval '1 month'
  ), charges as (
    select count(*)-count(e.amount_kopeks) as missing,coalesce(sum(e.amount_kopeks),0) as cost,
      coalesce(sum(a.assigned),0) as assigned
    from garage_journal.expenses e
    left join lateral (select sum(p.amount_kopeks) as assigned from garage_journal.cost_parts p where p.expense_id=e.id) a on true
    where e.owner_id=auth.uid() and e.period_start=p_month and e.voided_at is null
  )
  select jsonb_build_object('period_start',p_month,'visit_count',v.n+p.n,'known_count',v.known,
    'missing_charges',c.missing,'known_kopeks',v.subtotal::text,'charges_kopeks',c.cost::text,
    'allocated_kopeks',c.assigned::text,'additional_kopeks',(c.cost-c.assigned)::text,
    'result_kopeks',case when v.known=v.n+p.n and c.missing=0
      then (coalesce(v.subtotal,0)-c.cost+c.assigned)::text end)
  from visit v,pending p,charges c
$$;
revoke all on function garage_journal.work_summary(date),garage_journal.check_cost_split(uuid),
  garage_journal.protect_linked_result(),garage_journal.protect_cost_split() from public,anon,authenticated,service_role;

insert into public.garage_schema_migrations(version) values('20261222050002');
notify pgrst,'reload schema';
commit;
