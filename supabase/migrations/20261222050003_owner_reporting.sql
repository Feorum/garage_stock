begin;

-- Read-only building blocks of the owner journal. These are private views: the public
-- functions check the live profile on every call, including lookups by raw ID.
-- An ALFORT transfer is one movement. Its lines are evidence, not more receipts.
create view garage_journal.flow as
select m.id, 'cash:'||m.id as event_key, m.moved_on, m.kind, m.method, m.amount_kopeks,
  m.order_id, m.custom, m.vehicle, m.mechanic_id, m.payee, m.note, m.voided_at, m.void_reason,
  m.confirmed_from_source, e.id as expense_id, e.category, e.title as expense_title,
  d.number as act_number, right(nullif(btrim(o.vin),''),4) as vin_suffix,
  case when m.order_id is null then false
       when m.custom then c.id is not null and c.deleted_at is null
       else o.id is not null and o.deleted_at is null end as order_available,
  null::jsonb as lines
from garage_cash.movements m
left join public.garage_orders o on not m.custom and o.id=m.order_id
left join garage_act.documents d on not m.custom and d.order_id=o.id
  and d.act_date<date_trunc('month',m.moved_on::timestamp)+interval '1 month'
left join garage_custom.orders c on m.custom and c.id=m.order_id
left join garage_journal.expense_payments p on m.id=p.movement_id
left join garage_journal.expenses e on e.id=p.expense_id
where (not m.custom or (m.recorded_by=auth.uid() and (c.id is null or c.owner_id=auth.uid())))
  and (p.expense_id is null or e.owner_id=auth.uid())
union all
select r.id,'bank:'||r.id,r.received_on,'alfort','bank_byn',r.amount_kopeks,
  null::uuid,false,null::text,null::uuid,'ALFORT','',x.recorded_at,null::text,false,
  null::uuid,null::text,null::text,null::text,null::text,false,
  (select jsonb_agg(jsonb_build_object('order_id',l.order_id,'number',l.number,'vehicle',l.vehicle,
      'amount_kopeks',l.amount_kopeks,'available',d.order_id is not null)
    order by l.number,l.order_id)
   from garage_act.alfort_receipt_lines l
   left join garage_act.documents d on d.order_id=l.order_id and d.number=l.number
   where l.receipt_id=r.id)
from garage_act.alfort_receipts r
left join garage_act.alfort_receipt_cancellations x on x.receipt_id=r.id;

create view garage_journal.acts as
select d.order_id,d.number,d.act_date,o.vehicle,right(nullif(btrim(o.vin),''),4) as vin_suffix,
  o.deleted_at is not null as order_archived, a.amount_kopeks,coalesce(p.version,0) as version,
  coalesce(p.channel,'unknown') as channel,coalesce(p.status,'unknown') as status,
  b.receipt_id,b.received_on,b.transfer_kopeks
from garage_act.documents d join public.garage_orders o on o.id=d.order_id
left join garage_act.issued_amounts a using(order_id)
left join lateral (
  select r.version,r.channel,r.status from garage_act.payment_revisions r
  where r.order_id=d.order_id order by r.version desc limit 1
) p on true
left join lateral (
  select l.receipt_id,r.received_on,r.amount_kopeks as transfer_kopeks
  from garage_act.alfort_receipt_lines l join garage_act.alfort_receipts r on l.receipt_id=r.id
  where l.order_id=d.order_id and l.number=d.number and not exists(
    select from garage_act.alfort_receipt_cancellations c where c.receipt_id=r.id)
  order by r.received_on desc,r.id limit 1
) b on true;

-- A manual mark has no receipt date. A dated transfer made after the cut-off
-- must not mark the act paid in an earlier report. Its prior state is frozen
-- on the allocation line. Editing always checks the live register separately.
create function garage_journal.act_at(a garage_journal.acts, until_day date)
returns jsonb language sql stable set search_path=pg_catalog as $$
  select case when a.received_on>=until_day then
    to_jsonb(a)||jsonb_build_object('channel',l.prior_channel,'status',l.prior_status,
      'receipt_id',null,'received_on',null,'transfer_kopeks',null,'payment_after_period',true)
  else to_jsonb(a) end
  from (select 1) root left join garage_act.alfort_receipt_lines l
    on l.receipt_id=a.receipt_id and l.order_id=a.order_id
