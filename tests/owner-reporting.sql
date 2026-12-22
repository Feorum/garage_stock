-- Synthetic monthly journal, privacy and financial corrections through public RPCs.
begin;

create function pg_temp.report_id(n integer) returns uuid language sql immutable as $$
  select ('9fcc0000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid
$$;
create function pg_temp.report_actor(n integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid
$$;
create function pg_temp.report_pick(items jsonb,key text,target text) returns jsonb language sql immutable as $$
  select item from jsonb_array_elements(items) item where item->>key=target
$$;
create function pg_temp.report_check(ok boolean,label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Owner reporting: %',label; end if;
end $$;
create function pg_temp.report_reject(command text,expected text) returns void language plpgsql as $$
begin
  begin execute command; exception when others then if sqlstate=expected then return; end if; raise; end;
  raise exception 'Expected % for %',expected,command;
end $$;
create function pg_temp.report_post(action text,draft jsonb,request uuid,reason text default null)
returns jsonb language sql as $$
  select public.garage_journal_apply(action,draft,public.garage_journal_preview(action,draft)->>'token',reason,request)
$$;
create function pg_temp.bank_alloc(first_version integer,second_version integer) returns jsonb language sql immutable as $$
  select jsonb_build_array(
    jsonb_build_object('order_id',pg_temp.report_id(1),'expected_version',first_version,'amount_kopeks',120000),
    jsonb_build_object('order_id',pg_temp.report_id(2),'expected_version',second_version,'amount_kopeks',80000))
$$;

update public.profiles set role='admin',active=true where id=pg_temp.report_actor(4);
update public.profiles set role='mechanic',active=true where id in (pg_temp.report_actor(2),pg_temp.report_actor(3));

insert into public.garage_orders(id,vehicle,vin,vehicle_group_code,source,status,closed_at,created_by)
  select pg_temp.report_id(n),'Проверочный визит '||n,'SYNTHETIC-VIN-0064','VG02',
    case when n=6 then 'owner' else 'manager' end,'closed',
    case when n=2 then '2025-03-31T21:15Z' else '2025-03-31T20:30Z' end::timestamptz,pg_temp.report_actor(1)
  from unnest(array[1,2,3,4,5,6,9]) n;
insert into public.garage_order_tasks(id,order_id,work_code,work_name,status,working_mechanic_id,completed_at)
  select pg_temp.report_id(n+10),pg_temp.report_id(n),'W01','Проверочная работа '||n,'completed',
    pg_temp.report_actor(case when n=9 then 3 else 2 end),'2025-03-31T20:30Z'
  from unnest(array[1,2,9]) n;
insert into public.garage_task_completions(task_id,order_id,work_code,work_name,mechanic_id,completed_at)
  select id,order_id,work_code,work_name,working_mechanic_id,completed_at from public.garage_order_tasks
  where id in (pg_temp.report_id(11),pg_temp.report_id(12),pg_temp.report_id(19));
insert into garage_payroll.legacy_orders(id) values(pg_temp.report_id(2)),(pg_temp.report_id(9));
insert into garage_payroll.revisions(order_id,version,actor_id,operation,prep_ids,heat_ids,amounts,frozen_lines,result)
  select pg_temp.report_id(1),1,pg_temp.report_actor(1),'close','{}','{}','[]',base.lines,
    garage_payroll.calculate(base.lines,'{}','{}','[]',null,null,true,100000,100000,100000)
  from (select jsonb_build_array(jsonb_build_object('task_id',pg_temp.report_id(11),'work_date','2025-03-31',
    'basis_kopeks',100000,'wrapping',true,'people',jsonb_build_array(
      jsonb_build_object('mechanic_id',pg_temp.report_actor(2),'name','Исполнитель А','rate_bp',1800),
      jsonb_build_object('mechanic_id',pg_temp.report_actor(3),'name','Исполнитель Б','rate_bp',200)))) lines) base;

insert into garage_act.reserved_numbers(number) select (834100+n)||'/03' from generate_series(1,5) n;
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  select pg_temp.report_id(n),(834100+n)||'/03','FIXTURE','2025-03-01','2025-03-31','SYNTHETIC-VIN-0064',
    case when amount is not null then jsonb_build_object('agreed_total_kopeks',amount) end
  from (values (1,120000),(2,80000),(3,64000),(4,36000),(5,null)) v(n,amount);

-- These two closed fixtures predate the current month. Set their close dates
-- explicitly, as the live trigger uses the current business date on insert.
alter table garage_custom.orders disable trigger garage_custom_stamp_close;
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works,closed_at)
  select pg_temp.report_id(n),pg_temp.report_actor(owner_n),'Проверочный частный визит '||n,'Тонировка','2025-03-30',
    'closed',21500,'[]','[]',
    jsonb_build_array(jsonb_build_object('id',pg_temp.report_id(n+10),'kind','work','name','Тонировка','wrapping',false,
      'payments',jsonb_build_array(jsonb_build_object('mechanic_id',pg_temp.report_actor(2),'name','Исполнитель А','kopeks',amount),
        jsonb_build_object('mechanic_id',pg_temp.report_actor(3),'name','Исполнитель Б','kopeks',0)))),'2025-03-30T12:15Z'
  from (values (7,1,5000),(8,4,7000)) v(n,owner_n,amount);
alter table garage_custom.orders enable trigger garage_custom_stamp_close;

set local role anon;
select pg_temp.report_reject($q$select public.garage_report_month('2025-04-01')$q$,'42501');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','acts')$q$,'42501');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.report_reject($q$select public.garage_report_month('2025-04-01')$q$,'42501');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','worker',pg_temp.report_actor(2))$q$,'42501');
select pg_temp.report_reject($q$select public.garage_journal_preview('result_save','{}')$q$,'42501');
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','cash',pg_temp.report_id(32))$q$,'42501');
select pg_temp.report_reject($q$select * from garage_journal.flow$q$,'42501');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
select public.garage_add_cash_movement(pg_temp.report_id(38),'mechanic','2025-04-03',1700,'cash',
  pg_temp.report_id(8),true,pg_temp.report_actor(2),null,'Private settlement of second owner',false);

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.report_reject($q$select public.garage_report_month('2025-04-02')$q$,'22023');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','visit',pg_temp.report_id(8),true)$q$,'42501');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','cash',pg_temp.report_id(38))$q$,'42501');

