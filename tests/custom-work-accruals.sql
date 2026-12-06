begin;

insert into auth.users(id,email,raw_user_meta_data) values
  ('d1000000-0000-4000-8000-000000000001','work-owner@example.invalid','{"name":"Custom work owner"}'),
  ('d1000000-0000-4000-8000-000000000002','work-mechanic1@example.invalid','{"name":"Фёдор"}'),
  ('d1000000-0000-4000-8000-000000000003','work-mechanic2@example.invalid','{"name":"Михаил Тестов"}');
update public.profiles set role='admin' where id='d1000000-0000-4000-8000-000000000001';

-- This is the exact shape of a previously closed order with no structured work.
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations)
  values ('d1000000-0000-4000-8000-000000000010','d1000000-0000-4000-8000-000000000001',
    'Historical custom car','ОКЛЕЙКА','2026-11-25','closed',15000,
    '[{"name":"Приглашённый мастер","kopeks":5000}]','[{"name":"Плёнка","kopeks":1234}]');

set local role authenticated;
set local request.jwt.claim.sub='d1000000-0000-4000-8000-000000000001';
do $$
declare legacy_id constant uuid:='d1000000-0000-4000-8000-000000000010';
  legacy jsonb; legacy_after jsonb; order_payload jsonb; tint_only jsonb; wrap_text jsonb;
  initial jsonb; result jsonb; explicit_work jsonb; confirmed jsonb; id uuid; req uuid:=gen_random_uuid();
  works jsonb; original jsonb; entry jsonb; mechanic text:='d1000000-0000-4000-8000-000000000002';
