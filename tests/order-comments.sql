begin;

insert into public.garage_orders(id,vehicle,vin,planned_date,vehicle_group_code,source,created_by,manager_comment)
values
  ('bf000000-0000-4000-8000-000000000001','Synthetic comment visit','TEST0000000000011','2026-12-10','VG01','manager',
    '00000000-0000-4000-8000-000000000001','Preserved legacy comment'),
  ('bf000000-0000-4000-8000-000000000002','Synthetic repeat visit','TEST0000000000011','2026-12-11','VG01','manager',
    '00000000-0000-4000-8000-000000000001',''),
  ('bf000000-0000-4000-8000-000000000003','Synthetic private visit','','2026-12-11','VG01','owner',
    '00000000-0000-4000-8000-000000000001','');
insert into public.garage_order_tasks(id,order_id,work_code,work_name)
values ('bf000000-0000-4000-8000-000000000004','bf000000-0000-4000-8000-000000000001','W01','Капот');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
-- An isolated fixture adopts the existing ALFORT source shape.
select public.garage_register_sheet('Synthetic comment sheet','syntheticGarageCommentFixtureSheet',
  'bf000000-0000-4000-8000-000000000005',repeat('x',40));
insert into public.garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id)
  values ('bf000000-0000-4000-8000-000000000005','1349432906',gen_random_uuid());
insert into public.garage_sheet_orders(source_id,external_order_id,order_id,last_revision,last_order_version)
select 'bf000000-0000-4000-8000-000000000005',gen_random_uuid(),id,1,1
  from public.garage_orders where id in ('bf000000-0000-4000-8000-000000000001','bf000000-0000-4000-8000-000000000002');

create function pg_temp.capture_comment_fixture(p_swap boolean,p_offset integer) returns void language plpgsql as $$
declare source constant uuid:='bf000000-0000-4000-8000-000000000005';
begin
  perform garage_board.alfort_mirror_capture(source,(
    select jsonb_agg(jsonb_build_object('row_number',case when p_swap then 7-pos else pos end,
      'source_key',visit_date||'|TEST0000000000011','raw',jsonb_build_object(
        'profile','alfort_v1','date',visit_date,'day','Четверг','manager_label','Тест','vehicle','Синтетическое авто',
        'vin','TEST0000000000011','colour','Синий','wrapping','Текст работ','wrapping_note','Заметка работ',
        'tint','','tint_note','','completion','false','location','Альфорт','handover','','notes',note),
      'suggested_order',null,'suggested_tasks','[]'::jsonb,'issues','[]'::jsonb))
    from (values (3,'2026-12-10',E'Ключи на стойке.\nСкидка 750 BYN'),(4,'2026-12-11','')) visits(pos,visit_date,note)
  ),now()+p_offset*interval '1 second',gen_random_uuid());
end $$;

select pg_temp.capture_comment_fixture(false,1);
select pg_temp.capture_comment_fixture(true,2);

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$
declare
  visit constant uuid:='bf000000-0000-4000-8000-000000000001';
  req constant uuid:='bf000000-0000-4000-8000-000000000006';
  before_row jsonb;
  after_row jsonb;
  sent jsonb;
  version integer;