select public.garage_pay_save_amounts(pg_temp.report_id(12),0,
  jsonb_build_array(jsonb_build_object('mechanic_id',pg_temp.report_actor(2),'kopeks',4500)),null,false,pg_temp.report_id(49));
select public.garage_save_act_payment(pg_temp.report_id(2),0,'bank_byn','unpaid');
select public.garage_save_act_payment(pg_temp.report_id(4),0,'bank_byn','unpaid');
select public.garage_save_act_payment(pg_temp.report_id(5),0,'bank_byn','unpaid');
select public.garage_save_alfort_receipt(pg_temp.report_id(21),'2025-04-01',200000,pg_temp.bank_alloc(0,1),true);
select pg_temp.report_post('bank_replace',jsonb_build_object('id',pg_temp.report_id(21),'received_on','2025-04-02',
  'amount_kopeks',200000,'lines',pg_temp.bank_alloc(1,2),'confirm_alfort',true),pg_temp.report_id(22),'Дата из выписки');

select public.garage_add_cash_movement(pg_temp.report_id(31),'customer_cash','2025-04-01',45000,'cash',
  pg_temp.report_id(6),false,null,null,'Сверено с источником',true);
select public.garage_add_cash_movement(pg_temp.report_id(32),'mechanic','2025-04-02',12000,'cash',
  pg_temp.report_id(1),false,pg_temp.report_actor(2),null,'Проверочная выдача',false);
select public.garage_add_cash_movement(pg_temp.report_id(33),'mechanic','2025-04-03',1000,'cash',
  pg_temp.report_id(7),true,pg_temp.report_actor(2),null,'Частный визит',false);
select public.garage_add_cash_movement(pg_temp.report_id(34),'mechanic','2025-05-03',2000,'cash',
  pg_temp.report_id(7),true,pg_temp.report_actor(2),null,'Другой месяц и визит',false);
select public.garage_add_cash_movement(pg_temp.report_id(35),'mechanic_unpaid','2025-03-31',0,'none',
  pg_temp.report_id(7),true,pg_temp.report_actor(2),null,'Выплата ожидается',false);
select public.garage_add_cash_movement(pg_temp.report_id(36),'materials','2025-04-07',42000,'cash',
  null,false,null,null,'Закупка в запас',false);

do $$
declare draft jsonb; result jsonb;
begin
  draft:='{"period_start":"2025-03-01","category":"tax","title":"Проверочный налог",
    "source":"Синтетическое уведомление","expected_version":0,"amount_kopeks":13500}';
  perform pg_temp.report_post('expense_save',draft,pg_temp.report_id(41));
  perform pg_temp.report_post('expense_save',draft||'{"category":"rent","title":"Неизвестная аренда","amount_kopeks":null}',pg_temp.report_id(42));
  perform pg_temp.report_post('expense_save',draft||'{"category":"other","title":"Подтверждённый ноль","amount_kopeks":0}',pg_temp.report_id(43));
  result:=pg_temp.report_post('cash_add',jsonb_build_object('kind','other','moved_on','2025-04-09','amount_kopeks',9000,
    'method','bank_byn','custom',false,'confirmed_from_source',false,'expense_id',pg_temp.report_id(41)),pg_temp.report_id(37));
  perform pg_temp.report_check(result->'impact'->'expenses'->0->'after' @>
    '{"paid_kopeks":"9000","payments_complete":false,"version":2}','dated tax payment requires completeness recheck');
  perform pg_temp.report_post('expense_save',draft||jsonb_build_object('id',pg_temp.report_id(41),
    'payments_complete',true,'expected_version',2),pg_temp.report_id(44),'Проверены все платежи');
  for n in 101..154 loop
    perform public.garage_add_cash_movement(pg_temp.report_id(n),'materials','2025-04-18',100,'cash',
      null,false,null,null,'Проверка страницы '||n,false);
  end loop;
end $$;

