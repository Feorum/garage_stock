-- Synthetic mobile stages: permissions, retry, close, owner/recipient projections.
begin;
set local plpgsql.check_asserts=on;
update public.garage_price_lists set status='retired' where status='active';
insert into public.garage_price_lists(id,name,source_sha256,status)
  values ('ea010000-0000-4000-8000-000000000001','Stage fixture catalogue',repeat('1',64),'active');
insert into public.garage_price_matrix(price_list_id,vehicle_group_code,work_code,net_amount)
  select 'ea010000-0000-4000-8000-000000000001'::uuid,'VG02',code,price
  from (values('W01',625),('W02',250),('W19',125)) f(code,price);

create function pg_temp.as_person(n integer) returns uuid language plpgsql as $$
declare actor uuid:=('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid;
begin
  perform set_config('request.jwt.claim.sub',actor::text,true);
  return actor;
end $$;

create function pg_temp.visit(visit_id uuid) returns jsonb language sql stable as $$
  select item from jsonb_array_elements(public.garage_list_orders()) item where item->>'id'=visit_id::text
$$;

set local role authenticated;
do $$
declare
  owner_id uuid:=pg_temp.as_person(1); first_person uuid:=pg_temp.as_person(2); second_person uuid:=pg_temp.as_person(3);
  last_person uuid:=pg_temp.as_person(4);
  oid1 uuid; oid2 uuid; oid3 uuid; hood uuid; posts uuid; glass uuid;
  request uuid:=gen_random_uuid(); response jsonb; info jsonb; snapshot jsonb; pay jsonb; order_json jsonb;
  candidate uuid; today date:=(now() at time zone 'Europe/Minsk')::date;
begin
  perform pg_temp.as_person(1);
  foreach candidate in array array[first_person,second_person,last_person] loop
    perform public.garage_save_mechanic_rate(candidate,today,1500,
      (select (e->>'rate_bp')::integer from jsonb_array_elements(public.garage_mechanic_rates()) e
        where e->>'mechanic_id'=candidate::text and (e->>'effective_date')::date=today),gen_random_uuid());
  end loop;
  response:=public.garage_create_order('Synthetic film','VG02','manager',
    '[{"work_code":"W01"},{"work_code":"W02"},{"work_code":"W19","options":{"tint_percent":15}}]',
    request,p_vin=>'TEST0000000000456',p_planned_date=>'2026-12-01');
  assert not (response ? 'order_number'), 'create response must omit internal number';
  assert public.garage_create_order('Synthetic film','VG02','manager',
    '[{"work_code":"W01"},{"work_code":"W02"},{"work_code":"W19","options":{"tint_percent":15}}]',
    request,p_vin=>'TEST0000000000456',p_planned_date=>'2026-12-01')=response;
  oid1:=(response->>'order_id')::uuid;
  select id into strict hood from public.garage_order_tasks where order_id=oid1 and work_code='W01';
  select id into strict posts from public.garage_order_tasks where order_id=oid1 and work_code='W02';
  select id into strict glass from public.garage_order_tasks where order_id=oid1 and work_code='W19';
  oid2:=(public.garage_create_order('Other visit','VG02','manager','[{"work_code":"W02"}]',
    gen_random_uuid(),p_vin=>'TEST0000000000456',p_planned_date=>'2026-12-02')->>'order_id')::uuid;
  oid3:=(public.garage_create_order('Same suffix','VG02','manager','[{"work_code":"W19","options":{"tint_percent":15}}]',
    gen_random_uuid(),p_vin=>'TEST1111111110456',p_planned_date=>'2026-12-03')->>'order_id')::uuid;
  perform pg_temp.as_person(2);
  assert pg_temp.visit(oid1)->'related_visit_ids'=jsonb_build_array(oid2), 'match exact visible VIN only';
  assert pg_temp.visit(oid3)->'related_visit_ids' is null;
  begin
    perform public.garage_set_wrapping_stage(oid1,'prep',glass,true,gen_random_uuid());
    raise exception 'tint accepted';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_set_wrapping_stage(oid2,'prep',hood,true,gen_random_uuid());
    raise exception 'cross-order mark accepted';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_set_wrapping_stage(oid3,'heat',null,true,gen_random_uuid());
    raise exception 'tint-only order accepted';
  exception when insufficient_privilege then null; end;
  request:=gen_random_uuid();
  response:=public.garage_set_wrapping_stage(oid1,'prep',hood,true,request);
  assert public.garage_set_wrapping_stage(oid1,'prep',hood,true,request)=response;
  order_json:=pg_temp.visit(oid1);
  assert order_json#>>'{vehicle_workflow,completed_count}'='0' and order_json#>>'{vehicle_workflow,can_submit}'='true';
  assert (select t#>>'{stages,prep,can_uncheck_work}' from jsonb_array_elements(order_json->'tasks') t where t->>'id'=hood::text)='true';
  assert (select t#>'{stages,prep,participants}' from jsonb_array_elements(order_json->'tasks') t where t->>'id'=posts::text)='[]'::jsonb;
  assert (select t->'stages' from jsonb_array_elements(order_json->'tasks') t where t->>'id'=glass::text) is null;
  assert order_json::text !~ 'kopeks|rate_bp|order_number|stage_shares';
  perform pg_temp.as_person(1);
  pay:=public.garage_order_payroll(oid1);
  assert pay->'pending_stage_shares'=jsonb_build_array(jsonb_build_object(
    'task_id',hood,'stage','prep','mechanic_id',first_person,'kopeks',1500));
  assert pay->'lines'='[]' and pay->'stage_shares'='[]', 'a preview must not complete the underlying film work';
  perform pg_temp.as_person(2);
  perform public.garage_set_wrapping_stage(oid1,'prep',null,true,gen_random_uuid());
  perform public.garage_set_wrapping_stage(oid1,'heat',hood,true,gen_random_uuid());
  perform pg_temp.as_person(3);
  perform public.garage_set_wrapping_stage(oid1,'heat',hood,true,gen_random_uuid());
  perform public.garage_set_wrapping_stage(oid1,'prep',null,false,gen_random_uuid());
  perform pg_temp.as_person(2);
  perform public.garage_set_wrapping_stage(oid1,'prep',null,false,gen_random_uuid());
  -- A delayed replay must not recreate a removed mark.
  assert public.garage_set_wrapping_stage(oid1,'prep',hood,true,request)=response;
  assert (select bool_and(t#>'{stages,prep,participants}'='[]'::jsonb) from jsonb_array_elements(pg_temp.visit(oid1)->'tasks') t where t ? 'stages');
  assert (select jsonb_array_length(t#>'{stages,heat,participants}') from jsonb_array_elements(pg_temp.visit(oid1)->'tasks') t where t->>'id'=hood::text)=2;
  perform public.garage_set_wrapping_stage(oid1,'prep',null,true,gen_random_uuid());
  perform pg_temp.as_person(4);
  perform public.garage_check_work(hood,gen_random_uuid());
  perform public.garage_check_work(posts,gen_random_uuid());
  perform public.garage_check_work(glass,gen_random_uuid());
  perform pg_temp.as_person(2);
  order_json:=pg_temp.visit(oid1);
  assert order_json#>>'{vehicle_workflow,completed_count}'='3' and order_json#>>'{vehicle_workflow,has_unfinished_work}'='false';
  perform public.garage_submit_work(oid1,(order_json->>'version')::integer,gen_random_uuid(),'');
  begin
    perform public.garage_set_wrapping_stage(oid1,'heat',null,true,gen_random_uuid());
    raise exception 'stage mutation after handoff';
  exception when serialization_failure then null; end;
  perform pg_temp.as_person(1);
  pay:=public.garage_order_payroll(oid1);
  assert pay->>'wrapping_basis_kopeks'='70000';
  assert (select sum((c->>'kopeks')::integer) from jsonb_array_elements(pay->'stage_shares') c where c->>'stage'='prep')=2100;
  assert (select count(*)=2 and bool_and(c->>'kopeks'='750' and c->>'task_id'=hood::text)
    from jsonb_array_elements(pay->'stage_shares') c where c->>'stage'='heat');
  assert (select p->>'stage_kopeks' from jsonb_array_elements(pay->'people') p where p->>'mechanic_id'=first_person::text)='2850';
  assert (select p->>'stage_kopeks' from jsonb_array_elements(pay->'people') p where p->>'mechanic_id'=second_person::text)='750';
  snapshot:=public.garage_review_snapshot(oid1);
  perform public.garage_close_review(oid1,(snapshot->>'order_version')::integer,snapshot->>'token',false,gen_random_uuid(),'');
  assert public.garage_order_payroll(oid1)->'people'=pay->'people';
  assert public.garage_order_payroll(oid1)->'stage_shares'=pay->'stage_shares';
  assert not (pay ? 'pending_stage_shares');
  perform pg_temp.as_person(2);
  info:=public.garage_my_statement();
  assert info->'accruals' @> jsonb_build_array(jsonb_build_object('order_id',oid1,'accrued_kopeks',2900));
  assert info::text !~ 'stage_shares|basis_kopeks|rate_bp|task_id|stage_kopeks|prep_ids';
  assert (select count(*)=2 from jsonb_array_elements(pg_temp.visit(oid1)->'tasks') t where t ? 'stages'),
    'a stage-only mechanic retains their own details after close';
  assert exists(select from jsonb_array_elements(public.garage_order_timeline(oid1)->'work_events') w where w->>'action'='uncheck');
  perform pg_temp.as_person(3);
  assert (select count(*)=1 from jsonb_array_elements(pg_temp.visit(oid1)->'tasks') t where t ? 'stages'),
    'stage-only history is scoped to the actual participant';
  assert (select jsonb_array_length(t#>'{stages,heat,participants}')=2 and
    jsonb_array_length(t#>'{stages,prep,participants}')=0
    from jsonb_array_elements(pg_temp.visit(oid1)->'tasks') t where t->>'id'=hood::text),
    'joint heat retains the co-worker without showing other helpers';

  -- A visit can be closed when no heat/prep was used.
  perform public.garage_check_work((select (t->>'id')::uuid from jsonb_array_elements(pg_temp.visit(oid2)->'tasks') t
    where t->>'work_code'='W02'),gen_random_uuid());
  order_json:=pg_temp.visit(oid2);
  assert order_json#>>'{vehicle_workflow,has_unfinished_work}'='false';
  perform public.garage_submit_work(oid2,(order_json->>'version')::integer,gen_random_uuid(),'');
  perform pg_temp.as_person(1);
  snapshot:=public.garage_review_snapshot(oid2);
  perform public.garage_close_review(oid2,(snapshot->>'order_version')::integer,snapshot->>'token',false,gen_random_uuid(),'');
  assert public.garage_order_payroll(oid2)->'stage_shares'='[]'::jsonb;
end $$;
reset role;

-- A report needs the actual part while a stage is partial or crews differ.
do $$
declare
  oid1 uuid; hood uuid; bumper uuid; report text; actor uuid:=pg_temp.as_person(1);
begin
  update public.profiles set name='Иван' where id='00000000-0000-4000-8000-000000000002';
  update public.profiles set name='Саша' where id='00000000-0000-4000-8000-000000000003';
  oid1:=(public.garage_create_order('Stage report','VG02','manager',
    '[{"work_code":"W01"},{"work_code":"W02"}]',gen_random_uuid())->>'order_id')::uuid;
  select id into strict hood from public.garage_order_tasks where order_id=oid1 and work_code='W01';
  select id into strict bumper from public.garage_order_tasks where order_id=oid1 and work_code='W02';
  perform pg_temp.as_person(2);
  perform public.garage_set_wrapping_stage(oid1,'prep',hood,true,gen_random_uuid());
  select block into report from garage_board.alfort_source_report_intent(true,oid1,'G-000011',false);
  assert report='Иван - Подготовка (Капот полностью)', report;
  perform pg_temp.as_person(3);
  perform public.garage_set_wrapping_stage(oid1,'prep',bumper,true,gen_random_uuid());
  select block into report from garage_board.alfort_source_report_intent(true,oid1,'G-000011',false);
  assert report like '%Иван - Подготовка (Капот полностью)%' and report like '%Саша - Подготовка (Бампер)%'
    and strpos(report,'%')=0, report;
  perform public.garage_set_wrapping_stage(oid1,'prep',hood,true,gen_random_uuid());
  select block into report from garage_board.alfort_source_report_intent(true,oid1,'G-000011',false);
  assert report like '%Подготовка (Капот полностью) 50%' and strpos(report,'(Бампер) 50')=0, report;
  perform pg_temp.as_person(2);
  perform public.garage_set_wrapping_stage(oid1,'prep',null,true,gen_random_uuid());
  select block into report from garage_board.alfort_source_report_intent(true,oid1,'G-000011',false);
  assert report='Иван - Подготовка 50%, Саша - Подготовка 50%', report;
end $$;

-- The allocation keeps the previous stage-by-stage rounding and the stable
-- UUID tie break when the same people performed a whole car together.
do $$
declare
  a uuid:='00000000-0000-4000-8000-000000000002';
  b uuid:='00000000-0000-4000-8000-000000000003';
  lines jsonb; calc jsonb;
begin
  lines:='[{"task_id":"00000000-0000-4000-8000-000000001001","wrapping":true,"basis_kopeks":20,"people":[]}]';
  calc:=garage_payroll.calculate(lines,array[a],array[a],'[]',null,null,false,20,20,20);
  assert calc#>>'{people,0,stage_kopeks}'='2' and calc#>>'{people,0,automatic_kopeks}'='0','round separately, then once per person';
  lines:=jsonb_set(lines,'{0,basis_kopeks}','3300');
  calc:=garage_payroll.calculate(lines,array[a,b],'{}','[]',null,null,false,3300,3300,3300);
  assert calc#>>'{people,0,stage_kopeks}'='50' and calc#>>'{people,1,stage_kopeks}'='49';
  assert calc#>>'{people,0,automatic_kopeks}'='100' and calc#>>'{people,1,automatic_kopeks}'='0';
  select jsonb_agg(jsonb_build_object('task_id',gen_random_uuid(),'wrapping',true,'basis_kopeks',20,
      'people','[]'::jsonb,'stage_members',jsonb_build_object('prep',array[a,b]))) into lines
    from generate_series(1,10);
  calc:=garage_payroll.calculate(lines,array[a,b],'{}','[]',null,null,false,200,200,200);
  assert calc#>>'{people,0,stage_kopeks}'='3' and calc#>>'{people,1,stage_kopeks}'='3',
    'ten pieces of 0.6 kopeks, not ten individually rounded kopeks';
  assert (select sum(kopeks) from garage_payroll.stage_shares(lines,array[a,b],'{}'))=6;
  lines:=jsonb_set(lines,'{0,manual_shares}',jsonb_build_array(jsonb_build_object('mechanic_id',a,'kopeks',325)));
  calc:=garage_payroll.calculate(lines,array[a,b],'{}','[]',null,null,false,200,200,200);
  assert calc#>>'{people,0,kopeks}'='325' and (select sum(kopeks) from garage_payroll.stage_shares(lines,array[a,b],'{}'))=5;
  assert (select count(*)=0 from garage_payroll.stage_shares(lines,array[a,b],'{}') s where s.task_id=(lines#>>'{0,task_id}')::uuid);
end $$;

-- Existing owner assignments may cover just one of several wrapping tasks.
-- A check on one stage does not grant main-work or private peer authority.
set local role authenticated;
do $$
declare
  a uuid:=pg_temp.as_person(2); b uuid:=pg_temp.as_person(3); actor uuid:=pg_temp.as_person(1);
  visit_id uuid; own_task uuid; hidden_task uuid; data jsonb;
begin
  visit_id:=(public.garage_create_order('Two private tasks','VG02','owner',jsonb_build_array(
    jsonb_build_object('work_code','W01','assigned_to',a),
    jsonb_build_object('work_code','W02','assigned_to',b)),gen_random_uuid())->>'order_id')::uuid;
  select id into strict own_task from public.garage_order_tasks where order_id=visit_id and work_code='W02';
  select id into strict hidden_task from public.garage_order_tasks where order_id=visit_id and work_code='W01';
  perform pg_temp.as_person(3);
  assert not public.garage_can_view_task(hidden_task);
  perform public.garage_set_wrapping_stage(visit_id,'prep',null,true,gen_random_uuid());
  begin
    perform public.garage_set_wrapping_stage(visit_id,'prep',hidden_task,true,gen_random_uuid());
    raise exception 'Changed a private peer task.';
  exception when insufficient_privilege then null; end;
  assert not public.garage_can_view_task(hidden_task);
  assert (select jsonb_array_length(t#>'{stages,prep,participants}') from jsonb_array_elements(pg_temp.visit(visit_id)->'tasks') t
    where t->>'id'=own_task::text)=1;
  perform pg_temp.as_person(1);
  data:=pg_temp.visit(visit_id);
  assert (select t#>'{stages,prep,participants}'='[]' from jsonb_array_elements(data->'tasks') t where t->>'id'=hidden_task::text);
  perform pg_temp.as_person(3);
  perform public.garage_set_wrapping_stage(visit_id,'prep',null,false,gen_random_uuid());
  assert not (pg_temp.visit(visit_id)#>>'{vehicle_workflow,can_submit}')::boolean;
  perform pg_temp.as_person(4);
  begin
    perform public.garage_set_wrapping_stage(visit_id,'heat',null,true,gen_random_uuid());
    raise exception 'Unrelated mechanic changed private visit.';
  exception when insufficient_privilege then null; end;
  begin
    perform * from garage_board.wrapping_marks;
    raise exception 'Private mark table exposed.';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Simulate an existing owner-recorded mark and an ambiguous historic roster.
-- The live upgrade path using pre-migration RPCs is also exercised by the team suite.
do $$
declare
  old_id uuid; orphan_id uuid; t1 uuid; t2 uuid; later uuid; aggregate_id uuid;
  a uuid:=pg_temp.as_person(2); b uuid:=pg_temp.as_person(3); actor uuid:=pg_temp.as_person(1);
begin
  old_id:=(public.garage_create_order('Open at cutover','VG02','manager',
    '[{"work_code":"W01"},{"work_code":"W02"}]',gen_random_uuid())->>'order_id')::uuid;
  select id into strict t1 from public.garage_order_tasks where order_id=old_id and work_code='W01';
  select id into strict t2 from public.garage_order_tasks where order_id=old_id and work_code='W02';
  select id into strict aggregate_id from public.garage_order_tasks where order_id=old_id and work_code='OPS_PREP';
  perform pg_temp.as_person(2);
  perform public.garage_check_work(aggregate_id,gen_random_uuid());
  perform pg_temp.as_person(3);
  perform public.garage_check_work(aggregate_id,gen_random_uuid());
  perform pg_temp.as_person(1);
  delete from garage_board.wrapping_marks where task_id in (t1,t2);
  perform garage_board.import_wrapping_marks(old_id);
  assert (select count(*)=4 from garage_board.wrapping_marks where task_id in (t1,t2) and stage='prep');
  insert into public.garage_order_tasks(order_id,work_code,work_name) values(old_id,'W03','Added later') returning id into later;
  perform garage_board.import_wrapping_marks(old_id);
  assert not exists(select from garage_board.wrapping_marks where task_id=later);
  update garage_board.wrapping_marks set removable=false where task_id=t1 and mechanic_id=a;
  perform pg_temp.as_person(2);
  perform public.garage_set_wrapping_stage(old_id,'prep',null,false,gen_random_uuid());
  assert (select count(*)=1 and bool_and(task_id=t1) from garage_board.wrapping_marks where task_id in (t1,t2,later) and mechanic_id=a);
  assert (select count(*)=2 from garage_board.wrapping_marks where task_id in (t1,t2,later) and mechanic_id=b);
  perform pg_temp.as_person(1);
  insert into public.garage_orders(created_by,vehicle,vehicle_group_code,source)
    values(actor,'Missing detail at upgrade','VG02','manager') returning id into orphan_id;
  insert into public.garage_order_tasks(order_id,work_code,work_name) values(orphan_id,'OPS_PREP','Подготовка') returning id into aggregate_id;
  perform garage_board.import_wrapping_marks(orphan_id);
  assert (pg_temp.visit(orphan_id)->>'wrapping_needs_review')::boolean;
  assert exists(select from public.garage_order_tasks where id=aggregate_id);
  assert not exists(select from garage_board.wrapping_marks where task_id=aggregate_id);
end $$;
rollback;
