-- Last fixture in the disposable browser-test database. No client uses real data.
-- Includes different visits with identical VIN endings, a multi-act receipt,
-- a custom order, a zero-cash marker and five separately saved work results.
begin;
create function pg_temp.j(n integer) returns uuid language sql immutable as $$
  select ('9efa0000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid
$$;
create function pg_temp.post(action text, draft jsonb, n integer) returns jsonb language sql as $$
  select public.garage_journal_apply(action,draft,public.garage_journal_preview(action,draft)->>'token',
    'Сверено по учебному документу',pg_temp.j(n))
$$;
insert into auth.users(id,email,raw_user_meta_data)
  select pg_temp.j(n),'fixture'||n||'@example.invalid',jsonb_build_object('name',person)
  from (values (11,'Илья'),(12,'Антон'),(13,'Олег')) p(n,person);
update public.profiles set role='mechanic',active=true
  where id in (pg_temp.j(11),pg_temp.j(12),pg_temp.j(13));

insert into public.garage_orders(id,vehicle,vin,vehicle_group_code,source,status,closed_at,created_by)
  select pg_temp.j(n),vehicle,'TEST00000000'||n||'0064','VG02','manager','closed',
    '2024-12-10T10:00Z'::timestamptz+n*interval '1 day','00000000-0000-4000-8000-000000000001'
  from (values (1,'X70'),(2,'EX5'),(3,'S50'),(4,'X50+')) v(n,vehicle);
insert into public.garage_order_tasks(id,order_id,work_code,work_name,status,working_mechanic_id,completed_at)
  select pg_temp.j(20+n),pg_temp.j(n),'W01','Капот','completed',pg_temp.j(w),
    '2024-12-10T10:00Z'::timestamptz+n*interval '1 day'
  from (values (1,11),(2,11),(3,12),(4,13)) v(n,w);
insert into public.garage_task_completions(task_id,order_id,work_code,work_name,mechanic_id,completed_at)
  select id,order_id,work_code,work_name,working_mechanic_id,completed_at from public.garage_order_tasks
  where id in (pg_temp.j(21),pg_temp.j(22),pg_temp.j(23),pg_temp.j(24));
insert into garage_payroll.revisions(order_id,version,actor_id,operation,prep_ids,heat_ids,amounts,frozen_lines,result)
  select pg_temp.j(n),1,'00000000-0000-4000-8000-000000000001','close','{}','{}','[]',lines,
    garage_payroll.calculate(lines,'{}','{}','[]',null,null,true,100000,100000,100000)
  from (select n,jsonb_build_array(jsonb_build_object('task_id',pg_temp.j(20+n),'work_date',date '2024-12-10'+n,
    'basis_kopeks',100000,'wrapping',true,'people',jsonb_agg(jsonb_build_object('mechanic_id',pg_temp.j(w),
    'name',person,'rate_bp',rate) order by w))) as lines from (values
      (1,11,'Илья',1800),(1,12,'Антон',600),(2,11,'Илья',1200),(3,12,'Антон',1250),(4,13,'Олег',720)
    ) v(n,w,person,rate) group by n) t;

insert into garage_act.reserved_numbers(number) select (810040+n)||'/12' from generate_series(1,4) n;
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  select pg_temp.j(n),(810040+n)||'/12','FIXTURE','2024-12-01',date '2024-12-10'+n,'TEST00000000'||n||'0064',
    jsonb_build_object('agreed_total_kopeks',amount)
  from (values (1,120000),(2,80000),(3,64000),(4,36000)) v(n,amount);

alter table garage_custom.orders disable trigger garage_custom_stamp_close;
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works,closed_at)
  values(pg_temp.j(5),'00000000-0000-4000-8000-000000000001','Atlas Pro','Оклейка','2024-12-14',
    'closed',45000,'[]','[]',jsonb_build_array(jsonb_build_object('id',pg_temp.j(25),'kind','work',
      'name','Оклейка','wrapping',true,'payments',jsonb_build_array(jsonb_build_object(
        'mechanic_id',pg_temp.j(13),'name','Олег','kopeks',9000))),
      jsonb_build_object('id','00000000-0000-4000-8000-000000000001','kind','preparation',
        'name','Подготовка','wrapping',false,'payments',jsonb_build_array(jsonb_build_object(
          'mechanic_id',pg_temp.j(13),'name','Олег','kopeks',0))),
      jsonb_build_object('id','00000000-0000-4000-8000-000000000002','kind','heat',
        'name','Загрев','wrapping',false,'payments',jsonb_build_array(jsonb_build_object(
          'mechanic_id',pg_temp.j(13),'name','Олег','kopeks',0)))),'2024-12-14T12:15Z');