begin
  legacy := public.garage_custom_orders(legacy_id);
  legacy_after := public.garage_save_custom_order(legacy_id,1,
    legacy - array['id','version','order_type','source','created_at','updated_at','works'],gen_random_uuid());
  if legacy_after->'payments'<>legacy->'payments' or legacy_after->'allocations'<>legacy->'allocations'
    or legacy_after->'works'<>'[]' or legacy_after->>'status'<>'closed' then
    raise exception 'An old client changed the accounting or work of a historical order.';
  end if;

  order_payload := '{"vehicle":"Structured custom car","services":"Тонировка без оклейки","visit_date":"2026-12-05",
    "status":"open","customer_kopeks":15000,"payments":[{"name":"Приглашённый мастер","kopeks":3000}],"allocations":[]}';
  tint_only := public.garage_save_custom_order(null,0,order_payload,gen_random_uuid());
  if tint_only->'works'<>'[]' then raise exception 'Tinting alone created wrapping operations.'; end if;
  wrap_text := public.garage_save_custom_order(null,0,order_payload || '{"services":"Тонировка\nОКЛЕЙКА КРЫШИ"}',gen_random_uuid());
  if jsonb_array_length(wrap_text->'works')<>2 then raise exception 'Named wrapping failed to create both operations.'; end if;

  explicit_work := jsonb_build_object('id','d1000000-0000-4000-8000-000000000020',
    'name','Накладки','kind','work','wrapping',true,'payments',jsonb_build_array(
      jsonb_build_object('mechanic_id',mechanic,'name','forged name','kopeks',4321),
      '{"mechanic_id":"d1000000-0000-4000-8000-000000000003","kopeks":0}'::jsonb));
  initial := public.garage_save_custom_order(null,0,order_payload || jsonb_build_object('works',jsonb_build_array(explicit_work)),req);
  id := (initial->>'id')::uuid; works := initial->'works';
  if id is null or jsonb_array_length(works)<>3
    or works #>> '{0,payments,0,name}'<>'Фёдор' or works #>> '{0,payments,0,kopeks}'<>'4321'
    or works #>> '{0,payments,1,name}'<>'Михаил Тестов'
    or works #>> '{1,name}'<>'Подготовка' or works #>> '{2,name}'<>'Загрев'
    or initial<>public.garage_save_custom_order(null,0,order_payload || jsonb_build_object('works',jsonb_build_array(explicit_work)),req)
    or initial->'payments'<>order_payload->'payments' then
    raise exception 'Work/mechanic persistence, step creation, historical payouts or retry failed.';
  end if;
  begin
    perform public.garage_save_custom_order(id,1,order_payload || '{"status":"closed"}',gen_random_uuid());
    raise exception 'An order closed without confirmation of the wrapping operations.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,1,order_payload || '{"payments":[{"name":"фЁДОР","kopeks":4321}]}',gen_random_uuid());
    raise exception 'An accrued mechanic could also be counted as a general payout.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,1,order_payload || jsonb_build_object('works',
      jsonb_build_array(explicit_work,explicit_work)),gen_random_uuid());
    raise exception 'Duplicate work ID was accepted.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,1,order_payload || jsonb_build_object('works',
      jsonb_build_array(explicit_work || jsonb_build_object('payments',
        jsonb_build_array(works#>'{0,payments,0}', works#>'{0,payments,0}')))),gen_random_uuid());
    raise exception 'Duplicate mechanic within a work was accepted.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,1,order_payload || jsonb_build_object('works',
      jsonb_build_array(explicit_work || jsonb_build_object('name',E'\tПОДГОТОВКА\t'))),gen_random_uuid());
    raise exception 'A standalone custom work reused a reserved stage name.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,1,order_payload || jsonb_build_object('works',
      jsonb_build_array(explicit_work || '{"payments":[{"mechanic_id":"d1000000-0000-4000-8000-000000000001","kopeks":500}]}')),gen_random_uuid());
    raise exception 'The owner was accepted as an actual roster mechanic.';
  exception when invalid_parameter_value then null; end;

  -- Each stage has its own assignment and can reuse a mechanic who completed another work.
  confirmed := jsonb_set(jsonb_set(works,'{1,payments}',jsonb_build_array(works#>'{0,payments,1}')),
    '{2,payments}',jsonb_build_array(works#>'{0,payments,0}'));
  result := public.garage_save_custom_order(id,1,order_payload || jsonb_build_object('works',confirmed,'status','closed'),gen_random_uuid());
  if result->'works'<>confirmed or result->>'status'<>'closed' or result->'payments'<>initial->'payments' then
    raise exception 'Did not close with one accrual per confirmed participant and work.';
  end if;
  select item into entry from jsonb_array_elements(public.garage_custom_orders()) item where item->>'id'=id::text;
  if entry->'confirmed_performers' is distinct from jsonb_build_array(
    jsonb_build_object('id',mechanic,'name','Фёдор'),
    '{"id":"d1000000-0000-4000-8000-000000000003","name":"Михаил Тестов"}'::jsonb
  ) or entry ?| array['works','payments','allocations','customer_kopeks']
    or result ? 'confirmed_performers'
    or (select item->'confirmed_performers' from jsonb_array_elements(public.garage_custom_orders()) item
        where item->>'id'=legacy_id::text) is distinct from '[]'::jsonb then
    raise exception 'Invalid owner-only list summary for work performers.';
  end if;
  original := result;
  result := public.garage_save_custom_order(id,2,order_payload || '{"status":"closed"}',gen_random_uuid());
  if result->'works'<>original->'works' or result->'payments'<>original->'payments' then
    raise exception 'The older order editor failed to retain structured work.';
  end if;
  perform set_config('test.custom_work_order',id::text,true);
end $$;

reset role;
update public.profiles set name='Фёдор после переименования',active=false
  where id='d1000000-0000-4000-8000-000000000002';

set local role authenticated;
do $$
declare id uuid:=current_setting('test.custom_work_order')::uuid; row_data jsonb; payload jsonb; updated jsonb;
begin
  row_data := public.garage_custom_orders(id);
  payload := row_data - array['id','version','order_type','source','created_at','updated_at'];
  updated := public.garage_save_custom_order(id,3,payload,gen_random_uuid());
  if updated #>> '{works,0,payments,0,name}'<>'Фёдор' or updated->'works'<>row_data->'works' then
    raise exception 'Renaming or deactivating a mechanic changed a saved snapshot.';
  end if;
  begin
    perform public.garage_save_custom_order(id,4,payload || '{"payments":[{"name":"ФЁДОР ПОСЛЕ ПЕРЕИМЕНОВАНИЯ","kopeks":4321}]}',gen_random_uuid());
    raise exception 'A renamed mechanic could be counted again as a general payout.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,4,jsonb_set(payload,'{works,1,payments}',updated #> '{works,2,payments}'),gen_random_uuid());
    raise exception 'An inactive mechanic was assigned to a new work.';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_custom_order(id,3,payload,gen_random_uuid());
    raise exception 'A stale version could replace the accruals.';
  exception when serialization_failure then null; end;
  perform set_config('request.jwt.claim.sub','d1000000-0000-4000-8000-000000000003',true);
  begin
    perform public.garage_custom_orders(id);
    raise exception 'A mechanic could read financial notes and accruals from a custom order.';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_custom_orders();
    raise exception 'A mechanic could read the custom-order performer summary.';
  exception when insufficient_privilege then null; end;
end $$;

reset role;
do $$
declare custom_id uuid:=current_setting('test.custom_work_order')::uuid;
begin
  if exists (select from public.garage_orders where id=custom_id)
    or exists (select from garage_payroll.revisions where order_id=custom_id)
    or exists (select from public.garage_order_tasks where order_id=custom_id)
    or exists (select from garage_act.documents where order_id=custom_id) then
    raise exception 'A custom accrual also created standard work, payroll, or an act.';
  end if;
end $$;
rollback;