do $$
declare
  march jsonb:=public.garage_report_month('2025-03-01');
  april jsonb:=public.garage_report_month('2025-04-01');
  visit jsonb; act jsonb; row_data jsonb; slip jsonb; charge jsonb; person jsonb;
begin
  perform pg_temp.report_check(march->'totals' @> '{"received":"0","spent":"0","count":0}',
    'issued and unpaid acts, accruals and current pending payout create no March movement');
  perform pg_temp.report_check(april->'totals' @> '{"received":"245000","spent":"69400","count":60}',
    '2450 BYN in actual receipts, one bank payment, expenses and payouts once');
  person:=pg_temp.report_pick(march->'staff','mechanic_id',pg_temp.report_actor(2)::text);
  perform pg_temp.report_check(person @> '{"accrued_kopeks":"23000","paid_kopeks":null,"accrual_count":2}',
    'one standard and one custom accrual in March, future April payouts excluded');
  person:=pg_temp.report_pick(april->'staff','mechanic_id',pg_temp.report_actor(2)::text);
  perform pg_temp.report_check(person @> '{"accrued_kopeks":"4500","paid_kopeks":"13000","accrual_count":1}',
    'Minsk midnight puts legacy accrual and real payouts in April and preserves privacy');

  visit:=public.garage_report_detail('2025-03-01','visit',pg_temp.report_id(1));
  row_data:=pg_temp.report_pick(visit->'visits','mechanic_id',pg_temp.report_actor(2)::text);
  perform pg_temp.report_check(row_data @> '{"closed_on":"2025-03-31","accrued_kopeks":18000,"paid_kopeks":null,"balance_kopeks":null}'
    and visit->'movements'='[]','visit accrual is known, future or unrecorded payout does not become zero or debt');
  perform pg_temp.report_check(visit->'act' @> '{"status":"unknown","receipt_id":null,"received_on":null,"payment_after_period":true}'
    and pg_temp.report_pick(march->'acts','order_id',pg_temp.report_id(2)::text)
      @> '{"status":"unpaid","transfer_kopeks":null,"payment_after_period":true}',
    'March preserves each prior act mark, before the April receipt');
  perform pg_temp.report_check(public.garage_journal_preview('cash_replace',jsonb_build_object(
    'id',pg_temp.report_id(33),'kind','mechanic','moved_on','2025-04-03','amount_kopeks',1500,
    'method','cash','order_id',pg_temp.report_id(7),'custom',true,'mechanic_id',pg_temp.report_actor(2),
    'confirmed_from_source',false))#>'{impact,balances,0}'
    @> '{"period_start":"2025-04-01","prior":"4000","next":"3500"}','April preview excludes May disbursement');
  visit:=public.garage_report_detail('2025-04-01','visit',pg_temp.report_id(1));
  row_data:=pg_temp.report_pick(visit->'visits','mechanic_id',pg_temp.report_actor(2)::text);
  perform pg_temp.report_check(row_data @> '{"accrued_kopeks":18000,"month_accrual":false,
    "month_paid_kopeks":"12000","paid_kopeks":"12000","balance_kopeks":"6000"}',
    'the same visit has a 60 BYN April remainder against its March accrual');
  perform pg_temp.report_check(visit->'order' @> '{"vin_suffix":"0064"}' and not visit->'order'?'vin',
    'four-digit VIN display preserves leading zeros without full identifier');
  act:=visit->'act';
  perform pg_temp.report_check(act @> jsonb_build_object('amount_kopeks',120000,'status','paid','receipt_id',pg_temp.report_id(22)),
    'the issued act amount stays frozen and points at the replacement payment');
  perform pg_temp.report_check(pg_temp.report_pick(march->'acts','order_id',pg_temp.report_id(3)::text)
      @> '{"amount_kopeks":64000,"status":"unknown"}'
    and pg_temp.report_pick(march->'acts','order_id',pg_temp.report_id(4)::text)
      @> '{"amount_kopeks":36000,"status":"unpaid"}'
    and pg_temp.report_pick(march->'acts','order_id',pg_temp.report_id(5)::text)
      @> '{"amount_kopeks":null,"status":"unpaid"}','known unpaid acts, unknown amount and no mark remain distinct');

  slip:=public.garage_report_detail('2025-04-01','bank',pg_temp.report_id(22))->'movement';
  perform pg_temp.report_check(slip->>'amount_kopeks'='200000' and jsonb_array_length(slip->'lines')=2
    and pg_temp.report_pick(slip->'lines','order_id',pg_temp.report_id(1)::text)->>'amount_kopeks'='120000',
    'bank detail represents one full transfer and exact per-act allocation');
  perform pg_temp.report_check(public.garage_report_detail('2025-04-01','bank',pg_temp.report_id(21))->'movement'->>'voided_at' is not null,
    'the original bank snapshot remains readable');

  charge:=pg_temp.report_pick(march->'expenses','id',pg_temp.report_id(41)::text);
  perform pg_temp.report_check(charge @> '{"amount_kopeks":13500,"paid_kopeks":null,"balance_kopeks":"13500"}'
    and pg_temp.report_pick(march->'expenses','id',pg_temp.report_id(42)::text)->'amount_kopeks'='null'
    and pg_temp.report_pick(march->'expenses','id',pg_temp.report_id(43)::text)->'amount_kopeks'='0',
    'March accrual belongs to March, before the April tax payout, and explicit expense zero is retained');
  charge:=public.garage_report_detail('2025-04-01','expense',pg_temp.report_id(41));
  perform pg_temp.report_check(charge->'expense' @> '{"amount_kopeks":13500,"paid_kopeks":"9000",
    "balance_kopeks":"4500","period_start":"2025-03-01","payments_complete":true}'
    and jsonb_array_length(charge->'movements')=1,'tax detail reconciles 135 accrued and 90 paid once');
  visit:=public.garage_report_detail('2025-03-01','visit',pg_temp.report_id(7),true);
  perform pg_temp.report_check(pg_temp.report_pick(visit->'visits','mechanic_id',pg_temp.report_actor(3)::text)->'accrued_kopeks'='0'
    and pg_temp.report_pick(visit->'visits','mechanic_id',pg_temp.report_actor(2)::text)
      @> '{"marked_on":"2025-03-31","paid_kopeks":null}',
    'custom zero accrual and pending mark remain separate');
  visit:=public.garage_report_detail('2025-03-01','visit',pg_temp.report_id(9));
  perform pg_temp.report_check(pg_temp.report_pick(visit->'visits','mechanic_id',pg_temp.report_actor(3)::text)
    @> '{"accrued_kopeks":null,"balance_kopeks":null}', 'unknown historical accrual is not a recorded zero');
