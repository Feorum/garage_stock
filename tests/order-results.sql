-- Owner order-result acceptance uses synthetic orders, then rolls everything back.
begin;

create function pg_temp.result_check(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Order results: %',label; end if;
end $$;

create function pg_temp.reject_result(command text, expected text) returns void language plpgsql as $$
begin
  begin execute command; exception when others then if sqlstate=expected then return; end if; raise; end;
  raise exception 'Expected % for %',expected,command;
end $$;

create function pg_temp.result_order(n integer) returns uuid language sql immutable as $$
  select ('9e000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid
$$;

create function pg_temp.result_values(day date, labor bigint, tint boolean default false) returns jsonb
language sql immutable as $$
  select jsonb_build_object('work_date',day,'revenue_kopeks',41000,'consumables_kopeks',5000,
    'labor_kopeks',labor,'rent_kopeks',0,'other_kopeks',1000,'tint_assigned',tint)
$$;

update public.profiles set role='admin' where id='00000000-0000-4000-8000-000000000004';
insert into public.garage_orders(id,vehicle,vehicle_group_code,source,status,closed_at,created_by)
  select pg_temp.result_order(n),'Синтетический расчёт '||n,'VG02','owner','closed',
    '2027-02-01T10:00Z','00000000-0000-4000-8000-000000000001' from generate_series(1,2) n;
insert into public.garage_order_tasks(id,order_id,work_code,work_name,status,working_mechanic_id,completed_at)
  values(pg_temp.result_order(11),pg_temp.result_order(1),'W01','Работа','completed',
    '00000000-0000-4000-8000-000000000002','2027-01-31T22:30Z');
insert into public.garage_task_completions(task_id,order_id,work_code,work_name,mechanic_id,completed_at)
  values(pg_temp.result_order(11),pg_temp.result_order(1),'W01','Работа',
    '00000000-0000-4000-8000-000000000002','2027-01-31T22:30Z');
insert into garage_pay.film_revisions(order_id,version,request_id,request,response,byte_start,bytes)
  values(pg_temp.result_order(1),1,gen_random_uuid(),'{}','{"mode":"order","amount_kopeks":4300}',0,convert_to('x','UTF8'));
insert into garage_payroll.revisions(order_id,version,actor_id,operation,prep_ids,heat_ids,amounts,result)
  values(pg_temp.result_order(1),1,'00000000-0000-4000-8000-000000000001','close','{}','{}','[]',
    jsonb_build_object('closed',true,'people','[{}]'::jsonb,'missing_rates','[]'::jsonb,'missing_prices','[]'::jsonb,
      'total_kopeks',9900,'lines',jsonb_build_array(jsonb_build_object('task_id',pg_temp.result_order(11),'people','[{}]'::jsonb))));
insert into garage_act.reserved_numbers(number) values('891771/02'),('891772/02');
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  select pg_temp.result_order(n),num,'TEST','2027-01-01','2027-02-01','TEST',snapshot
  from (values (1,'891771/02','{"allocated":{"work1":41000}}'::jsonb), (2,'891772/02',null)) v(n,num,snapshot);
insert into garage_custom.orders(id,owner_id,vehicle,visit_date,status,customer_kopeks,payments,allocations,works)
  select pg_temp.result_order(n),owner_id,'Синтетический нестандартный '||n,date '2027-02-03','closed',21500,payments,'[]',
    '[{"payments":[{"kopeks":5000}]}]'
  from (values(3,'00000000-0000-4000-8000-000000000001'::uuid,'[{"name":"Отдельная сумма","kopeks":1500}]'::jsonb),
    (4,'00000000-0000-4000-8000-000000000004'::uuid,'[]'::jsonb)) tests(n,owner_id,payments);

set local role anon;
select pg_temp.reject_result($q$select public.garage_order_results('2027-02-01')$q$,'42501');
select pg_temp.reject_result($q$select public.garage_order_result_terms()$q$,'42501');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.reject_result($q$select public.garage_order_result_choices('')$q$,'42501');
select pg_temp.reject_result($q$select public.garage_order_result_terms()$q$,'42501');
select pg_temp.reject_result($q$select public.garage_save_order_result_terms(0,'{}',gen_random_uuid())$q$,'42501');
select pg_temp.reject_result($q$select public.garage_order_result(pg_temp.result_order(1),false)$q$,'42501');
select pg_temp.reject_result($q$select public.garage_save_order_result(pg_temp.result_order(1),false,0,pg_temp.result_values('2027-02-01',0),gen_random_uuid())$q$,'42501');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.reject_result($q$select * from garage_results.orders$q$,'42501');
select pg_temp.reject_result($q$select * from garage_results.terms$q$,'42501');
select pg_temp.result_check(public.garage_order_result_terms() @> '{"version":0,"tint_payee":null,"tint_kopeks":null,
  "geely_film_kopeks":null,"custom_film_kopeks":null}','private rates start blank');
select pg_temp.reject_result($q$select public.garage_order_result(pg_temp.result_order(4),true)$q$,'42501');
select pg_temp.reject_result($q$select public.garage_save_order_result(pg_temp.result_order(4),true,0,pg_temp.result_values('2027-02-01',0),gen_random_uuid())$q$,'42501');
select pg_temp.reject_result($q$select public.garage_order_results('2027-02-02')$q$,'22023');
select pg_temp.result_check(
  jsonb_array_length(public.garage_order_result_choices('Синтетический нестандартный'))=1,'custom search is scoped');
select pg_temp.result_check(
  jsonb_array_length(public.garage_order_result_choices('расчёт 1'))=1,'standard search by vehicle');
select pg_temp.result_check(
  (public.garage_order_result(pg_temp.result_order(1),false)->'reference') @> '{"revenue_kopeks":41000,"film_kopeks":4300,
    "labor_kopeks":9900,"work_date":"2027-02-01","issued_act":true}',
  'frozen document amount, stored film and complete saved payroll, Minsk work day');
select pg_temp.result_check(
  (public.garage_order_result(pg_temp.result_order(2),false)->'reference') @> '{"revenue_kopeks":null,"issued_act":true}',
  'no current quote or rate substituted for missing issued amount');
select pg_temp.result_check(
  (public.garage_order_result(pg_temp.result_order(3),true)->'reference') @> '{"revenue_kopeks":21500,"labor_kopeks":5000,"separate_custom_amounts":true}',
  'separate custom amounts are reported without adding them to accruals');

do $$
declare
  request uuid := gen_random_uuid();
  terms_request uuid := gen_random_uuid();
  terms_config jsonb := '{"tint_payee":"Мастер испытаний","tint_kopeks":8637,"geely_film_kopeks":3719,"custom_film_kopeks":2618}';
  updated_terms jsonb := '{"tint_payee":"Второй мастер стенда","tint_kopeks":7212,"geely_film_kopeks":3819,"custom_film_kopeks":2718}';
  first_values jsonb := pg_temp.result_values('2027-01-31',0)-'tint_assigned';
  result jsonb;
begin
  perform pg_temp.result_check(public.garage_save_order_result_terms(0,terms_config,terms_request)=
    terms_config||'{"version":1}', 'private synthetic settings confirmed');
  perform public.garage_save_act_payment(pg_temp.result_order(1),0,'bank_byn','paid');
  result := public.garage_save_order_result(pg_temp.result_order(1),false,0,first_values,request);
  perform pg_temp.result_check(result @> '{"version":1,"after_consumables_kopeks":36000,"result_kopeks":35000,"tint_assigned":false,
    "rent_kopeks":0}', 'paid act status does not affect accrual arithmetic');
  perform pg_temp.result_check(public.garage_save_order_result(pg_temp.result_order(1),false,0,first_values,request)=result,
    'request replay after transport failure');
  perform pg_temp.reject_result($q$select public.garage_save_order_result(pg_temp.result_order(1),false,0,
    pg_temp.result_values('2027-02-01',10000,true),gen_random_uuid())$q$,'40001');

  perform pg_temp.reject_result($q$select public.garage_save_order_result(pg_temp.result_order(1),false,1,
    pg_temp.result_values('2027-02-01',null,true),gen_random_uuid(),0)$q$,'40001');
  result := public.garage_save_order_result(pg_temp.result_order(1),false,1,pg_temp.result_values('2027-02-01',null,true),gen_random_uuid(),1);
  perform pg_temp.result_check(result @> '{"version":2,"tint_payee":"Мастер испытаний","tint_kopeks":8637,"total_labor_kopeks":null,
    "result_kopeks":null}', 'tint alone does not establish total labor');
  perform pg_temp.result_check(public.garage_save_order_result_terms(1,updated_terms,gen_random_uuid()) @> '{"version":2,"tint_kopeks":7212}',
    'settings can change without rewriting saved orders');
  perform pg_temp.result_check(public.garage_save_order_result_terms(0,terms_config,terms_request) @> '{"version":1}',
    'old terms receipt can be retried after a newer version');
  perform pg_temp.result_check(public.garage_order_result_terms() @> '{"version":2}',
    'replaying old terms never reverts active settings');
  perform pg_temp.reject_result($q$select public.garage_save_order_result_terms(1,'{"tint_payee":null,"tint_kopeks":null,
    "geely_film_kopeks":null,"custom_film_kopeks":null}',gen_random_uuid())$q$,'40001');
  perform pg_temp.reject_result($q$select public.garage_save_order_result(pg_temp.result_order(1),false,2,
    pg_temp.result_values('2027-02-01',10000,true),gen_random_uuid(),1)$q$,'40001');
  result := public.garage_save_order_result(pg_temp.result_order(1),false,2,pg_temp.result_values('2027-02-01',10000,true),gen_random_uuid());
  perform pg_temp.result_check(result @> '{"version":3,"tint_payee":"Мастер испытаний","tint_kopeks":8637,
    "total_labor_kopeks":18637,"result_kopeks":16363}', 'stored contractor and rate carry forward once');
  perform pg_temp.result_check(public.garage_save_order_result(pg_temp.result_order(1),false,3,
    pg_temp.result_values('2027-02-01',10000,true),gen_random_uuid())=result,'identical confirmed calculation does not increment version');
  perform pg_temp.result_check(public.garage_save_order_result(pg_temp.result_order(1),false,0,first_values,request)->'version'='1',
    'retry receipt retained after a later correction');
  perform pg_temp.result_check((public.garage_order_result(pg_temp.result_order(1),false)->'saved')=result,
    'old receipt replay never overwrites newer values');
  perform pg_temp.result_check(public.garage_order_results('2027-01-01')='[]',
    'moving work date removes only the former month row');

  result := public.garage_save_order_result(pg_temp.result_order(3),true,0,pg_temp.result_values('2027-02-28',null),gen_random_uuid());
  perform pg_temp.result_check(result @> '{"version":1,"after_consumables_kopeks":36000,"result_kopeks":null}', 'unknown labor is separate from known zero expense');
  perform pg_temp.result_check(jsonb_array_length(public.garage_order_results('2027-02-01'))=2,
    'standard and custom accounting share one work month');
end $$;

select public.garage_permanently_delete_order(pg_temp.result_order(3),true,1,gen_random_uuid());
select pg_temp.result_check(jsonb_array_length(public.garage_order_results('2027-02-01'))=1,'permanent deletion removes the custom calculation');
reset role;
update public.garage_orders set deleted_at=now() where id=pg_temp.result_order(1);
set local role authenticated;
select pg_temp.result_check((public.garage_order_results('2027-02-01')->0->'archived')='true',
  'soft archive retains the saved calculation');
reset role;
select pg_temp.result_check((select count(*)=1 from garage_results.orders),'one durable active calculation after replay and corrections');
rollback;
