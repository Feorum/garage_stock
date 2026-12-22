-- Ordinary, private and custom visits can share a day, a VIN suffix or even
-- an id in different tables. Only the exact eligible visit may enter work.
begin;
insert into public.garage_orders(id,created_by,vehicle,vin,source,status,vehicle_group_code,planned_date,instructions)
select ('7c900000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
  '00000000-0000-4000-8000-000000000001','Test week '||n,'TEST0000000000052',
  case when n=2 then 'owner' else 'manager' end,'published','VG02',d,'Private 512 BYN'
from (values (1,date '2026-12-29'),(2,date '2026-12-30'),(3,date '2027-01-03'),(4,date '2027-01-04')) visits(n,d);
insert into public.garage_order_tasks(id,order_id,work_code,work_name)
select ('7c910000-0000-4000-8000-'||right(id::text,12))::uuid,id,'W01','Капот'
from public.garage_orders where id::text like '7c900000-%';
insert into public.garage_order_tasks(order_id,work_code,work_name)
values ('7c900000-0000-4000-8000-000000000001','W02','Бампер');
insert into public.garage_order_tasks(order_id,work_code,work_name,assigned_to,status)
values ('7c900000-0000-4000-8000-000000000002','W19','Снятая работа','00000000-0000-4000-8000-000000000002','cancelled');
insert into public.garage_task_participants(task_id,mechanic_id,status)
values ('7c910000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003','assigned');
-- A manual pre-upgrade allocation has no check timestamp.
insert into garage_board.wrapping_marks(task_id,stage,mechanic_id,confirmed_at,removable)
values ('7c910000-0000-4000-8000-000000000003','prep','00000000-0000-4000-8000-000000000002',null,false);
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works)
values('7c900000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',
  'Custom week','Private 123 BYN','2026-12-29','open',73212,'[]','[]','[]');
update public.profiles set active=false where id='00000000-0000-4000-8000-000000000004';

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$
declare
  visit constant uuid := '7c900000-0000-4000-8000-000000000001';
  task constant uuid := '7c910000-0000-4000-8000-000000000001';
  other constant uuid := '00000000-0000-4000-8000-000000000003';
  snapshot jsonb; card jsonb;
begin
  snapshot:=public.garage_mechanic_week('2026-12-28');
  assert snapshot @> '{"layout":"rows","version":0}'::jsonb;
  assert snapshot->'visits' @> '[{"vehicle":"Test week 1","vin_suffix":"0052","personal":false,"can_work":true},
    {"vehicle":"Test week 2","can_work":false},{"vehicle":"Test week 3","day":"2027-01-03","personal":false},
    {"vehicle":"Custom week","custom":true,"can_work":false,"personal":false}]'::jsonb;
  assert snapshot::text !~ 'Test week 4|PRIVATE|Private|TEST000000000|BYN|73212|price|kopeks|mechanic_id|order_number';
  assert jsonb_array_length(public.garage_mechanic_week_order('2026-12-28',visit))=1;
  assert public.garage_mechanic_week_order('2026-12-21',visit)='[]'::jsonb;
  assert public.garage_can_view_order('7c900000-0000-4000-8000-000000000002'), 'former assignment remains in history';
  assert public.garage_mechanic_week_order('2026-12-28','7c900000-0000-4000-8000-000000000002')='[]'::jsonb;
  assert not garage_photos.can_upload('7c900000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.png'),
    'cancelled assignment permitted a new photo';
  begin
    perform public.garage_comment_order('7c900000-0000-4000-8000-000000000002','Revoked visit',gen_random_uuid());
    raise exception 'An old calendar tab posted a private comment after revocation';
  exception when insufficient_privilege then null; end;
  assert public.garage_mechanic_week('2027-01-04')->'visits' @> '[{"vehicle":"Test week 4"}]'::jsonb;
  assert not (public.garage_mechanic_week('2026-12-21')->'visits' @> '[{"vehicle":"Test week 1"}]'::jsonb);
  begin
    perform public.garage_mechanic_week('2026-12-29');
    raise exception 'Accepted a non-Monday week start';
  exception when invalid_parameter_value then null; end;
  begin
    perform public.garage_save_mechanic_calendar(other,'columns',0);
    raise exception 'Another profile was changed';
  exception when insufficient_privilege then null; end;
  begin
    perform public.garage_save_mechanic_calendar(auth.uid(),'agenda',0);
    raise exception 'Invalid calendar layout was accepted';
  exception when invalid_parameter_value then null; end;
  assert public.garage_save_mechanic_calendar(auth.uid(),'columns',0)='{"layout":"columns","version":1}'::jsonb;
  begin
    perform public.garage_save_mechanic_calendar(auth.uid(),'rows',0);
    raise exception 'A stale first save overwrote another device';
  exception when serialization_failure then null; end;
  assert public.garage_save_mechanic_calendar(auth.uid(),'rows',1)='{"layout":"rows","version":2}'::jsonb;
  begin
    perform public.garage_save_mechanic_calendar(auth.uid(),'columns',1);
    raise exception 'Stale second save overwrote a newer preference';
  exception when serialization_failure then null; end;
  assert public.garage_save_mechanic_calendar(auth.uid(),'columns',2)='{"layout":"columns","version":3}'::jsonb;
  perform public.garage_comment_order(visit,'Check edge',gen_random_uuid());
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 1","personal":false}]'::jsonb;
  perform public.garage_set_wrapping_stage(visit,'prep',task,true,gen_random_uuid());
  snapshot:=public.garage_mechanic_week('2026-12-28');
  assert snapshot->'visits' @> '[{"vehicle":"Test week 1","personal":true,"status":"work"},
    {"vehicle":"Custom week","can_work":false,"personal":false},{"vehicle":"Test week 3","personal":false}]'::jsonb;
  perform set_config('request.jwt.claim.sub',other::text,true);
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 2","can_work":true,"personal":false}]';
  assert jsonb_array_length(public.garage_mechanic_week_order('2026-12-28','7c900000-0000-4000-8000-000000000002'))=1;
  assert garage_photos.can_upload('7c900000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.png');
  perform public.garage_comment_order('7c900000-0000-4000-8000-000000000002','Still assigned',
    '7c900000-0000-4000-8000-000000000023');
  assert public.garage_mechanic_week('2026-12-28') @> '{"layout":"rows","version":0,
    "visits":[{"vehicle":"Test week 1","personal":false,"status":"work"}]}'::jsonb;
  assert not exists(select from garage_board.mechanic_calendar_preferences);
  update garage_board.mechanic_calendar_preferences set layout='rows';
  assert not found;
  begin
    insert into garage_board.mechanic_calendar_preferences(mechanic_id,layout)
      values('00000000-0000-4000-8000-000000000002','rows');
    raise exception 'Direct cross-profile insert succeeded';
  exception when insufficient_privilege then null; end;
  perform public.garage_set_wrapping_stage(visit,'heat',task,true,gen_random_uuid());
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 1","personal":true}]';
  perform public.garage_set_wrapping_stage(visit,'heat',task,false,gen_random_uuid());
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 1","personal":false,"status":"work"}]';
  perform public.garage_check_work(task,gen_random_uuid());
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 1","personal":true}]';
  perform public.garage_check_work('7c910000-0000-4000-8000-000000000003',gen_random_uuid());
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 3","personal":true,"status":"work"}]';
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  assert public.garage_mechanic_week('2026-12-28')->'visits' @> '[{"vehicle":"Test week 3","personal":false,"status":"work"}]';
  assert public.garage_mechanic_week('2026-12-28') @> '{"layout":"columns","version":3,
    "visits":[{"vehicle":"Test week 1","personal":true}]}'::jsonb;
  select item into strict card from jsonb_array_elements(public.garage_list_orders()) item where item->>'id'=visit::text;
  perform public.garage_submit_work(visit,(card->>'version')::integer,gen_random_uuid(),'Test handoff');
  assert public.garage_mechanic_week_order('2026-12-28',visit)='[]'::jsonb;
  assert public.garage_mechanic_week('2026-12-28')->'visits' @>
    '[{"vehicle":"Test week 1","personal":false,"can_work":false,"status":"review"}]'::jsonb;
