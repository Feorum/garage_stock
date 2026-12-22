begin;
-- A saved share for only one of two personal services is not a known
-- visit total. A peer's undistributed work alone must not hide a known total.
do $$
declare
  person constant uuid:='00000000-0000-4000-8000-000000000002';
  peer constant uuid:='00000000-0000-4000-8000-000000000003';
  admin constant uuid:='00000000-0000-4000-8000-000000000001';
  oid1 uuid; main uuid; extra uuid; calc jsonb; member uuid;
begin
  foreach member in array array[person,peer] loop
    perform set_config('request.jwt.claim.sub',admin::text,true);
    oid1:=(public.garage_create_order('Legacy service totals','VG02','manager',
      '[{"work_code":"W01"},{"work_code":"W02"}]',gen_random_uuid())->>'order_id')::uuid;
    select id into strict main from public.garage_order_tasks where order_id=oid1 and work_code='W01';
    select id into strict extra from public.garage_order_tasks where order_id=oid1 and work_code='W02';
    perform set_config('request.jwt.claim.sub',person::text,true);
    perform public.garage_check_work(main,gen_random_uuid());
    perform set_config('request.jwt.claim.sub',member::text,true);
    perform public.garage_check_work(extra,gen_random_uuid());
    perform public.garage_submit_work(oid1,(select version from public.garage_orders where id=oid1),gen_random_uuid(),'');
    perform set_config('request.jwt.claim.sub',admin::text,true);
    perform public.garage_pay_save_amounts(main,0,jsonb_build_array(jsonb_build_object(
      'mechanic_id',person,'kopeks',5000)),'',false,gen_random_uuid());
    calc:=public.garage_review_snapshot(oid1);
    perform public.garage_close_review(oid1,(calc->>'order_version')::integer,calc->>'token',true,gen_random_uuid(),'');
    insert into garage_payroll.legacy_orders(id) values(oid1);
    perform set_config('request.jwt.claim.sub',person::text,true);
    select v into strict calc from jsonb_array_elements(public.garage_my_statement()->'accruals') v where v->>'order_id'=oid1::text;
    if member=person then
      assert calc->'accrued_kopeks'='null'::jsonb;
    else
      assert calc->'accrued_kopeks'='5000'::jsonb;
    end if;
  end loop;
end $$;
insert into public.garage_orders(id,created_by,vehicle,vin,colour,source,status,vehicle_group_code,planned_date,due_date,closed_at,deleted_at,instructions)
values
  ('7ca10000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','Календарный X70 G-012345','ABCDEFGHJKA000021','Синий',
    'owner','closed','VG02','2025-11-25','2025-12-01','2025-11-29 21:30Z',null,'Owner-only 709 BYN'),
  ('7ca10000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','Возврат по календарю','ABCDEFGHJKA000021','Красный',
    'owner','published','VG02',null,'2025-11-25',null,null,'Private instructions'),
  ('7ca10000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','Удалённый по календарю','','',
    'owner','closed','VG02','2025-11-26',null,null,'2025-11-27 21:00Z',''),
  ('7ca10000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000001','За границей периода','','',
    'owner','published','VG02','2025-12-08',null,null,null,''),
  ('7ca10000-0000-4000-8000-000000000005','00000000-0000-4000-8000-000000000001','Посещение с подготовкой','','',
    'manager','published','VG02','2025-11-28',null,null,null,'');
insert into public.garage_order_tasks(id,order_id,work_code,work_name,options,instructions)
values
  ('7ca10000-0000-4000-8000-000000000021','7ca10000-0000-4000-8000-000000000002','W19','Тонировка','{"tint_percent":15}','Private instructions'),
  ('7ca10000-0000-4000-8000-000000000022','7ca10000-0000-4000-8000-000000000002','OPS_HEAT','Загрев','{}',''),
  ('7ca10000-0000-4000-8000-000000000025','7ca10000-0000-4000-8000-000000000005','W01','Капот','{}','');
insert into public.garage_vehicle_visits(order_id,state,holder_id,handed_at,returned_at,return_note)
values('7ca10000-0000-4000-8000-000000000002','active','00000000-0000-4000-8000-000000000003',
       '2025-11-26 13:00Z','2025-11-26 16:00Z','Owner-only return note');

insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works)
values
  ('7ca10000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000001','Календарный Atlas',
   'Private note 709 BYN','2025-12-02','open',77777,'[]','[]',
   '[{"id":"7ca10000-0000-4000-8000-000000000011","kind":"work","name":"Крыша; 709 BYN","wrapping":true,"price_kopeks":70123,"payments":[]},
     {"id":"7ca10000-0000-4000-8000-000000000012","kind":"heat","name":"Загрев","wrapping":false,"payments":[]}]');

-- Source rows use verified full VIN and visit date, regardless of physical ordering.
insert into public.garage_sheet_sources(id,spreadsheet_id,name,owner_id,secret_hash)
values('7ca10000-0000-4000-8000-000000000051','synthetic-calendar-only','Synthetic calendar fixture',
  '00000000-0000-4000-8000-000000000001',repeat('0',64));
insert into public.garage_sheet_orders(source_id,external_order_id,order_id,last_revision,last_order_version)
values('7ca10000-0000-4000-8000-000000000051',gen_random_uuid(),'7ca10000-0000-4000-8000-000000000001',1,1);
insert into garage_board.alfort_mirror_reads(source_id)
values('7ca10000-0000-4000-8000-000000000051');
insert into garage_board.alfort_mirror_rows(source_id,row_number,raw,vin,visit_key,issues)
values
  ('7ca10000-0000-4000-8000-000000000051',3,'{"completion":"FALSE","location":"Пост 9","notes":"Private note 709 BYN"}',
    'ABCDEFGHJKA000021','2025-11-27|ABCDEFGHJKA000021','[]'),
  ('7ca10000-0000-4000-8000-000000000051',4,'{"completion":"FALSE","location":"Пост 2","notes":"Private note 709 BYN"}',
    'ABCDEFGHJKA000021','2025-11-25|ABCDEFGHJKA000021','[]');
insert into garage_board.alfort_cutovers(id,source_id,owner_id,audit)
values('7ca10000-0000-4000-8000-000000000052','7ca10000-0000-4000-8000-000000000051',
  '00000000-0000-4000-8000-000000000001','{}');
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,payments,allocations)
values('7ca10000-0000-4000-8000-000000000013','00000000-0000-4000-8000-000000000001','Архив после перехода',
       '','2025-12-02','open','[]','[]');
insert into garage_board.alfort_cutover_manifest(cutover_id,order_id,custom)
values('7ca10000-0000-4000-8000-000000000052','7ca10000-0000-4000-8000-000000000013',true);

insert into garage_payroll.revisions(order_id,actor_id,version,operation,prep_ids,heat_ids,amounts,result)
values('7ca10000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',1,'close','{}','{}','{}',
  '{"people":[{"mechanic_id":"00000000-0000-4000-8000-000000000002","kopeks":8650,"rate_bp":7000},
              {"mechanic_id":"00000000-0000-4000-8000-000000000003","kopeks":3824}],
    "lines":[{"basis_kopeks":90909}],"total_kopeks":12474}');

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select public.garage_add_cash_movement(gen_random_uuid(),'mechanic',moved_on,amount,'cash',
  '7ca10000-0000-4000-8000-000000000001',false,'00000000-0000-4000-8000-000000000002',null,'',false)
from (values (date '2025-12-02',3000),(date '2025-12-04',2000)) entries(moved_on,amount);

do $$begin
  if not exists(select from jsonb_array_elements(public.garage_list_orders()) item
    where item->>'id'='7ca10000-0000-4000-8000-000000000002') then
    raise exception 'Owner schedule has lost its own entry';
  end if;
  begin
    perform public.garage_mechanic_calendar('2025-11-24');
    raise exception 'Owner account used the mechanic RPC';
  exception when insufficient_privilege then null;
  end;
end $$;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select public.garage_set_wrapping_stage('7ca10000-0000-4000-8000-000000000005','prep',
  '7ca10000-0000-4000-8000-000000000025',true,gen_random_uuid());
do $$
declare calendar jsonb:=public.garage_mechanic_calendar('2025-11-24'); entry jsonb; statement jsonb:=public.garage_my_statement();
  closed_visit constant uuid:='7ca10000-0000-4000-8000-000000000001'; query text;