$$;
revoke all on function garage_journal.act_at(garage_journal.acts,date) from public,anon,authenticated,service_role;

-- One source of earned amounts per closed visit, mirroring garage_pay.my_statement
-- for all recipients, without impersonating a mechanic or joining payments into shares.
create view garage_journal.earnings as
with current_pay as (
  select distinct on (r.order_id) r.order_id,r.result
  from garage_payroll.revisions r join public.garage_orders o on o.id=r.order_id
  where o.status='closed' and not exists(select from garage_payroll.legacy_orders l where l.id=o.id)
  order by r.order_id,r.version desc
), legacy as (
  select t.order_id,t.id,r.shares from garage_payroll.legacy_orders l
  join public.garage_orders o on o.id=l.id and o.status='closed'
  join public.garage_order_tasks t on t.order_id=l.id and t.status='completed'
  left join garage_pay.items i on i.task_id=t.id
  left join garage_pay.revisions r on r.task_id=i.task_id and r.version=i.version
), shares(order_id,custom,mechanic_id,person,amount) as (
  select r.order_id,false,(p->>'mechanic_id')::uuid,p->>'name',(p->>'kopeks')::bigint
  from current_pay r cross join lateral jsonb_array_elements(r.result->'people') p
  union all
  select l.order_id,false,(s->>'mechanic_id')::uuid,s->>'name',(s->>'kopeks')::bigint
  from legacy l cross join lateral jsonb_array_elements(l.shares) s
  union all
  select l.order_id,false,m.mechanic_id,null,null
  from legacy l join public.garage_task_participants m on m.task_id=l.id and m.status='confirmed'
    and m.departed_at is null
  where not exists(select from jsonb_array_elements(l.shares) s where s->>'mechanic_id'=m.mechanic_id::text)
  union all
  select o.id,true,(p->>'mechanic_id')::uuid,p->>'name',(p->>'kopeks')::bigint
  from garage_custom.orders o cross join lateral jsonb_array_elements(o.works) w
  cross join lateral jsonb_array_elements(w->'payments') p
  where o.owner_id=auth.uid() and o.status='closed'
), folded as (
  select order_id,custom,mechanic_id,min(person) as saved_name,
    case when count(*)=count(amount) then sum(amount)::bigint end as accrued_kopeks
  from shares group by order_id,custom,mechanic_id
), participants as (
  select order_id,custom,mechanic_id from folded
  union
  select t.order_id,false,m.mechanic_id from public.garage_order_tasks t
  join public.garage_orders o on o.id=t.order_id and o.status='closed' and o.deleted_at is null
  join public.garage_task_participants m on m.task_id=t.id and m.status='confirmed' and m.departed_at is null
  where t.status='completed'
)
select k.custom,k.order_id,k.mechanic_id,coalesce(f.saved_name,p.name) as person,
  coalesce(o.vehicle,c.vehicle) as vehicle, right(nullif(btrim(o.vin),''),4) as vin_suffix,
  (coalesce(o.closed_at,c.closed_at,h.closed_at) at time zone 'Europe/Minsk')::date as closed_on,
  coalesce(o.deleted_at,c.deleted_at) is not null as archived,
  f.accrued_kopeks,
  case when k.custom then 'custom' when l.id is not null then 'legacy' else 'standard' end as origin
from participants k left join folded f using(order_id,custom,mechanic_id)
left join public.profiles p on p.id=k.mechanic_id
left join public.garage_orders o on not k.custom and o.id=k.order_id
left join garage_custom.orders c on k.custom and c.id=k.order_id and c.owner_id=auth.uid()
left join garage_pay.custom_close_evidence h on h.order_id=c.id
left join garage_payroll.legacy_orders l on l.id=o.id;