end $$;

do $$
declare
  first_page jsonb:=public.garage_report_month('2025-04-01','проверка страницы','materials');
  second_page jsonb;
  filtered jsonb;
  old_id uuid:=pg_temp.report_id(154);
begin
  second_page:=public.garage_report_month('2025-04-01','ПРОВЕРКА СТРАНИЦЫ','materials',false,
    first_page->'next',first_page->>'snapshot');
  perform pg_temp.report_check(jsonb_array_length(first_page->'rows')=50
    and jsonb_array_length(second_page->'rows')=4 and second_page->'next'='null'
    and first_page->'snapshot'=second_page->'snapshot'
    and first_page->'selection'=second_page->'selection'
    and second_page->'selection' @> '{"received":"0","spent":"5400","count":54}'
    and second_page->'totals' @> '{"received":"245000","spent":"69400"}',
    'stable case-insensitive pages preserve whole filtered and whole journal totals');
  perform pg_temp.report_check((select count(distinct item->>'event_key')=54
    from jsonb_array_elements((first_page->'rows')||(second_page->'rows')) item)
    and (first_page->'rows'->49->>'event_key')>(second_page->'rows'->0->>'event_key'),
    'same-day rows have deterministic, gap-free keyset ordering');
  perform pg_temp.report_reject(format('select public.garage_report_month(%L,%L,%L,false,%L,null)',
    '2025-04-01','проверка страницы','materials',first_page->'next'),'22023');

  filtered:=public.garage_report_month('2025-04-01','834101/03','in',true);
  perform pg_temp.report_check(public.garage_report_month('2025-04-01','SYNTHETIC-VIN-0064','alfort')->'selection'
      @> '{"received":"200000","count":1}', 'full VIN can find an act in a shared bank payment');
  perform pg_temp.report_check(filtered->'selection' @> '{"received":"200000","spent":"0","count":2}',
    'act-number search finds active and cancelled shared receipt, counting actual income once');
  filtered:=public.garage_report_month('2025-04-01','ПРОВЕРОЧНЫЙ НАЛОГ','tax');
  perform pg_temp.report_check(filtered->'selection' @> '{"received":"0","spent":"9000","count":1}',
    'search and tax filter select the single real tax payment');

  perform pg_temp.report_post('cash_void',jsonb_build_object('id',old_id),pg_temp.report_id(54),'Ошибочная строка');
  perform pg_temp.report_reject(format('select public.garage_report_month(%L,%L,%L,false,%L,%L)',
    '2025-04-01','проверка страницы','materials',first_page->'next',first_page->>'snapshot'),'40001');
  perform pg_temp.report_check(public.garage_report_month('2025-04-01','проверка страницы','materials',true)->'selection'
    @> '{"received":"0","spent":"5300","count":54}', 'cancelled row visible but absent from money');
end $$;

do $$
declare
  draft jsonb:=jsonb_build_object('id',pg_temp.report_id(32),'kind','mechanic','moved_on','2025-04-02',
    'amount_kopeks',15000,'method','cash','order_id',pg_temp.report_id(1),'custom',false,
    'mechanic_id',pg_temp.report_actor(2),'note','Проверочная выдача','confirmed_from_source',false);
  request uuid:=pg_temp.report_id(56);
  preview jsonb;
  posted jsonb;
  history jsonb;
  person jsonb;
  point_in_time jsonb;
