begin;
update public.garage_price_lists set status='retired' where status='active';
insert into public.garage_price_lists(id,name,source_sha256,status)
  values('f1720000-0000-4000-8000-000000000001','Creation fixture catalogue',repeat('7',64),'active');
insert into public.garage_price_matrix(price_list_id,vehicle_group_code,work_code,net_amount)
  values('f1720000-0000-4000-8000-000000000001','VG02','W19',100),
    ('f1720000-0000-4000-8000-000000000001','VG02','W07',50);
insert into garage_pay.gift_offer(singleton,gift_work_code,qualifying_count) values(true,'W07',1)
  on conflict(singleton) do update set gift_work_code=excluded.gift_work_code,qualifying_count=excluded.qualifying_count;

create function pg_temp.creation_visit(p_id uuid) returns jsonb language sql stable as $$
  select v from jsonb_array_elements(public.garage_list_orders()) v where v->>'id'=p_id::text
$$;
set local role authenticated;
do $$
declare owner_id uuid:='00000000-0000-4000-8000-000000000001';
  a uuid:='00000000-0000-4000-8000-000000000002'; b uuid:='00000000-0000-4000-8000-000000000003';
  outsider uuid:='00000000-0000-4000-8000-000000000004'; customer uuid:=gen_random_uuid();
  req uuid:=gen_random_uuid(); mixed uuid; grey uuid; draft uuid; priced uuid; catalogue uuid; bespoke uuid; retired uuid; line jsonb;
  receipt uuid:=gen_random_uuid(); second_customer uuid:=gen_random_uuid(); snapshot jsonb; gift_visit uuid; gift uuid;
  payload jsonb; response jsonb; view jsonb; totals jsonb; current_version integer;
  changed_pricing jsonb; commercial_version integer; empty_visit uuid; empty_mode text; unpriced_visit uuid;
  work_date date:=(now() at time zone 'Europe/Minsk')::date;