-- Return monthly accruals and monthly disbursements independently. The balance
-- compares lifetime amounts through that month's end, only for the same recipient.
create function garage_journal.staff_visits(p_month date,p_mechanic uuid default null,
  p_order uuid default null,p_custom boolean default false)
returns table (order_id uuid,custom boolean,mechanic_id uuid,person text,vehicle text,vin_suffix text,
  archived boolean,act_number text,closed_on date,origin text,accrued_kopeks bigint,
  month_accrual boolean,month_paid_kopeks numeric,paid_kopeks numeric,marked_on date,balance_kopeks numeric)
language sql stable set search_path=pg_catalog as $$
  with earnings as (
    select * from garage_journal.earnings e where
      (p_mechanic is null or p_mechanic=e.mechanic_id) and (p_order is null or (e.order_id=p_order and e.custom=p_custom))
      and (e.closed_on is null or e.closed_on<p_month+interval '1 month')
  ), issued as (
    select f.order_id,f.custom,f.mechanic_id,max(f.vehicle) as vehicle,max(f.payee) as person,
      sum(f.amount_kopeks) filter(where f.kind='mechanic') as paid,
      sum(f.amount_kopeks) filter(where f.kind='mechanic' and f.moved_on>=p_month) as monthly,
      max(f.moved_on) filter(where f.kind='mechanic_unpaid') as marked
    from garage_journal.flow f
    where f.kind in ('mechanic','mechanic_unpaid') and f.voided_at is null
      and (p_mechanic is null or f.mechanic_id=p_mechanic)
      and (p_order is null or (f.order_id=p_order and f.custom=p_custom))
      and f.moved_on<p_month+interval '1 month'
    group by f.order_id,f.custom,f.mechanic_id
  ), visits as (
    select order_id,custom,mechanic_id from earnings union select order_id,custom,mechanic_id from issued
  )
  select k.order_id,k.custom,k.mechanic_id,coalesce(p.name,e.person,i.person,'Бывший сотрудник'),
    coalesce(e.vehicle,i.vehicle),e.vin_suffix,
    coalesce(e.archived,case when k.custom then not exists(
      select from garage_custom.orders o where o.id=k.order_id and o.owner_id=auth.uid() and o.deleted_at is null)
      else not exists(select from public.garage_orders o where o.id=k.order_id and o.deleted_at is null) end),
    d.number,e.closed_on,e.origin,e.accrued_kopeks,coalesce(e.closed_on>=p_month,false),i.monthly,
    i.paid,i.marked,case when e.closed_on is not null then e.accrued_kopeks-i.paid end
  from visits k left join earnings e using(order_id,custom,mechanic_id)
  left join issued i using(order_id,custom,mechanic_id)
  left join public.profiles p on p.id=k.mechanic_id
  left join garage_act.documents d on not k.custom and d.order_id=k.order_id
    and d.act_date<p_month+interval '1 month'
  where p_order is not null or p_mechanic is not null or e.closed_on>=p_month or i.monthly is not null or i.marked>=p_month
    or (e.order_id is not null and e.closed_on is null)
$$;

create function garage_journal.period_charges(p_month date,p_id uuid default null)
returns setof jsonb language sql stable set search_path=pg_catalog as $$
  select to_jsonb(e)-'owner_id'||jsonb_build_object(
    'paid_kopeks',m.paid::text,'month_paid_kopeks',m.current_paid::text,
    'allocated_kopeks',coalesce((select sum(amount_kopeks) from garage_journal.cost_parts p where p.expense_id=e.id),0)::text,
    'balance_kopeks',case when e.payments_complete then (e.amount_kopeks-coalesce(m.paid,0))::text end)
  from garage_journal.expenses e
  cross join lateral (
    select sum(c.amount_kopeks) as paid,sum(c.amount_kopeks) filter(where c.moved_on>=p_month) as current_paid
    from garage_journal.expense_payments p join garage_cash.movements c on c.id=p.movement_id
    where p.expense_id=e.id and c.voided_at is null and c.moved_on<p_month+interval '1 month'
  ) m where e.owner_id=auth.uid()
    and case when p_id is null then e.period_start=p_month else e.id=p_id end
  order by e.category,e.title,e.id