begin
  select item into strict before_row from jsonb_array_elements(public.garage_list_orders()) item
    where item->>'id'=visit::text;
  assert before_row->>'manager_comment' like 'Ключи на стойке.%';
  assert before_row::text not like '%750%' and before_row::text not like '%BYN%' and not (before_row ? 'order_number');
  assert (select item->>'manager_comment' from jsonb_array_elements(public.garage_list_orders()) item
    where item->>'id'='bf000000-0000-4000-8000-000000000002') = '', 'The repeat visit has an independently blank note.';
  begin
    perform public.garage_comment_order('bf000000-0000-4000-8000-000000000003','Forbidden visit',gen_random_uuid());
    raise exception 'An unassigned private order accepted a comment.';
  exception when insufficient_privilege then null; end;
  begin
    perform order_number from public.garage_orders where id=visit;
    raise exception 'A technical number escaped the public projection.';
  exception when insufficient_privilege then null; end;
  sent:=public.garage_comment_order(visit,E' Проверить край.\n ',req);
  assert sent->>'note'='Проверить край.' and sent->>'author'=(select name from public.profiles where id=auth.uid());
  assert (sent->>'created_at')::timestamptz between transaction_timestamp() and clock_timestamp();
  assert public.garage_comment_order(visit,'Проверить край.',req)=sent;
  select item into strict after_row from jsonb_array_elements(public.garage_list_orders()) item where item->>'id'=visit::text;
  assert after_row-'mechanic_comments'=before_row-'mechanic_comments', 'Comment changed order or task state.';
  assert after_row->'mechanic_comments'=jsonb_build_array(sent-'order_id'), 'One comment is returned after a retry.';
  perform public.garage_check_work('bf000000-0000-4000-8000-000000000004',gen_random_uuid());
  select (item->>'version')::integer into strict version
  from jsonb_array_elements(public.garage_list_orders()) item where item->>'id'=visit::text;
  assert public.garage_submit_work(visit,version,gen_random_uuid(),'Готово к осмотру.')->>'state'='review';
  assert public.garage_comment_order(visit,'Проверить край.',req)=sent, 'A saved reply is replayable after handoff.';
  begin
    perform public.garage_comment_order(visit,'Второе сообщение',gen_random_uuid());
    raise exception 'A handed-off order accepted a new comment.';
  exception when serialization_failure then null; end;
end $$;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
do $$
begin
  assert (select item->'mechanic_comments' from jsonb_array_elements(public.garage_list_orders()) item
    where item->>'id'='bf000000-0000-4000-8000-000000000001')='[]';
end $$;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
do $$
declare visit constant uuid:='bf000000-0000-4000-8000-000000000001'; v jsonb;
begin
  select item into strict v from jsonb_array_elements(public.garage_list_orders()) item where item->>'id'=visit::text;
  assert v->'order_number'='""'::jsonb, 'Cached owner tabs require a string but never the internal number.';
  assert not exists(select from jsonb_array_elements(public.garage_pay_worklist()) work
    where work->'order_number' is distinct from '""'::jsonb), 'Cached pay search requires a safe string.';
  assert v#>>'{vehicle_workflow,state}'='review' and v#>>'{vehicle_workflow,handoff_note}'='Готово к осмотру.';
  assert v#>>'{mechanic_comments,0,note}'='Проверить край.', 'Handoff preserves the independent comment.';
  assert v->>'manager_comment' like 'Ключи на стойке.%' and v->>'manager_comment' like '%750 BYN%';
  assert (select manager_comment from public.garage_orders where id=visit)='Preserved legacy comment';
  begin
    perform public.garage_comment_order(visit,'От владельца',gen_random_uuid());
    raise exception 'The owner used the mechanic comment endpoint.';
  exception when insufficient_privilege then null; end;
end $$;

-- A manager may mark an appointment complete between a message and the
-- first check. Keep the actual visit available for owner reconciliation.
reset role;
savepoint comment_before_check;
insert into public.garage_order_tasks(id,order_id,work_code,work_name)
values ('bf000000-0000-4000-8000-000000000008','bf000000-0000-4000-8000-000000000002','W02','Бампер');
insert into garage_board.alfort_cutovers(source_id,owner_id,audit)
values ('bf000000-0000-4000-8000-000000000005','00000000-0000-4000-8000-000000000001','{}');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select public.garage_comment_order('bf000000-0000-4000-8000-000000000002','Осмотрите бампер.',gen_random_uuid());
do $$ begin
  assert public.garage_mechanic_week('2026-12-07')->'visits' @>
    '[{"id":"bf000000-0000-4000-8000-000000000002","can_work":true,"personal":false}]';
  assert jsonb_array_length(public.garage_mechanic_week_order('2026-12-07','bf000000-0000-4000-8000-000000000002'))=1;
end $$;
reset role;
update garage_board.alfort_mirror_rows set raw=jsonb_set(raw,'{completion}','"true"')
  where source_id='bf000000-0000-4000-8000-000000000005' and visit_key='2026-12-11|TEST0000000000011';