alter table garage_custom.orders enable trigger garage_custom_stamp_close;

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select public.garage_save_act_payment(pg_temp.j(4),0,'bank_byn','unpaid');
select public.garage_save_alfort_receipt(pg_temp.j(31),'2024-12-21',200000,jsonb_build_array(
  jsonb_build_object('order_id',pg_temp.j(1),'expected_version',0,'amount_kopeks',120000),
  jsonb_build_object('order_id',pg_temp.j(2),'expected_version',0,'amount_kopeks',80000)),true);
select public.garage_add_cash_movement(pg_temp.j(32),'mechanic','2024-12-22',12000,'cash',pg_temp.j(1),false,pg_temp.j(11),null,'',false);
select public.garage_add_cash_movement(pg_temp.j(33),'mechanic','2024-12-19',8000,'cash',pg_temp.j(5),true,pg_temp.j(13),null,'',false);
select public.garage_add_cash_movement(pg_temp.j(34),'materials','2024-12-18',42000,'cash',null,false,null,null,'Плёнка в рулоне',false);
select public.garage_add_cash_movement(pg_temp.j(35),'mechanic','2024-12-16',6000,'cash',pg_temp.j(1),false,pg_temp.j(12),null,'',false);
select public.garage_add_cash_movement(pg_temp.j(36),'mechanic','2024-12-15',12000,'cash',pg_temp.j(2),false,pg_temp.j(11),null,'',false);
select public.garage_add_cash_movement(pg_temp.j(37),'customer_cash','2024-12-14',45000,'cash',pg_temp.j(5),true,null,null,'',false);
select public.garage_add_cash_movement(pg_temp.j(38),'contractor','2024-12-13',6000,'bank_byn',pg_temp.j(2),false,null,'Марк','Тонировка',false);
select public.garage_add_cash_movement(pg_temp.j(39),'mechanic_unpaid','2024-12-09',0,'none',pg_temp.j(3),false,pg_temp.j(12),null,'',false);

do $$
declare row_data record; draft jsonb; revision integer; report jsonb;
begin
  revision:=(public.garage_order_result_terms()->>'version')::integer;
  perform public.garage_save_order_result_terms(revision,
    '{"tint_payee":"Марк","tint_kopeks":6000,"geely_film_kopeks":0,"custom_film_kopeks":0}',pg_temp.j(40));
  for row_data in select * from (values (1,120000,21000,24000),(2,80000,13000,12000),(3,64000,8000,12500),
    (4,36000,4000,7200),(5,45000,6000,9000)) v(n,price,film,labor) loop
    perform public.garage_save_order_result(pg_temp.j(row_data.n),row_data.n=5,0,
      jsonb_build_object('work_date',date '2024-12-10'+row_data.n,'revenue_kopeks',row_data.price,
        'consumables_kopeks',row_data.film,'labor_kopeks',row_data.labor,'rent_kopeks',0,'other_kopeks',0,
        'tint_assigned',row_data.n=2),pg_temp.j(40+row_data.n),revision+1);
  end loop;
  for row_data in select * from (values (1,'tax','Налог за декабрь',13500,9000,20),
      (2,'rent','Аренда мастерской',30000,30000,2),(3,'other','Инструменты',4000,4000,17)) v(n,category,title,accrued,paid,d) loop
    draft:=jsonb_build_object('period_start','2024-12-01','category',row_data.category,'title',row_data.title,
      'source','Учебный документ','expected_version',0,'amount_kopeks',row_data.accrued);
    perform pg_temp.post('expense_save',draft,50+row_data.n);
    perform pg_temp.post('cash_add',jsonb_build_object('kind',case when row_data.category='rent' then 'rent' else 'other' end,
      'moved_on',date '2024-12-01'+(row_data.d-1),'amount_kopeks',row_data.paid,
      'method',case when row_data.n=3 then 'cash' else 'bank_byn' end,'custom',false,
      'confirmed_from_source',false,'expense_id',pg_temp.j(50+row_data.n)),60+row_data.n);
    perform pg_temp.post('expense_save',draft||jsonb_build_object('id',pg_temp.j(50+row_data.n),
      'payments_complete',true,'expected_version',2),70+row_data.n);
  end loop;
  report:=public.garage_report_month('2024-12-01');
  if report->'totals' is distinct from '{"received":"245000","spent":"129000","count":11}'::jsonb
    or (select sum((r->>'result_kopeks')::bigint) from jsonb_array_elements(report->'results') r) is distinct from 222300
    or (select sum((r->>'accrued_kopeks')::bigint) from jsonb_array_elements(report->'staff') r) is distinct from 64700
    or (select sum((r->>'amount_kopeks')::bigint) from jsonb_array_elements(report->'expenses') r) is distinct from 47500
    then raise exception 'Unexpected totals in the isolated journal fixture'; end if;
end $$;
commit;