$$;
revoke all on garage_journal.flow,garage_journal.acts,garage_journal.earnings from public,anon,authenticated,service_role;
revoke all on function garage_journal.staff_visits(date,uuid,uuid,boolean), garage_journal.period_charges(date,uuid)
  from public,anon,authenticated,service_role;


-- The entire public response is read under one stable statement snapshot.
-- Sums crossing the JS safe-integer boundary are serialized as decimal integers.
create function public.garage_report_month(
  p_month date, p_search text default '', p_kind text default 'all',
  p_voided boolean default false, p_cursor jsonb default null, p_snapshot text default null)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  needle text:=lower(btrim(p_search) collate pg_catalog."und-x-icu");
  month_end date:=(p_month+interval '1 month')::date;
  prior_day date;
  prior_key text;
  page jsonb;
  stamp text;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  if p_month is null or not isfinite(p_month) or p_month not between date '0001-01-01' and date '9999-12-01'
      or extract(day from p_month)<>1 or needle is null or length(needle)>120 or p_voided is null
      or p_kind is null or p_kind not in ('all','in','out','alfort','customer_cash','mechanic','mechanic_unpaid',
          'contractor','materials','rent','tax','other') then
    raise exception using errcode='22023',message='Invalid journal selection.';
  end if;
  if p_cursor is not null then
    prior_day:=(p_cursor->>'moved_on')::date;
    prior_key:=p_cursor->>'event_key';
    if prior_day is null or prior_day<p_month or prior_day>=month_end or prior_key is null
        or prior_key!~'^(cash|bank):[0-9a-f-]{36}$' or p_snapshot is null then
      raise exception using errcode='22023',message='Invalid journal cursor.';
    end if;
  end if;

  with flow as materialized (
    select f.*, f.kind in ('customer_cash','alfort') as income,
      (f.kind<>'mechanic_unpaid' and f.voided_at is null) as counted,
      case when f.category='tax' then 'tax' else f.kind end as displayed_kind,
      concat_ws(' ',f.vehicle,f.payee,f.note,f.act_number,f.vin_suffix,f.expense_title,
        (select vin from public.garage_orders o where not f.custom and o.id=f.order_id),
        (select string_agg(concat_ws(' ',item->>'vehicle',item->>'number',o.vin),' ')
         from jsonb_array_elements(f.lines) item
         left join public.garage_orders o on o.id=(item->>'order_id')::uuid),
        case when f.category='tax' then 'налог' when f.kind='materials' then 'материалы плёнка'
             when f.kind='rent' then 'аренда' when f.kind='other' then 'прочие расходы'
             when f.kind='contractor' then 'подрядчик' when f.kind='mechanic' then 'выплата механику'
             when f.kind='mechanic_unpaid' then 'выплата ожидается'
             when f.kind='customer_cash' then 'наличные от клиента' else 'поступление ALFORT' end) as haystack
    from garage_journal.flow f where f.moved_on>=p_month and f.moved_on<month_end
  ), matches as materialized (
    select * from flow f where (p_voided or f.voided_at is null)
      and (p_kind='all' and f.kind<>'mechanic_unpaid' or p_kind=displayed_kind or p_kind='in' and income
        or p_kind='out' and not income and f.kind<>'mechanic_unpaid')
      and (needle='' or strpos(lower(f.haystack collate pg_catalog."und-x-icu"),needle)>0)
  ), windowed as materialized (
    select * from matches m where prior_key is null or (m.moved_on,m.event_key)<(prior_day,prior_key)
    order by m.moved_on desc,m.event_key desc limit 51
  ), workers as materialized (
    select v.mechanic_id,min(v.person) as name,
      count(*) filter(where v.month_accrual) as accrual_count,
      count(*) filter(where v.month_accrual and v.accrued_kopeks is null) as missing,
      count(*) filter(where v.origin is not null and v.closed_on is null) as undated,
      (sum(v.accrued_kopeks) filter(where v.month_accrual))::text as accrued_kopeks,
      sum(v.month_paid_kopeks)::text as paid_kopeks
    from garage_journal.staff_visits(p_month) v group by v.mechanic_id
  ), monthly as (
    select coalesce(jsonb_agg((r-array['vin','order_number'])||jsonb_build_object('vin_suffix',right(nullif(btrim(o.vin),''),4))
        order by r->>'work_date' desc, r->>'order_id', r->>'custom'),'[]') as items
    from jsonb_array_elements(garage_results.month(p_month)) r
    left join public.garage_orders o on r->>'custom'='false' and o.id=(r->>'order_id')::uuid
  ), pending as (
    select * from garage_journal.unpriced_visits where closed_on>=p_month and closed_on<month_end
  )
  select jsonb_build_object(
    'month',p_month,'as_of',least(month_end-1,(statement_timestamp() at time zone 'Europe/Minsk')::date),
    'totals',(select jsonb_build_object('received',coalesce(sum(amount_kopeks) filter(where counted and income),0)::text,
      'spent',coalesce(sum(amount_kopeks) filter(where counted and not income),0)::text,
      'count',count(*) filter(where counted)) from flow),
    'selection',(select jsonb_build_object('received',coalesce(sum(amount_kopeks) filter(where counted and income),0)::text,
      'spent',coalesce(sum(amount_kopeks) filter(where counted and not income),0)::text,'count',count(*)) from matches),
    'staff',coalesce((select jsonb_agg(to_jsonb(w) order by w.name,w.mechanic_id) from workers w),'[]'),
    'acts',coalesce((select jsonb_agg(garage_journal.act_at(a,month_end) order by a.act_date desc,a.number,a.order_id)
      from garage_journal.acts a where a.act_date>=p_month and a.act_date<month_end),'[]'),
    'expenses',coalesce((select jsonb_agg(e order by e->>'category',e->>'title',e->>'id')
      from garage_journal.period_charges(p_month) e),'[]'),
    'results',(select items from monthly),
    'work_summary',garage_journal.work_summary(p_month),
    'pending',coalesce((select jsonb_agg(to_jsonb(p) order by p.closed_on desc,p.custom,p.order_id) from pending p),'[]'),
    'rows',coalesce((select jsonb_agg(to_jsonb(p)-array['haystack','income','counted','displayed_kind']
        order by p.moved_on desc,p.event_key desc)
      from (select * from windowed order by moved_on desc,event_key desc limit 50) p),'[]'),
    'next',case when (select count(*) from windowed)>50 then
      (select jsonb_build_object('moved_on',moved_on,'event_key',event_key) from windowed
      order by moved_on desc,event_key desc offset 49 limit 1) end,
    'fingerprint',(select md5(coalesce(string_agg(md5(to_jsonb(f)::text),'' order by f.event_key),'')) from flow f)
  ) into page;
  stamp:=md5(jsonb_build_array(page-array['rows','next'],needle,p_kind,p_voided)::text);
  if p_snapshot is not null and p_snapshot<>stamp then
    raise exception using errcode='40001',message='Journal data changed. Reload the first page.';
  end if;
  return (page-'fingerprint')||jsonb_build_object('snapshot',stamp);