set local role authenticated;
do $$
declare row_data jsonb; person uuid;
begin
  foreach person in array array['00000000-0000-4000-8000-000000000001'::uuid,'00000000-0000-4000-8000-000000000002'::uuid] loop
    perform set_config('request.jwt.claim.sub',person::text,true);
    select item into strict row_data from jsonb_array_elements(public.garage_list_orders()) item
      where item->>'id'='bf000000-0000-4000-8000-000000000002';
    assert row_data#>>'{mechanic_comments,0,note}'='Осмотрите бампер.';
    assert row_data->>'status'='published' and row_data#>>'{vehicle_workflow,state}'='available';
    assert (row_data#>>'{vehicle_workflow,completed_count}')::integer=0;
  end loop;
  assert not exists(select from jsonb_array_elements(public.garage_list_orders()) v
    where v->>'planned_date'='2026-12-11' and v->>'vin'='TEST0000000000011' and v->>'alfort_sheet_history'='true');
  assert public.garage_mechanic_week('2026-12-07')->'visits' @>
    '[{"id":"bf000000-0000-4000-8000-000000000002","can_work":false,"personal":false}]';
  assert public.garage_mechanic_week_order('2026-12-07','bf000000-0000-4000-8000-000000000002')='[]';
  begin
    perform public.garage_comment_order('bf000000-0000-4000-8000-000000000002','Из устаревшей вкладки',gen_random_uuid());
    raise exception 'An unresolved checkbox conflict accepted a new message.';
  exception when serialization_failure then null; end;
  begin
    perform public.garage_set_wrapping_stage('bf000000-0000-4000-8000-000000000002','prep',null,true,gen_random_uuid());
    raise exception 'An unresolved checkbox conflict accepted a stage.';
  exception when serialization_failure then null; end;
end $$;
reset role;
update garage_board.alfort_mirror_rows set raw=jsonb_set(raw,'{completion}','"false"')
  where source_id='bf000000-0000-4000-8000-000000000005' and visit_key='2026-12-11|TEST0000000000011';
-- Keep the stale source alias, then correct the car in the app. A week loaded
-- before the correction must not be able to modify the replacement vehicle.
savepoint stale_calendar;
update public.garage_sheet_pull_feeds f
set state=jsonb_build_object('entries',jsonb_build_object('2026-12-11|TEST0000000000011',
    jsonb_build_object('external_order_id',s.external_order_id)))
from public.garage_sheet_orders s where f.source_id=s.source_id and s.order_id='bf000000-0000-4000-8000-000000000002';
update public.garage_orders set vin='TEST0000000000089' where id='bf000000-0000-4000-8000-000000000002';
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$ begin
  assert public.garage_mechanic_week('2026-12-07')->'visits' @>
    '[{"id":"bf000000-0000-4000-8000-000000000002","can_work":false}]';
  begin
    perform public.garage_check_work('bf000000-0000-4000-8000-000000000008',gen_random_uuid());
    raise exception 'Stale ALFORT alias accepted a mark';
  exception when serialization_failure then null; end;
  assert not garage_photos.can_upload('bf000000-0000-4000-8000-000000000002/'||gen_random_uuid()||'.png');
end $$;
rollback to stale_calendar;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select public.garage_check_work('bf000000-0000-4000-8000-000000000008',gen_random_uuid());
rollback to comment_before_check;

-- A cached binding from an old visit remains useful for an owner conflict
-- report but must not supply a manager comment to a replacement vehicle.
reset role;
update public.garage_sheet_pull_feeds f
set state=jsonb_build_object('entries',jsonb_build_object('2026-12-10|TEST0000000000011',
    jsonb_build_object('external_order_id',s.external_order_id)))
from public.garage_sheet_orders s where f.source_id=s.source_id and s.order_id='bf000000-0000-4000-8000-000000000001';
update public.garage_orders set vin='TEST0000000000089' where id='bf000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$
declare item jsonb;
begin
  select v into strict item from jsonb_array_elements(public.garage_list_orders()) v
    where v->>'id'='bf000000-0000-4000-8000-000000000001';
  assert item->>'manager_comment'='' and item->>'alfort_source_ambiguous'='true';
  assert item::text not like '%Ключи на стойке%';
end $$;
set local role anon;
do $$
begin
  begin
    perform public.garage_comment_order(gen_random_uuid(),'Anonymous',gen_random_uuid());
    raise exception 'An anonymous client called the comment endpoint.';
  exception when insufficient_privilege then null; end;
end $$;

rollback;