end $$;

reset role;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
update public.garage_order_tasks set status='cancelled',version=version+1 where id='7c910000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
do $$ begin
  assert (public.garage_comment_order('7c900000-0000-4000-8000-000000000002','Still assigned',
    '7c900000-0000-4000-8000-000000000023')->>'note')='Still assigned', 'an acknowledged comment must remain idempotent';
  begin
    perform public.garage_comment_order('7c900000-0000-4000-8000-000000000002','New note',gen_random_uuid());
    raise exception 'Revocation allowed a second comment';
  exception when insufficient_privilege then null; end;
  assert not garage_photos.can_upload('7c900000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.png');
end $$;
reset role;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
insert into public.garage_vehicle_visits(order_id,state,holder_id,handed_by,handed_at,origin)
  values('7c900000-0000-4000-8000-000000000002','review','00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000003',now(),'explicit');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
do $$ begin
  assert public.garage_mechanic_week_order('2026-12-28','7c900000-0000-4000-8000-000000000002')='[]';
  insert into storage.objects(bucket_id,name) values
    ('garage-order-photos','7c900000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.png');
  begin
    perform public.garage_comment_order('7c900000-0000-4000-8000-000000000002','After handoff',gen_random_uuid());
    raise exception 'An acknowledged handoff allowed a new comment';
  exception when serialization_failure then null; end;
end $$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$ begin
  begin
    insert into storage.objects(bucket_id,name) values
      ('garage-order-photos','7c900000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.png');
    raise exception 'Former assignee uploaded a new photo';
  exception when insufficient_privilege then null; end;
end $$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
do $$ begin
  assert garage_photos.can_upload('7c900000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.jpg'),
    'the owner must retain upload access';
end $$;

do $$
declare id uuid;
begin
  foreach id in array array['00000000-0000-4000-8000-000000000001'::uuid,'00000000-0000-4000-8000-000000000004'::uuid] loop
    perform set_config('request.jwt.claim.sub',id::text,true);
    assert not exists(select from garage_board.mechanic_calendar_preferences);
    begin
      perform public.garage_mechanic_week('2026-12-28');
      raise exception 'An owner or inactive account read mechanic data';
    exception when insufficient_privilege then null; end;
    begin
      perform public.garage_save_mechanic_calendar(id,'columns',0);
      raise exception 'An owner or inactive account saved a preference';
    exception when insufficient_privilege then null; end;
  end loop;
  assert not has_function_privilege('anon','public.garage_mechanic_week(date)','execute');
  assert not has_function_privilege('anon','public.garage_mechanic_week_order(date,uuid)','execute');
  assert not has_function_privilege('anon','public.garage_save_mechanic_calendar(uuid,text,integer)','execute');
  assert not has_function_privilege('anon','garage_board.mechanic_week_visits(date)','execute');
end $$;
rollback;