end $$;

create function garage_journal.film_amount(recording jsonb) returns bigint
language sql stable set search_path=pg_catalog as $$
  select case when recording->>'mode'='order' then (recording->>'amount_kopeks')::bigint
    when recording->>'mode'='works' then (
      select case when count(*)=count(t->>'amount_kopeks') then sum((t->>'amount_kopeks')::bigint)::bigint end
      from jsonb_array_elements(recording->'lines') t
      where t->>'status'<>'cancelled' and t->>'work_code' not in ('OPS_PREP','OPS_HEAT')
    ) end
$$;

-- Current inputs are suggestions only. A changed suggestion never overwrites a
-- saved amount or its deliberate blank. Whole-order film and work mode are exclusive.
create function garage_journal.reference(p_order_id uuid,p_custom boolean) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare data jsonb:=garage_results.read_order(p_order_id,p_custom); film jsonb; calc jsonb; linked jsonb;
begin
  if not p_custom then
    if data#>>'{reference,issued_act}'='false'
      and exists(select from public.garage_orders where id=p_order_id and deleted_at is null) then
      data:=jsonb_set(data,'{reference,revenue_kopeks}',
        coalesce(public.garage_order_financials(p_order_id)->'effective_total_kopeks','null'));
    end if;
    if exists(select from garage_pay.film_revisions where order_id=p_order_id) then
      film:=garage_pay.order_film(p_order_id);
      data:=jsonb_set(data,'{reference,film_kopeks}',coalesce(to_jsonb(garage_journal.film_amount(film)),'null'));
    end if;
    if exists(select from public.garage_orders where id=p_order_id and status='closed') then
      if exists(select from garage_payroll.legacy_orders where id=p_order_id) then
        select case when count(*)=count(r.pool_kopeks) then to_jsonb(sum(r.pool_kopeks)::bigint) end into calc
        from public.garage_order_tasks t
        left join garage_pay.items i on i.task_id=t.id
        left join garage_pay.revisions r on r.task_id=i.task_id and r.version=i.version
        where t.order_id=p_order_id and t.status='completed' and t.work_code not in ('OPS_PREP','OPS_HEAT');
      else
        select case when r.result->'closed'='true' and r.result->'people'<>'[]' and
          r.result->'missing_rates'='[]' and coalesce(r.result->'missing_prices','[]')='[]'
          and not exists(select from public.garage_order_tasks t where t.order_id=p_order_id
            and t.status<>'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT') and
              (t.status<>'completed' or not exists(select from jsonb_array_elements(r.result->'lines') l
                where l->>'task_id'=t.id::text and (l->'people'<>'[]' or l->'manual_shares'<>'null'))))
          then r.result->'total_kopeks' end into calc
        from garage_payroll.revisions r where r.order_id=p_order_id order by r.version desc limit 1;
      end if;
      data:=jsonb_set(data,'{reference,labor_kopeks}',coalesce(calc,'null'));
    end if;
  end if;
  select jsonb_build_object('confirmed_reference',s.basis,'rent_id',s.rent_id,'other_id',s.other_id) into linked
  from garage_journal.result_sources s
  where s.owner_id=auth.uid() and s.result_version=(data#>>'{saved,version}')::integer and
    (case when p_custom then s.custom_order_id else s.standard_order_id end)=p_order_id;
  return data||coalesce(linked,'{}'::jsonb);
end $$;

revoke all on function garage_journal.reference(uuid,boolean), garage_journal.film_amount(jsonb) from public,anon,authenticated,service_role;

-- Details respect the visit key (standard/custom + UUID). Historic payouts for
-- a removed visit remain usable even when the link to the order has gone away.
create function public.garage_report_detail(
  p_month date,p_scope text,p_id uuid default null,p_custom boolean default false,
  p_before timestamptz default null,p_before_id uuid default null,p_search text default '')
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare
  month_end date;
  item jsonb; info jsonb; events jsonb; people jsonb; act jsonb; result jsonb;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  if p_month is null or not isfinite(p_month) or p_month not between date '0001-01-01' and date '9999-12-01'
      or extract(day from p_month)<>1 or p_custom is null or p_scope is null or p_search is null or length(p_search)>120
      or p_scope not in ('workers','worker','visit','cash','bank','history','expense','charges','acts','contractors','stock','cash_order')
      or (p_id is null and p_scope not in ('workers','history','charges','acts','contractors','stock')) then
    raise exception using errcode='22023',message='Choose a detail and a month.';
  end if;
  month_end:=(p_month+interval '1 month')::date;
  if p_scope='workers' then
    with recipients as (
      select mechanic_id,person from garage_journal.earnings where closed_on<month_end or closed_on is null
      union all select mechanic_id,payee from garage_journal.flow
        where mechanic_id is not null and moved_on<month_end and voided_at is null
    ), roster as (
      select r.mechanic_id,coalesce(max(p.name),max(r.person),'Бывший сотрудник') as name
      from recipients r left join public.profiles p on p.id=r.mechanic_id
      where r.mechanic_id is not null group by r.mechanic_id
    )
    select jsonb_build_object('workers',coalesce(jsonb_agg(to_jsonb(w) order by w.name,w.mechanic_id),'[]'))
      into item from roster w;
  elsif p_scope='worker' or p_scope='visit' then
    select coalesce(jsonb_agg(to_jsonb(v)||jsonb_build_object(
      'month_paid_kopeks',v.month_paid_kopeks::text,'paid_kopeks',v.paid_kopeks::text,
      'balance_kopeks',v.balance_kopeks::text)
      order by v.closed_on desc nulls last,v.order_id,v.custom,v.person,v.mechanic_id),'[]') into people
    from garage_journal.staff_visits(p_month,case when p_scope='worker' then p_id end,
      case when p_scope='visit' then p_id end,p_custom) v;
    if p_scope='worker' then
      select coalesce(jsonb_agg(to_jsonb(f) order by f.moved_on desc,f.event_key desc),'[]') into events
        from garage_journal.flow f where f.mechanic_id=p_id and f.moved_on<month_end and f.moved_on>=p_month;
      return jsonb_build_object('visits',people,'movements',events);
    end if;
    if p_custom then
      select jsonb_build_object('order_id',c.id,'vehicle',c.vehicle,'custom',true,'vin_suffix',null,
          'archived',c.deleted_at is not null,'status',c.status,'closed_on',
          (coalesce(c.closed_at,h.closed_at) at time zone 'Europe/Minsk')::date,
          'standalone',c.payments,'allocations',c.allocations)
        into info from garage_custom.orders c left join garage_pay.custom_close_evidence h on h.order_id=c.id
        where c.id=p_id and c.owner_id=auth.uid();
    else
      select jsonb_build_object('order_id',o.id,'vehicle',o.vehicle,'custom',false,
        'vin_suffix',right(nullif(btrim(o.vin),''),4),'status',o.status,
        'archived',o.deleted_at is not null,'closed_on',(o.closed_at at time zone 'Europe/Minsk')::date)
        into info from public.garage_orders o where o.id=p_id;
      select garage_journal.act_at(a,month_end) into act from garage_journal.acts a
        where a.order_id=p_id and a.act_date<month_end;
    end if;
    if info is null then raise exception using errcode='42501',message='Visit unavailable.'; end if;
    result:=garage_journal.reference(p_id,p_custom);
    result:=result||jsonb_build_object('source_token',md5((result->'reference')::text));
    select coalesce(jsonb_agg(to_jsonb(f) order by f.moved_on desc,f.event_key desc),'[]') into events
      from garage_journal.flow f where f.moved_on<month_end and
       ((f.order_id=p_id and f.custom=p_custom) or (not p_custom and f.kind='alfort' and
         exists(select from garage_act.alfort_receipt_lines l where l.receipt_id=f.id and l.order_id=p_id)));
    return jsonb_build_object('order',info,'visits',people,'movements',events,'act',act,'result',result);
  elsif p_scope='cash_order' then
    -- A replacement must be able to retain its current visit, even when it
    -- already has a cash receipt or is outside the first 40 search results.
    if p_custom then
      select jsonb_build_object('id',c.id,'custom',true,'vehicle',c.vehicle,'order_day',c.visit_date,
        'customer_kopeks',c.customer_kopeks,'customer_allowed',true)
      into item from garage_custom.orders c where c.id=p_id and c.owner_id=auth.uid() and c.deleted_at is null;
    else
      select jsonb_build_object('id',o.id,'custom',false,'vehicle',o.vehicle,'vin_suffix',right(nullif(btrim(o.vin),''),4),
        'order_day',coalesce(o.planned_date,o.due_date,(o.created_at at time zone 'Europe/Minsk')::date),
        'customer_kopeks',c.agreed_total_kopeks,'customer_allowed',o.source='owner' and not exists(
          select from garage_act.documents d where d.order_id=o.id))
      into item from public.garage_orders o left join garage_pay.commercial_terms c on c.order_id=o.id
      where o.id=p_id and o.deleted_at is null;
    end if;
  elsif p_scope='history' then
    if (p_before is null)<>(p_before_id is null) then raise exception using errcode='22023',message='Invalid cursor.'; end if;
    with recursive chain(id) as (
      select p_id where p_id is not null
      union
      select case when a.source_id=c.id then a.replacement_id else a.source_id end
      from chain c join garage_journal.audit a on c.id in (a.source_id,a.replacement_id)
      where a.actor_id=auth.uid() and a.replacement_id is not null and a.action in ('cash_replace','bank_replace')
    ), changes as (
      select a.id,a.action,a.source_id,a.replacement_id,a.occurred_at,p.name as actor,a.reason,
        a.before_data-'order_number' as before_data,a.after_data-'order_number' as after_data
      from garage_journal.audit a left join public.profiles p on p.id=a.actor_id
      where a.actor_id=auth.uid() and (p_id is null or a.source_id in (select id from chain))
        and (p_before is null or (a.occurred_at,a.id)<(p_before,p_before_id))
      order by a.occurred_at desc,a.id desc limit 51
    )
    select jsonb_build_object('changes',coalesce((select jsonb_agg(to_jsonb(c) order by c.occurred_at desc,c.id desc)
       from (select * from changes order by occurred_at desc,id desc limit 50) c),'[]'),
       'more',(select count(*)>50 from changes)) into item;
  elsif p_scope='expense' then
    select e into info from garage_journal.period_charges(p_month,p_id) e;
    if info is not null then
      select jsonb_build_object('expense',info,'allocations',(select coalesce(jsonb_agg(
          to_jsonb(p)-array['owner_id','expense_id'] order by p.work_date,p.order_id,p.custom),'[]')
        from garage_journal.cost_parts p where p.expense_id=p_id and p.owner_id=auth.uid()),
        'movements',coalesce(jsonb_agg(to_jsonb(f)
        order by f.moved_on desc,f.event_key desc),'[]')) into item
        from garage_journal.flow f where f.expense_id=p_id and f.moved_on<month_end;
    end if;
  elsif p_scope='charges' then
    select jsonb_build_object('expenses',coalesce(jsonb_agg((to_jsonb(e)-'owner_id')||jsonb_build_object(
      'allocated_kopeks',coalesce((select sum(p.amount_kopeks) from garage_journal.cost_parts p where p.expense_id=e.id),0)::text)
      order by e.period_start desc,e.title,e.id),'[]'))
      into item from garage_journal.expenses e where e.owner_id=auth.uid() and e.voided_at is null;
  elsif p_scope='acts' then
    select jsonb_build_object('acts',coalesce(jsonb_agg(to_jsonb(a) order by a.act_date desc,a.number,a.order_id),'[]'))
      into item from garage_journal.acts a join public.garage_orders o on o.id=a.order_id
      where btrim(p_search)='' or strpos(lower(concat_ws(' ',a.vehicle,a.number,o.vin) collate pg_catalog."und-x-icu"),
        lower(btrim(p_search) collate pg_catalog."und-x-icu"))>0;
  elsif p_scope in ('stock','contractors') then
    select jsonb_build_object('movements',coalesce(jsonb_agg(to_jsonb(f) order by f.moved_on desc,f.event_key desc),'[]'))
      into item from garage_journal.flow f where f.moved_on>=p_month and f.moved_on<month_end
        and f.kind=case when p_scope='stock' then 'materials' else 'contractor' end;
  else
    select jsonb_build_object('movement',to_jsonb(f)) into item
      from garage_journal.flow f where f.id=p_id and f.event_key=p_scope||':'||p_id;
  end if;
  if item is null then raise exception using errcode='42501',message='Record unavailable.'; end if;
  return item;
end $$;

revoke all on function public.garage_report_month(date,text,text,boolean,jsonb,text),
  public.garage_report_detail(date,text,uuid,boolean,timestamptz,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.garage_report_month(date,text,text,boolean,jsonb,text),
  public.garage_report_detail(date,text,uuid,boolean,timestamptz,uuid,text) to authenticated;
insert into public.garage_schema_migrations(version) values('20261222050003');
notify pgrst,'reload schema';
commit;