begin
  preview:=public.garage_journal_preview('cash_replace',draft);
  perform pg_temp.report_check(preview->>'reason_required'='true' and preview->'before'->>'amount_kopeks'='12000'
    and preview->'impact'->'money_by_period'->0 @> '{"outflow_delta_kopeks":"3000","net_delta_kopeks":"-3000"}',
    'cash replacement previews 30 BYN reduction in actual cash');
  posted:=public.garage_journal_apply('cash_replace',draft,preview->>'token','Уточнили по квитанции',request);
  perform pg_temp.report_check(public.garage_journal_apply('cash_replace',draft,preview->>'token','Уточнили по квитанции',request)=posted
    and posted->>'id'=request::text,'exact retry returns the saved correction, without further postings');
  perform pg_temp.report_reject(format('select public.garage_journal_apply(%L,%L,%L,%L,%L)',
    'cash_replace',draft,preview->>'token','Изменённая причина',request),'22023');
  history:=public.garage_report_detail('2025-04-01','history',request)->'changes';
  perform pg_temp.report_check(jsonb_array_length(history)=2 and history->1->>'action'='cash_add' and history->0
    @> jsonb_build_object('action','cash_replace','source_id',pg_temp.report_id(32),'replacement_id',request,
      'reason','Уточнили по квитанции','before_data',jsonb_build_object('amount_kopeks',12000),
      'after_data',jsonb_build_object('amount_kopeks',15000))
    and history->0->>'actor' is not null and history->0->>'occurred_at' is not null,
    'owner can follow both versions and creation by replacement ID with actor, timestamp and reason');
  person:=pg_temp.report_pick(public.garage_report_detail('2025-04-01','visit',pg_temp.report_id(1))->'visits',
    'mechanic_id',pg_temp.report_actor(2)::text);
  perform pg_temp.report_check(person @> '{"balance_kopeks":"3000","accrued_kopeks":18000,"paid_kopeks":"15000"}'
    and public.garage_report_month('2025-04-01')->'totals' @> '{"received":"245000","spent":"72300"}',
    'revised disbursement changes cash and balance but not the saved accrual');
  point_in_time:=public.garage_report_detail('2025-05-01','worker',pg_temp.report_actor(2))->'visits';
  perform pg_temp.report_check(pg_temp.report_pick(point_in_time,'order_id',pg_temp.report_id(1)::text)
    @> '{"balance_kopeks":"3000","paid_kopeks":"15000","month_paid_kopeks":null}',
    'a prior visit outstanding in May remains visible alongside a different May visit');
  perform pg_temp.report_check(pg_temp.report_pick(point_in_time,'order_id',pg_temp.report_id(7)::text)
    @> '{"paid_kopeks":"3000","month_paid_kopeks":"2000","balance_kopeks":"2000"}',
    'May visit lifetime uses both months of payouts without pulling money from other visits');
  perform pg_temp.report_check(public.garage_report_detail('2025-06-01','workers')->'workers'
    @> jsonb_build_array(jsonb_build_object('mechanic_id',pg_temp.report_actor(2))),
    'a recipient with no payment or closure in June is still reachable by identity');
end $$;

savepoint history_chain;
do $$
declare draft jsonb; history jsonb;
begin
  draft:=jsonb_build_object('id',pg_temp.report_id(56),'kind','mechanic','moved_on','2025-04-02',
    'amount_kopeks',14000,'method','cash','order_id',pg_temp.report_id(1),'custom',false,
    'mechanic_id',pg_temp.report_actor(2),'confirmed_from_source',false);
  perform pg_temp.report_post('cash_replace',draft,pg_temp.report_id(57),'Вторая сверка');
  history:=public.garage_report_detail('2025-04-01','history',pg_temp.report_id(57))->'changes';
  perform pg_temp.report_check(jsonb_array_length(history)=3 and history->0->>'reason'='Вторая сверка'
    and history->1->>'reason'='Уточнили по квитанции' and history#>>'{2,after_data,amount_kopeks}'='12000'
    and public.garage_report_detail('2025-04-01','history',pg_temp.report_id(32))->'changes'=history,
    'all replacement IDs open the complete chain in reverse chronological order');
end $$;
rollback to savepoint history_chain;

do $$
declare
  visit uuid:=pg_temp.report_id(1);
  view_data jsonb:=public.garage_report_detail('2025-03-01','visit',visit);
  saved_values jsonb:='{"work_date":"2025-03-31","revenue_kopeks":120000,
    "consumables_kopeks":null,"labor_kopeks":20000,"rent_kopeks":0,"other_kopeks":0,"tint_assigned":false}';
  draft jsonb;
  current_film jsonb;
  film_draft jsonb;
  before_result jsonb;
  reply jsonb;
  preview jsonb;