begin
  select item into strict entry from jsonb_array_elements(calendar) item where item->>'id'='7ca10000-0000-4000-8000-000000000002';
  if entry is distinct from '{"id":"7ca10000-0000-4000-8000-000000000002","custom":false,"day":"2025-11-25",
    "vehicle":"Возврат по календарю","place":null,"vin_suffix":"0021","status":"returned","works":["Тонировка"]}'::jsonb then
    raise exception 'Private schedule entry lacks the isolated operational projection: %',entry; end if;
  if calendar::text ~ '(G-012345|ABCDEFGHJKA000021|77777|70123|709 BYN|Owner-only|Private|Загрев|OPS_HEAT|Удалённый|За границей|Пост 9|Архив после перехода)'
    or (select count(*) from jsonb_array_elements(calendar) item where item->>'day'='2025-11-25'
      and item->>'id' in ('7ca10000-0000-4000-8000-000000000001','7ca10000-0000-4000-8000-000000000002'))<>2
    or not calendar @> '[{"day":"2025-11-25","place":"Пост 2","vehicle":"Календарный X70"}]'
    or not calendar @> '[{"status":"work","vehicle":"Посещение с подготовкой","works":["Капот"]}]'
    or not calendar @> '[{"custom":true,"status":"planned","day":"2025-12-02","vehicle":"Календарный Atlas"}]'
    or exists(select from jsonb_array_elements(public.garage_list_orders()) item where item->>'id'=entry->>'id') then
    raise exception 'Calendar changed board visibility, date scope or privacy'; end if;
  begin
    perform public.garage_check_work('7ca10000-0000-4000-8000-000000000021',gen_random_uuid());
    raise exception 'A calendar-only visit acquired edit permissions';
  exception when insufficient_privilege then null;
  end;
  foreach query in array array[
    format('select public.garage_order_payroll(%L)',closed_visit),
    format('select public.garage_order_financials(%L)',closed_visit),
    format('select public.garage_act_get(%L)',closed_visit),
    format('select public.garage_owner_review_prices(array[%L::uuid])',closed_visit),
    'select public.garage_pay_worklist()',
    'select public.garage_pay_history(''7ca10000-0000-4000-8000-000000000025'')',
    'select public.garage_cash_movements(date ''2025-12-01'')'
  ] loop
    begin
      execute query;
      raise exception 'Mechanic received owner financial data: %',query;
    exception when insufficient_privilege then null;
    end;
  end loop;
  if not statement->'accruals' @> '[{"closed_on":"2025-11-30","vin_suffix":"0021","colour":"Синий","accrued_kopeks":8650}]'
    or not statement->'payouts' @> '[{"closed_on":"2025-11-30","paid_on":"2025-12-02","amount_kopeks":3000},
      {"closed_on":"2025-11-30","paid_on":"2025-12-04","amount_kopeks":2000}]'
    or statement::text ~ '(G-012345|3824|90909|12474|rate_bp|person|total_kopeks|ABCDEFGHJKA000021)' then
    raise exception 'Statement lacks exact Minsk close or contains private data: %',statement; end if;
end $$;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
do $$
declare statement jsonb:=public.garage_my_statement();
begin
  if not statement->'accruals' @> '[{"accrued_kopeks":3824,"closed_on":"2025-11-30"}]'
    or exists(select from jsonb_array_elements(statement->'payouts') item where item->>'order_id'='7ca10000-0000-4000-8000-000000000001')
    or statement::text ~ '(8650|90909|12474)' then
    raise exception 'A second mechanic got the wrong amount'; end if;
end $$;

reset role;
update public.profiles set active=false where id='00000000-0000-4000-8000-000000000004';
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
do $$begin
  begin
    perform public.garage_mechanic_calendar('2025-11-24');
    raise exception 'Inactive account received calendar data';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.garage_my_statement();
    raise exception 'Inactive account received payout data';
  exception when insufficient_privilege then null;
  end;
end $$;
set local role anon;
do $$begin
  begin
    perform public.garage_mechanic_calendar('2025-11-24');
    raise exception 'Anonymous account received calendar data';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;