begin
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  perform public.garage_save_mechanic_rate(a,work_date,1000,null,gen_random_uuid());
  perform public.garage_save_mechanic_rate(b,work_date,1000,null,gen_random_uuid());
  payload:=jsonb_build_object('mode','standard','intake_source','manager','vehicle','Synthetic mixed','vehicle_group_code','VG02',
    'planned_date',work_date,'crew',jsonb_build_array(a,b),'customer_id',customer,
    'new_customer','{"kind":"person","name":"Тестов Тест Тестович","address":"","signature":"","unp":"","postal":"","representative":"","basis":""}'::jsonb,
    'services','[{"code":"W19","options":{"tint_percent":5}},{"name":"Накладка","price":12000},{"name":"Отменяемая работа","price":1000}]'::jsonb);
  response:=public.garage_save_owner_visit(null,0,payload,req);
  assert public.garage_save_owner_visit(null,0,payload,req)=response;
  mixed:=(response->>'order_id')::uuid;
  view:=pg_temp.creation_visit(mixed);
  assert view#>>'{owner_creation,customer_id}'=customer::text;
  assert view#>>'{owner_creation,mode}'='standard' and view#>>'{owner_creation,intake_source}'='manager';
  assert public.garage_order_financials(mixed)->>'effective_gross_kopeks'='27600';
  select id into catalogue from public.garage_order_tasks where order_id=mixed and work_code='W19';
  select id into bespoke from public.garage_order_tasks where order_id=mixed and work_name='Накладка';
  select id into retired from public.garage_order_tasks where order_id=mixed and work_name='Отменяемая работа';
  assert catalogue is not null and bespoke is not null;
  perform set_config('request.jwt.claim.sub',outsider::text,true);
  assert pg_temp.creation_visit(mixed) is null and not public.garage_can_view_task(catalogue);
  assert not exists(select from jsonb_array_elements(public.garage_mechanic_calendar(work_date)) v where v->>'id'=mixed::text),
    'An unassigned mechanic can read an owner visit on the shared calendar.';
  begin
    perform public.garage_check_work(catalogue,gen_random_uuid());
    raise exception 'Unassigned mechanic checked work.';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub',a::text,true);
  set constraints all immediate;
  assert exists(select from public.garage_board_updates where recipient_id=a);
  set constraints all deferred;
  view:=pg_temp.creation_visit(mixed);
  assert view is not null and view::text !~ 'owner_creation|12000|customer_id';
  assert exists(select from jsonb_array_elements(public.garage_mechanic_calendar(work_date)) v where v->>'id'=mixed::text),
    'An assigned mechanic cannot see the visit on their calendar.';
  perform public.garage_check_work(catalogue,gen_random_uuid());
  perform public.garage_check_work(bespoke,gen_random_uuid());
  perform public.garage_check_work(retired,gen_random_uuid());
  perform set_config('request.jwt.claim.sub',b::text,true);
  perform public.garage_check_work(bespoke,gen_random_uuid());
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  view:=pg_temp.creation_visit(mixed);
  current_version:=(view->>'version')::integer;
  perform public.garage_save_owner_visit_distribution(mixed,current_version,
    jsonb_build_array(jsonb_build_object('task_id',bespoke,'mechanic_id',a,'kopeks',1234)),
    jsonb_build_array(jsonb_build_object('task_id',bespoke,'kind','contractor','name','Учебный подрядчик','kopeks',355),
      jsonb_build_object('task_id',retired,'kind','contractor','name','Отменённое начисление','kopeks',750),
      jsonb_build_object('kind','cost','name','Учебный расход','kopeks',250)),gen_random_uuid());
  perform set_config('request.jwt.claim.sub',a::text,true);
  perform public.garage_uncheck_work(retired,(select version from public.garage_order_tasks where id=retired),gen_random_uuid());
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  perform public.garage_save_owner_visit(mixed,(pg_temp.creation_visit(mixed)->>'version')::integer,
    (payload-'new_customer')||jsonb_build_object('services',jsonb_build_array(
      jsonb_build_object('id',catalogue,'code','W19','options','{"tint_percent":5}'::jsonb),
      jsonb_build_object('id',bespoke,'name','Накладка','price',12000))),gen_random_uuid());
  assert public.garage_owner_visit_distribution(mixed)->'archived_named' @> '[{"kopeks":750}]';
  perform public.garage_save_commercial(mixed,0,18000,'agreed');
  current_version:=(pg_temp.creation_visit(mixed)->>'version')::integer;
  perform public.garage_save_owner_visit(mixed,current_version,(payload-'new_customer')||jsonb_build_object(
    'planned_date',work_date+1,'agreed_total',null,'services',jsonb_build_array(
      jsonb_build_object('id',catalogue,'code','W19','options','{"tint_percent":5}'::jsonb),
      jsonb_build_object('id',bespoke,'name','Накладка','price',12000))),gen_random_uuid());
  assert public.garage_order_financials(mixed)->>'effective_gross_kopeks'='21600', 'Standard edit removed the saved customer price';
  assert pg_temp.creation_visit(mixed)->>'planned_date'=(work_date+1)::text;
  assert public.garage_order_financials(mixed)->'commercial' @> '{"basis":"agreed","version":1}';
  totals:=public.garage_order_payroll(mixed);
  select item into line from jsonb_array_elements(totals->'lines') item where item->>'task_id'=catalogue::text;
  assert line->>'rate_basis_kopeks'='10000' and line#>>'{people,0,payout_kopeks}'='1000';
  select item into line from jsonb_array_elements(totals->'lines') item where item->>'task_id'=bespoke::text;
  assert line->>'rate_basis_kopeks'='12000';
  assert exists(select from jsonb_array_elements(line->'people') p where p->>'mechanic_id'=a::text and p->>'payout_kopeks'='1234');
  assert exists(select from jsonb_array_elements(line->'people') p where p->>'mechanic_id'=b::text and p->>'payout_kopeks'='1200');
  perform set_config('request.jwt.claim.sub',a::text,true);
  perform public.garage_submit_work(mixed,(pg_temp.creation_visit(mixed)->>'version')::integer,gen_random_uuid(),'');
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  snapshot:=public.garage_review_snapshot(mixed);
  perform public.garage_close_review(mixed,(snapshot->>'order_version')::integer,snapshot->>'token',false,gen_random_uuid(),'');
  snapshot:=public.garage_order_result(mixed,false);
  assert snapshot#>>'{reference,revenue_kopeks}'='21600'
    and snapshot#>>'{reference,labor_kopeks}'='3789' and snapshot#>>'{reference,other_kopeks}'='250';
  begin
    perform public.garage_delete_document_client(customer,1);
    raise exception 'A closed visit lost its linked customer.';
  exception when foreign_key_violation then null; end;
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert public.garage_my_statement()->'accruals' @> jsonb_build_array(jsonb_build_object('order_id',mixed,'accrued_kopeks',2234));
  perform set_config('request.jwt.claim.sub',owner_id::text,true);

  payload:=(payload-'new_customer')||'{"mode":"grey","services":[{"code":"W19","options":{"tint_percent":5}},{"name":"Дополнительная работа","price":10000}]}'::jsonb;
  grey:=(public.garage_save_owner_visit(null,0,payload,gen_random_uuid())->>'order_id')::uuid;
  totals:=public.garage_order_financials(grey);
  assert totals->>'effective_tax_kopeks'='0' and totals->>'effective_gross_kopeks'='20000';
  assert public.garage_add_cash_movement(receipt,'customer_cash',work_date,20000,'cash',grey,false,null,null,'',false)=receipt;
  begin
    perform public.garage_document_editor(grey,false,customer,'contract');
    raise exception 'Grey documents opened without permission.';
  exception when insufficient_privilege then null; end;
  assert public.garage_set_owner_visit_documents(grey,true);
  assert public.garage_document_editor(grey,false,customer,'contract')->>'version'='0';
  perform public.garage_save_document_client(second_customer,0,
    '{"kind":"company","name":"Другая организация","address":"","signature":"","unp":"","postal":"","representative":"","basis":""}');
  begin
    perform public.garage_document_editor(grey,false,second_customer,'contract');
    raise exception 'Another customer opened the order document.';
  exception when insufficient_privilege then null; end;
  assert public.garage_order_financials(grey)=totals;
  assert not public.garage_set_owner_visit_documents(grey,false);
  draft:=(public.garage_save_owner_visit(null,0,payload||'{"crew":[]}'::jsonb,gen_random_uuid())->>'order_id')::uuid;
  assert pg_temp.creation_visit(draft)#>>'{owner_creation,released}'='false';
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert pg_temp.creation_visit(draft) is null and pg_temp.creation_visit(grey) is not null;
  assert not exists(select from jsonb_array_elements(public.garage_mechanic_calendar(work_date)) v where v->>'id'=draft::text);
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  select id into catalogue from public.garage_order_tasks where order_id=draft and work_code='W19';
  select id into bespoke from public.garage_order_tasks where order_id=draft and work_code='OWNER_WORK';
  perform public.garage_save_owner_visit(draft,1,payload||jsonb_build_object('mode','custom','services',
    jsonb_build_array(jsonb_build_object('id',catalogue,'code','W19','options','{"tint_percent":5}'::jsonb),
      jsonb_build_object('id',bespoke,'name','Дополнительная работа','price',10000))),gen_random_uuid());
  assert public.garage_order_financials(draft)->>'effective_gross_kopeks'='24000';
  perform public.garage_save_task_pricing(bespoke,0,0,'Учебная скидка',gen_random_uuid());
  view:=pg_temp.creation_visit(draft);
  assert view#>>array['owner_creation','draft_prices',bespoke::text]='0'
    and view#>>array['owner_creation','draft_price_versions',bespoke::text]='1',
    'The edit form did not read the latest manual service price and version.';
  assert public.garage_order_financials(draft)->>'effective_gross_kopeks'='12000';
  current_version:=(view->>'version')::integer;
  changed_pricing:=payload||jsonb_build_object('mode','custom','services',
    jsonb_build_array(jsonb_build_object('id',catalogue,'code','W19','options','{"tint_percent":5}'::jsonb),
      jsonb_build_object('id',bespoke,'name','Дополнительная работа')));
  begin
    perform public.garage_save_owner_visit(draft,current_version,jsonb_set(changed_pricing,'{services,1}',
      (changed_pricing#>'{services,1}')||'{"price":6000,"price_version":0}'::jsonb),gen_random_uuid());
    raise exception 'A stale manual service edit replaced a newer price.';
  exception when serialization_failure then null; end;
  perform public.garage_save_owner_visit(draft,current_version,changed_pricing||'{"colour":"Белый"}'::jsonb,gen_random_uuid());
  view:=pg_temp.creation_visit(draft);
  assert view->>'colour'='Белый' and view#>>array['owner_creation','draft_prices',bespoke::text]='0'
    and view#>>array['owner_creation','draft_price_versions',bespoke::text]='1',
    'An unrelated order edit replaced the service or changed its agreed price revision.';
  assert public.garage_order_financials(draft)->>'effective_gross_kopeks'='12000';
  priced:=(public.garage_save_owner_visit(null,0,payload||'{"mode":"custom","agreed_total":10000,"services":[{"name":"Неоценённая работа","price":null}]}'::jsonb,
    gen_random_uuid())->>'order_id')::uuid;
  assert public.garage_order_financials(priced)->>'effective_gross_kopeks'='12000';
  totals:=public.garage_order_financials(priced);
  assert totals#>>'{commercial,basis}'='agreed';
  commercial_version:=(totals#>>'{commercial,version}')::integer;
  assert pg_temp.creation_visit(priced)#>>'{owner_creation,commercial_version}'=commercial_version::text;
  perform public.garage_save_commercial(priced,commercial_version,18501,'catalogue');
  select id into bespoke from public.garage_order_tasks where order_id=priced and work_code='OWNER_WORK';
  current_version:=(pg_temp.creation_visit(priced)->>'version')::integer;
  changed_pricing:=payload||jsonb_build_object('mode','custom','agreed_total',20000,'commercial_version',commercial_version,
    'services',jsonb_build_array(jsonb_build_object('id',bespoke,'name','Неоценённая работа','price',null)));
  begin
    perform public.garage_save_owner_visit(priced,current_version,changed_pricing,gen_random_uuid());
    raise exception 'A stale agreed-price edit overwrote newer terms.';
  exception when serialization_failure then null; end;
  assert public.garage_order_financials(priced)->>'effective_gross_kopeks'='22201';
  perform public.garage_save_owner_visit(priced,current_version,changed_pricing-'agreed_total'-'commercial_version',gen_random_uuid());
  assert public.garage_order_financials(priced)->'commercial' @> '{"basis":"catalogue","agreed_total_kopeks":18501}';
  current_version:=(pg_temp.creation_visit(priced)->>'version')::integer;
  perform public.garage_save_owner_visit(priced,current_version,changed_pricing||jsonb_build_object('commercial_version',commercial_version+1),gen_random_uuid());
  totals:=public.garage_order_financials(priced);
  assert totals->>'effective_gross_kopeks'='24000' and totals->'commercial' @> '{"basis":"catalogue"}';
  foreach empty_mode in array array['custom','grey'] loop
    changed_pricing:=payload||jsonb_build_object('mode',empty_mode,'services','[]'::jsonb);
    empty_visit:=(public.garage_save_owner_visit(null,0,changed_pricing,gen_random_uuid())->>'order_id')::uuid;
    totals:=public.garage_order_financials(empty_visit);
    assert totals->'effective_total_kopeks'='null'::jsonb and totals->'effective_gross_kopeks'='null'::jsonb,
      'An empty draft without an agreement has no customer price';
    assert totals->'effective_tax_kopeks'='null'::jsonb;
    empty_visit:=(public.garage_save_owner_visit(null,0,changed_pricing||'{"agreed_total":0}'::jsonb,gen_random_uuid())->>'order_id')::uuid;
    totals:=public.garage_order_financials(empty_visit);
    assert totals @> '{"effective_total_kopeks":0,"effective_tax_kopeks":0,"effective_gross_kopeks":0}';
  end loop;
  unpriced_visit:=(public.garage_save_owner_visit(null,0,payload||
    '{"mode":"grey","services":[{"name":"Неоценённая работа","price":null}]}'::jsonb,gen_random_uuid())->>'order_id')::uuid;
  select id into bespoke from public.garage_order_tasks where order_id=unpriced_visit and work_code='OWNER_WORK';
  perform set_config('request.jwt.claim.sub',a::text,true);
  perform public.garage_check_work(bespoke,gen_random_uuid());
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  perform public.garage_save_owner_visit_distribution(unpriced_visit,(pg_temp.creation_visit(unpriced_visit)->>'version')::integer,
    jsonb_build_array(jsonb_build_object('task_id',bespoke,'mechanic_id',a,'kopeks',0)),'[]',gen_random_uuid());
  perform set_config('request.jwt.claim.sub',a::text,true);
  perform public.garage_submit_work(unpriced_visit,(pg_temp.creation_visit(unpriced_visit)->>'version')::integer,gen_random_uuid(),'');
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  snapshot:=public.garage_review_snapshot(unpriced_visit);
  perform public.garage_close_review(unpriced_visit,(snapshot->>'order_version')::integer,snapshot->>'token',true,gen_random_uuid(),'');
  snapshot:=public.garage_order_result(unpriced_visit,false);
  assert snapshot->'reference' @> '{"revenue_kopeks":null,"labor_kopeks":0}',
    'A closed visit with an unknown customer price lost its explicit zero mechanic accrual.';
  payload:=payload||'{"mode":"standard","services":[{"code":"W19","options":{"tint_percent":5}},{"code":"W07"}]}'::jsonb;
  gift_visit:=(public.garage_save_owner_visit(null,0,payload,gen_random_uuid())->>'order_id')::uuid;
  select id into catalogue from public.garage_order_tasks where order_id=gift_visit and work_code='W19';
  select id into gift from public.garage_order_tasks where order_id=gift_visit and work_code='W07';
  payload:=payload||jsonb_build_object('gift_code','W07','gift_version',0,'services',jsonb_build_array(
    jsonb_build_object('id',catalogue,'code','W19','options','{"tint_percent":5}'::jsonb),
    jsonb_build_object('id',gift,'code','W07')));
  perform public.garage_save_task_pricing(gift,0,4900,'',gen_random_uuid());
  current_version:=(pg_temp.creation_visit(gift_visit)->>'version')::integer;
  begin
    perform public.garage_save_owner_visit(gift_visit,current_version,payload,gen_random_uuid());
    raise exception 'Gift replaced a newer service price.';
  exception when serialization_failure then null; end;
  perform public.garage_save_owner_visit(gift_visit,current_version,payload||'{"gift_version":1}'::jsonb,gen_random_uuid());
  assert public.garage_order_financials(gift_visit)->>'effective_gross_kopeks'='12000';
  assert pg_temp.creation_visit(gift_visit)#>>'{owner_creation,gift_code}'='W07';
  perform set_config('request.jwt.claim.sub',a::text,true);
  assert pg_temp.creation_visit(draft) is not null;
end $$;

reset role;
update public.profiles set role='admin' where id='00000000-0000-4000-8000-000000000004';
insert into auth.users(id,email,raw_user_meta_data) values
  ('00000000-0000-4000-8000-000000000005','owner-visit-outsider@example.invalid','{"name":"Synthetic Unassigned"}');
update public.profiles set role='mechanic',active=true where id='00000000-0000-4000-8000-000000000005';
set local role authenticated;
do $$
declare grey uuid; mixed uuid; receipt uuid; task uuid; paid_task uuid; version integer; film jsonb; film_file jsonb;
  actor uuid; film_request uuid:=gen_random_uuid(); month_start date:=date_trunc('month',now() at time zone 'Europe/Minsk')::date;
begin
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  select (v->>'id')::uuid,(v->>'order_id')::uuid into receipt,grey
    from jsonb_array_elements(public.garage_cash_movements(month_start)) v where v->>'vehicle'='Synthetic mixed';
  assert grey is not null and receipt is not null;
  select id into task from public.garage_order_tasks where order_id=grey and work_code='OWNER_WORK';
  select o.id,t.id into mixed,paid_task from public.garage_orders o join public.garage_order_tasks t on t.order_id=o.id
    where o.status='closed' and o.vehicle='Synthetic mixed' and t.work_code='W19';
  assert exists(select from jsonb_array_elements(public.garage_pay_worklist()) v where v->>'order_id'=mixed::text);
  film:=public.garage_order_film(grey);
  perform public.garage_save_order_film(grey,0,film->>'price_token','order',3141,'{}',film_request);
  film_file:=public.garage_film_file(0,262144);
  assert strpos(convert_from(decode(film_file->>'data','base64'),'UTF8'),grey::text)>0;
  version:=(pg_temp.creation_visit(grey)->>'version')::integer;
  assert public.garage_report_detail(month_start,'cash_order',grey,false)->>'customer_kopeks'='20000';
  assert exists(select from jsonb_array_elements(public.garage_report_month(month_start)->'rows') v where v->>'id'=receipt::text);
  assert exists(select from public.garage_order_tasks where order_id=grey);
  assert exists(select from public.garage_task_completions where order_id=mixed);
  assert exists(select from public.garage_task_events where order_id=mixed);
  assert not has_table_privilege('authenticated','public.garage_task_participants','SELECT');
  assert not has_table_privilege('authenticated','public.garage_vehicle_visits','SELECT');
  foreach actor in array array['00000000-0000-4000-8000-000000000005','00000000-0000-4000-8000-000000000004']::uuid[] loop
    perform set_config('request.jwt.claim.sub',actor::text,true);
    assert not exists(select from public.garage_orders where id in (grey,mixed)), 'An outsider read an owner visit';
    assert not exists(select from public.garage_order_tasks where order_id in (grey,mixed)), 'An outsider read private task rows';
    assert not exists(select from public.garage_task_completions where order_id=mixed), 'An outsider read private completions';
    assert not exists(select from public.garage_task_events where order_id in (grey,mixed)), 'An outsider read private task events';
    assert not exists(select from public.garage_task_financials where task_id=task), 'An outsider read private task financials';
  end loop;
  assert pg_temp.creation_visit(grey) is null;
  assert not has_function_privilege('authenticated','garage_pay.order_financials(uuid)','EXECUTE')
    and not has_function_privilege('authenticated','garage_pay.quote(text,jsonb,uuid)','EXECUTE')
    and not has_function_privilege('authenticated','garage_results.read_order(uuid,boolean)','EXECUTE'),
    'An authenticated database role can bypass visit ownership through an internal reader.';
  assert not exists(select from jsonb_array_elements(public.garage_pay_worklist()) v where v->>'order_id'=mixed::text),
    'Another owner read the visit pay worklist.';
  begin
    perform public.garage_pay_history(paid_task);
    raise exception 'Another owner opened the task pay history.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_pay_save_amounts(paid_task,0,
      '[{"mechanic_id":"00000000-0000-4000-8000-000000000002","kopeks":264}]','',false,gen_random_uuid());
    raise exception 'Another owner changed the task payout.';
  exception when insufficient_privilege then null; end;
  film_file:=public.garage_film_file(0,262144);
  assert strpos(convert_from(decode(film_file->>'data','base64'),'UTF8'),grey::text)=0,
    'Another owner read the film entry in the export.';
  begin
    perform public.garage_order_film(grey);
    raise exception 'Another owner opened the film cost.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_save_order_film(grey,0,film->>'price_token','order',3141,'{}',film_request);
    raise exception 'Another owner replayed a film cost.';
  exception when insufficient_privilege then null; end;
  assert not exists(select from jsonb_array_elements(public.garage_cash_movements(month_start)) v where v->>'id'=receipt::text);
  assert not exists(select from jsonb_array_elements(public.garage_report_month(month_start)->'rows') v where v->>'id'=receipt::text);
  begin
    perform public.garage_report_detail(month_start,'cash',receipt);
    raise exception 'Another owner read the receipt detail.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_void_cash_movement(receipt,'Unexpected movement');
    raise exception 'Another owner voided the movement.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_commercial(grey,0,5000,'agreed');
    raise exception 'Another owner changed agreed price.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_save_task_pricing(task,0,5000,'',gen_random_uuid());
    raise exception 'Another owner changed a service price.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_delete_order(grey,false,version,gen_random_uuid());
    raise exception 'Another owner removed the order.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_permanently_delete_order(grey,false,version,gen_random_uuid());
    raise exception 'Another owner permanently removed the order.';
  exception when insufficient_privilege then null; end;
end $$;
rollback;