begin
  perform pg_temp.report_check(view_data->'result'->'reference'
    @> '{"work_date":"2025-03-31","film_kopeks":null,"labor_kopeks":20000,"revenue_kopeks":120000}',
    'financial result reference uses closure calculations and frozen act rather than cash');
  draft:=jsonb_build_object('order_id',visit,'custom',false,'expected_version',0,
    'expected_terms_version',(public.garage_order_result_terms()->>'version')::integer,
    'source_token',view_data->'result'->>'source_token','result',saved_values);
  reply:=pg_temp.report_post('result_save',draft,pg_temp.report_id(61));
  perform pg_temp.report_check(reply->'after' @> '{"version":1,"consumables_kopeks":null,"result_kopeks":null}',
    'saving a partial work result preserves unknown expense and known revenue separately');

  view_data:=public.garage_report_detail('2025-03-01','visit',visit);
  before_result:=view_data->'result';
  draft:=draft||'{"expected_version":1}'||jsonb_build_object('source_token',before_result->>'source_token',
    'result',saved_values||'{"consumables_kopeks":0}');
  preview:=public.garage_journal_preview('result_save',draft);
  perform pg_temp.report_check(preview->>'reason_required'='true' and preview->'after'->>'result_kopeks'='100000',
    'explicit zero closes a missing part only with owner confirmation');

  current_film:=public.garage_order_film(visit);
  film_draft:=jsonb_build_object('order_id',visit,'custom',false,
    'expected_version',(current_film->>'version')::integer,'price_token',current_film->>'price_token',
    'mode','order','amount_kopeks',0,'works','{}'::jsonb);
  reply:=pg_temp.report_post('film_save',film_draft,pg_temp.report_id(62));
  perform pg_temp.report_check(reply->'after' @> '{"amount_kopeks":0,"mode":"order","version":1}'
    and reply->'impact'->'money_by_period'='[]','zero consumption is never a cash charge');
  perform pg_temp.report_reject(format('select public.garage_journal_apply(%L,%L,%L,%L,%L)',
    'result_save',draft,preview->>'token','Проверили расход',pg_temp.report_id(63)),'40001');

  view_data:=public.garage_report_detail('2025-03-01','visit',visit);
  perform pg_temp.report_check(view_data->'result'->'saved'=before_result->'saved'
    and view_data->'result'->'reference'->>'film_kopeks'='0',
    'changed material inputs leave the prior result intact for comparison');
  draft:=draft||jsonb_build_object('source_token',view_data->'result'->>'source_token');
  reply:=pg_temp.report_post('result_save',draft,pg_temp.report_id(63),'Подтвердили нулевой расход');
  perform pg_temp.report_check(reply#>'{before,reference,film_kopeks}'='null'
    and reply#>>'{after,reference,film_kopeks}'='0','the audit retains the original source and the actual new source');
  perform pg_temp.report_check(reply->'after' @> '{"version":2,"consumables_kopeks":0,"result_kopeks":100000}',
    'confirming the current source updates exactly one saved result');
  current_film:=public.garage_order_film(visit);
  film_draft:=film_draft||jsonb_build_object('expected_version',1,'mode','works','amount_kopeks',null,
    'works',jsonb_build_object(pg_temp.report_id(11),4200),'price_token',current_film->>'price_token');
  reply:=pg_temp.report_post('film_save',film_draft,pg_temp.report_id(64),'Перейти на расход по работам');
  perform pg_temp.report_check(reply->'after' @> '{"mode":"works","amount_kopeks":4200,"version":2}'
    and public.garage_order_film(visit)->'amount_kopeks'='null',
    'film mode correction replaces whole-car cost with actual work amounts');
  view_data:=public.garage_report_detail('2025-03-01','visit',visit);
  perform pg_temp.report_check(view_data->'result'->'reference'->>'film_kopeks'='4200'
    and view_data->'result'->'saved'->>'consumables_kopeks'='0',
    'per-work consumption still requires deliberate resync into result');
  before_result:=pg_temp.report_pick(public.garage_report_month('2025-03-01')->'results','order_id',visit::text);
  perform pg_temp.report_check(before_result @> '{"vin_suffix":"0064","result_kopeks":100000}' and not before_result?'order_number',
    'saved result identifies the visit without a technical order number');
end $$;

do $$
declare
  visit uuid:=pg_temp.report_id(1);
  custom_visit uuid:=pg_temp.report_id(7);
  legacy_visit uuid:=pg_temp.report_id(2);
  mechanic uuid:=pg_temp.report_actor(2);
  draft jsonb;
  payroll jsonb:=public.garage_order_payroll(visit);
  reply jsonb;
  before_cash jsonb:=public.garage_report_month('2025-04-01')->'totals';
  detail jsonb;
begin
  draft:=jsonb_build_object('order_id',visit,'custom',false,'expected_token',payroll->>'token','mechanic_id',mechanic,
    'amount_kopeks',17001,'zero_confirmed',false);
  reply:=pg_temp.report_post('payroll_save',draft,pg_temp.report_id(65),'Точная сумма начисления');
  perform pg_temp.report_check(reply->'before' @> '{"amount_kopeks":18000,"version":1,"total_kopeks":20000}'
    and reply->'after' @> '{"amount_kopeks":17001,"version":2,"total_kopeks":19001}',
    'closed standard payroll correction uses exact kopeks and preserves the other recipient');
  detail:=public.garage_report_detail('2025-03-01','visit',visit);
  perform pg_temp.report_check(detail->'result'->'saved'->>'labor_kopeks'='20000'
    and detail->'result'->'reference'->>'labor_kopeks'='19001' and detail->'act'->>'amount_kopeks'='120000',
    'corrected payroll does not rewrite saved result or issued amount');

  draft:=jsonb_build_object('order_id',legacy_visit,'custom',false,'expected_version',1,'task_id',pg_temp.report_id(12),
    'amounts',jsonb_build_array(jsonb_build_object('mechanic_id',mechanic,'kopeks',4801)),'zero_confirmed',false);
  reply:=pg_temp.report_post('legacy_pay',draft,pg_temp.report_id(66),'Уточнили старое начисление');
  perform pg_temp.report_check(reply->'before' @> '{"version":1,"amount_kopeks":4500}'
    and reply->'after' @> '{"version":2,"amount_kopeks":4801}'
    and public.garage_pay_history(pg_temp.report_id(12))->0 @> '{"reason":"Уточнили старое начисление"}',
    'legacy journal delegates exact work-pay correction to historical versioned registry');

  draft:=jsonb_build_object('order_id',custom_visit,'custom',true,
    'expected_version',(public.garage_custom_orders(custom_visit)->>'version')::integer,
    'field','works','work_id',pg_temp.report_id(17),'mechanic_id',mechanic,'amount_kopeks',5201,'zero_confirmed',false);
  reply:=pg_temp.report_post('custom_pay',draft,pg_temp.report_id(67),'Уточнили труд по нестандартному визиту');
  perform pg_temp.report_check(reply->'before' @> '{"amount_kopeks":5000}' and reply->'after' @> '{"amount_kopeks":5201}'
    and public.garage_custom_orders(custom_visit)->>'customer_kopeks'='21500',
    'custom work accrual correction does not change the contractual customer price');
  perform pg_temp.report_check(public.garage_report_month('2025-04-01')->'totals'=before_cash,
    'standard, custom and legacy work-pay corrections create no posted movement');
  perform pg_temp.report_check(public.garage_report_detail('2025-03-01','history',visit)->'changes'
    @> '[{"action":"film_save","reason":"Перейти на расход по работам"},
      {"action":"result_save","reason":"Подтвердили нулевой расход"},{"action":"payroll_save","reason":"Точная сумма начисления"}]',
    'owner history records all domain corrections through the same audit path');
end $$;

savepoint shared_cost;
do $$
declare
  charge uuid:=pg_temp.report_id(72);
  visit uuid;
  basis jsonb;
  draft jsonb; out_data jsonb; summary jsonb;
  saved jsonb:='{"work_date":"2024-10-02","revenue_kopeks":50000,"consumables_kopeks":0,
    "labor_kopeks":0,"rent_kopeks":15000,"other_kopeks":0,"tint_assigned":false}';
  expense jsonb:='{"period_start":"2024-10-01","category":"rent","title":"Общая аренда",
    "source":"Учебный договор","expected_version":0,"amount_kopeks":30000}';
begin
  perform pg_temp.report_post('expense_save',expense,charge);
  for i in 3..7 loop
    visit:=pg_temp.report_id(i);
    basis:=public.garage_report_detail('2024-10-01','visit',visit,i=7)->'result';
    draft:=jsonb_build_object('order_id',visit,'custom',i=7,'expected_version',0,
      'source_token',basis->>'source_token','result',saved,'rent_id',charge);
    if i=3 then
      perform pg_temp.report_reject(format('select public.garage_journal_preview(%L,%L)','result_save',
        jsonb_set(draft,'{result,work_date}','"2024-11-02"')),'55000');
    end if;
    if i>4 then
      perform pg_temp.report_reject(format('select public.garage_journal_preview(%L,%L)','result_save',draft),'55000');
      draft:=jsonb_set(draft-'rent_id','{result,rent_kopeks}','0');
    end if;
    if i=7 then draft:=jsonb_set(draft,'{result,consumables_kopeks}','null'); end if;
    out_data:=pg_temp.report_post('result_save',draft,pg_temp.report_id(73+i));
    summary:=public.garage_report_month('2024-10-01')->'work_summary';
    perform pg_temp.report_check(out_data#>'{impact,work_by_period,0,after}'=summary,
      'preview work impact matches saved month');
    if i=3 then
      perform pg_temp.report_check(jsonb_array_length(out_data#>'{impact,work_by_period}')=2
        and out_data#>>'{impact,work_by_period,1,after,period_start}'='2025-03-01'
        and (out_data#>>'{impact,work_by_period,1,before,visit_count}')::int
          =(out_data#>>'{impact,work_by_period,1,after,visit_count}')::int+1,
        'the first result also clears a pending visit in its original close month');
      perform pg_temp.report_check(summary @> '{"allocated_kopeks":"15000","additional_kopeks":"15000","result_kopeks":"20000"}',
        'partial split charges only the remainder at month level');
      perform pg_temp.report_reject(format('select public.garage_save_order_result(%L,false,1,%L,gen_random_uuid())',
        visit,saved||'{"rent_kopeks":15001}'),'55000');
    elsif i=4 then
      perform pg_temp.report_check(summary @> '{"allocated_kopeks":"30000","additional_kopeks":"0","result_kopeks":"70000"}',
        'one shared 300 split across two vehicles reduces the work result by 300, not 600');
    end if;
  end loop;
  perform pg_temp.report_check(summary @> '{"visit_count":5,"known_count":4,"result_kopeks":null,"known_kopeks":"170000"}',
    'one missing material value yields a known subtotal of four visits, not a complete result');
  perform pg_temp.report_check(jsonb_array_length(public.garage_report_detail('2024-10-01','expense',charge)->'allocations')=2,
    'every component of a distributed cost is reachable from the charge');
  perform pg_temp.report_reject(format('select public.garage_journal_preview(%L,%L)','expense_save',
    expense||jsonb_build_object('id',charge,'expected_version',1,'amount_kopeks',29999)),'55000');
  perform pg_temp.report_reject(format('select public.garage_journal_preview(%L,%L)','expense_void',
    jsonb_build_object('id',charge,'expected_version',1)),'55000');
  draft:=jsonb_set(draft||'{"expected_version":1}','{result,consumables_kopeks}','0');
  out_data:=pg_temp.report_post('result_save',draft,pg_temp.report_id(83),'Подтвердили ноль');
  perform pg_temp.report_check(out_data#>>'{impact,work_by_period,0,after,result_kopeks}'='220000',
    'confirmed zero completes the result without a duplicate charge');
  visit:=pg_temp.report_id(3);
  basis:=public.garage_report_detail('2024-10-01','visit',visit)->'result';
  draft:=jsonb_build_object('order_id',visit,'custom',false,'expected_version',1,
    'source_token',basis->>'source_token','result',saved,'rent_id',null);
  out_data:=pg_temp.report_post('result_save',draft,pg_temp.report_id(84),'Это отдельная аренда');
  perform pg_temp.report_check(out_data#>>'{after,version}'='2'
    and out_data#>>'{impact,work_by_period,0,after,result_kopeks}'='205000',
    'a standalone cost with the same numeric amount has its own version and is deducted separately');
end $$;
rollback to savepoint shared_cost;

savepoint undated_visit;
reset role;
alter table garage_custom.orders disable trigger garage_custom_stamp_close;
update garage_custom.orders set closed_at=null where id=pg_temp.report_id(7);
alter table garage_custom.orders enable trigger garage_custom_stamp_close;
update garage_act.documents set act_date='2025-04-05' where order_id in (pg_temp.report_id(1),pg_temp.report_id(3));
set local role authenticated;
select pg_temp.report_check(pg_temp.report_pick(public.garage_report_detail('2025-03-01','worker',pg_temp.report_actor(2))->'visits',
  'order_id',pg_temp.report_id(1)::text)->'act_number'='null','a later act is also hidden on the recipient view');
select pg_temp.report_check(public.garage_report_detail('2025-03-01','visit',pg_temp.report_id(3))->'act'='null'
  and public.garage_report_detail('2025-04-01','visit',pg_temp.report_id(3))->'act'->>'act_date'='2025-04-05',
  'an act issued after month end cannot appear in the earlier visit report');
select pg_temp.report_check(pg_temp.report_pick(
  public.garage_report_detail('2025-04-01','visit',pg_temp.report_id(7),true)->'visits',
  'mechanic_id',pg_temp.report_actor(2)::text)
  @> '{"closed_on":null,"accrued_kopeks":5201,"paid_kopeks":"1000","balance_kopeks":null,"month_accrual":false}',
  'an undated historic close preserves the accrual but never implies a balance as of a historical date');
rollback to savepoint undated_visit;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','visit',pg_temp.report_id(7),true)$q$,'42501');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','cash',pg_temp.report_id(33))$q$,'42501');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','expense',pg_temp.report_id(41))$q$,'42501');
select pg_temp.report_reject($q$select public.garage_report_detail('2025-04-01','cash',pg_temp.report_id(37))$q$,'42501');
select pg_temp.report_reject(format('select public.garage_journal_preview(%L,%L)','custom_pay',
  jsonb_build_object('order_id',pg_temp.report_id(7),'custom',true,'expected_version',2,'field','works',
    'work_id',pg_temp.report_id(17),'mechanic_id',pg_temp.report_actor(2),'amount_kopeks',1,'zero_confirmed',false)),'42501');
select pg_temp.report_check(public.garage_report_detail('2025-04-01','history',pg_temp.report_id(56))->'changes'='[]',
  'another active owner cannot read the original actor audit');
select pg_temp.report_check(public.garage_report_month('2025-04-01','Проверочный налог','tax')->'selection'
  @> '{"spent":"0","count":0}', 'another owner cannot search linked private charge');
select pg_temp.report_check(public.garage_report_detail('2025-04-01','cash',pg_temp.report_id(38))->'movement'->>'amount_kopeks'='1700',
  'the second owner retains access to their own custom disbursement');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.report_check(public.garage_my_statement()->'accruals' @> jsonb_build_array(
  jsonb_build_object('order_id',pg_temp.report_id(1),'accrued_kopeks',17001))
  and not public.garage_my_statement()?'totals','personal earnings reflect updated own amounts with no owner total');
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select pg_temp.report_check(not exists(select from jsonb_array_elements(public.garage_my_statement()->'payouts') p
    where p->>'order_id' in (pg_temp.report_id(1)::text,pg_temp.report_id(7)::text))
  and public.garage_my_statement()->'accruals' @> jsonb_build_array(jsonb_build_object('order_id',pg_temp.report_id(1),'accrued_kopeks',2000)),
  'the other mechanic keeps their own accrual and cannot see corrected payouts');
rollback;
