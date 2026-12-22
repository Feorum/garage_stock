-- Run after all migrations using the isolated workshop test bootstrap.
begin;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select public.garage_register_sheet('Synthetic GPT ALFORT','1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U',
  'af000000-0000-4000-8000-000000000001',repeat('x',40));
insert into public.garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id)
  values ('af000000-0000-4000-8000-000000000001','1349432906',gen_random_uuid());

create function pg_temp.observation(p_position integer,p_vin text,p_checked boolean,p_name text,
  p_day text default '2026-11-25',p_notes boolean default true) returns jsonb language sql as $$
  select jsonb_build_object('row_number',p_position,'source_key',case when p_vin ~ '^[A-HJ-NPR-Z0-9]{17}$'
    then p_day||'|'||p_vin end,
    'raw',jsonb_build_object('profile','alfort_v1','date',p_day,'day','Среда','manager_label','Тест',
      'vehicle',p_name,'vin',p_vin,'colour','Синий','wrapping','W01','tint','','completion',p_checked::text,
      'location','Альфорт','handover','','notes','Закрытая информация 750 BYN')
      ||case when p_notes then jsonb_build_object('wrapping_note','Заметка G','tint_note','Заметка H') else '{}'::jsonb end,
    'suggested_order',null,'suggested_tasks','[]'::jsonb,
    'issues',case when p_vin ~ '^[A-HJ-NPR-Z0-9]{17}$' then '[]'::jsonb else '["INVALID_VIN"]'::jsonb end)
$$;

create function pg_temp.capture(p_rows jsonb,p_variant text,p_offset integer) returns jsonb language plpgsql as $$
declare source constant uuid:='af000000-0000-4000-8000-000000000001'; lease uuid:=gen_random_uuid(); output jsonb; current_version integer;
  read_at timestamptz:=now()+p_offset*interval '1 second';
begin
  update public.garage_sheet_pull_feeds set lease_token=lease,lease_expires_at=clock_timestamp()+interval '1 minute'
    where source_id=source returning state_version into current_version;
  case p_variant
    when 'complete' then output:=public.garage_capture_alfort_complete(source,lease,current_version,p_rows,read_at);
    when 'notes' then output:=public.garage_capture_alfort_notes(source,lease,current_version,p_rows,read_at);
    else output:=public.garage_capture_manager_rows(source,lease,current_version,p_rows);
  end case;
  update public.garage_sheet_pull_feeds set lease_token=null,lease_expires_at=null where source_id=source;
  return output;
end $$;

savepoint fresh_source;
do $$
declare source constant uuid:='af000000-0000-4000-8000-000000000001';
  admin constant uuid:='00000000-0000-4000-8000-000000000001';
  mechanic constant uuid:='00000000-0000-4000-8000-000000000002';
  vin_a constant text:='TEST0000000000001';
  vin_b constant text:='TEST0000000000002';
  vin_c constant text:='TEST0000000000003';
  prebaseline uuid; order_a uuid; old_order uuid; custom_old uuid; custom_new uuid; active_task uuid;
  a jsonb; b jsonb; c jsonb; d jsonb; snapshot jsonb; audit jsonb; patient uuid; versions jsonb;
begin
  insert into public.garage_orders(vehicle,vin,planned_date,vehicle_group_code,source,created_by)
    values('ALFORT verified',vin_a,'2026-11-25','VG01','manager',admin) returning id into order_a;
  insert into public.garage_orders(vehicle,vehicle_group_code,source,created_by)
    values('Legacy order with work','VG01','manager',admin) returning id into old_order;
  insert into public.garage_order_tasks(order_id,work_code,work_name,assigned_to)
    values(old_order,'W19','Legacy work',mechanic) returning id into active_task;
  insert into public.garage_sheet_orders(source_id,external_order_id,order_id,last_revision,last_order_version)
    values(source,gen_random_uuid(),order_a,1,1);
  insert into garage_custom.orders(owner_id,vehicle,visit_date,status,payments,allocations)
    values(admin,'Legacy custom',current_date,'closed','[{"name":"Private pay","kopeks":100}]','[]') returning id into custom_old;

  -- A prior app deletion stays retired, but the manager checkbox in the
  -- initial sheet represents a historical visit with no invented work.
  insert into public.garage_orders(vehicle,vin,planned_date,vehicle_group_code,source,created_by,deleted_at)
    values('Old app record',vin_b,'2026-11-25','VG01','manager',admin,now()-interval '1 day')
    returning id into prebaseline;
  insert into public.garage_sheet_orders(source_id,external_order_id,order_id,last_revision,last_order_version)
    values(source,gen_random_uuid(),prebaseline,1,1);
  a:=pg_temp.observation(3,vin_a,false,'ALFORT source row');
  b:=pg_temp.observation(4,vin_b,true,'Historical vehicle');
  c:=pg_temp.observation(5,'INVALID',false,'Invalid VIN');
  d:=pg_temp.observation(6,vin_c,false,'Other visit');
  perform pg_temp.capture(jsonb_build_array(a,b,c,d),'notes',0);
  snapshot:=public.garage_alfort_mirror();
  assert jsonb_array_length(snapshot->'rows')=4 and snapshot->'complete_read_at'='null';
  perform pg_temp.capture(jsonb_build_array(
    pg_temp.observation(3,vin_a,false,'ALFORT source row','2026-11-25',false),
    pg_temp.observation(4,vin_b,true,'Historical vehicle','2026-11-25',false),
    pg_temp.observation(5,'INVALID',false,'Invalid VIN','2026-11-25',false),
    pg_temp.observation(6,vin_c,false,'Other visit','2026-11-25',false)),'values',1);
  snapshot:=public.garage_alfort_mirror();
  assert snapshot#>>'{rows,0,raw,wrapping_note}'='Заметка G';
  assert snapshot#>>'{rows,0,order_id}'=order_a::text;
  assert snapshot#>>'{rows,1,state}'='completed';
  assert snapshot#>>'{rows,2,state}'='review';
  a:=jsonb_set(a,'{raw,date_display}','"25.11"');
  perform pg_temp.capture(jsonb_build_array(a,b,c,d),'complete',2);
  snapshot:=public.garage_alfort_mirror();
  assert snapshot#>>'{rows,0,raw,date_display}'='25.11';
  patient:=(snapshot#>>'{rows,0,id}')::uuid;
  perform pg_temp.capture(jsonb_build_array(pg_temp.observation(4,vin_b,true,'Historical vehicle','2026-11-25',false)),'values',3);
  assert (select jsonb_agg(row-'intake_id' order by row->>'row_number')
    from jsonb_array_elements(public.garage_alfort_mirror()->'rows') row)
    =(select jsonb_agg(row-'intake_id' order by row->>'row_number') from jsonb_array_elements(snapshot->'rows') row),
    'partial read must not replace the certified physical rows';
  perform pg_temp.capture(jsonb_build_array(jsonb_set(a,'{row_number}','4'),jsonb_set(b,'{row_number}','3'),c,d),'complete',4);
  snapshot:=public.garage_alfort_mirror();
  assert snapshot#>>'{rows,1,id}'=patient::text,'sort retains row identity';
  assert not jsonb_path_exists(snapshot,'$.rows[*] ? (@.state == "removed")');
  -- Another visit of the same VIN is still present while the original visit leaves.
  perform pg_temp.capture(jsonb_build_array(pg_temp.observation(4,vin_a,false,'Rescheduled', '2026-11-27'),jsonb_set(b,'{row_number}','3'),c),
    'complete',5);
  snapshot:=public.garage_alfort_mirror();
  assert exists(select from jsonb_array_elements(snapshot->'rows') x
    where x#>>'{raw,vin}'=vin_a and x->>'state'='review'),'known order cannot be reused under a different date';
  assert (select count(*)=1 from jsonb_array_elements(snapshot->'rows') r where r->>'state'='removed'),
    'only VIN C is absent globally, not VIN A';
  perform pg_temp.capture(jsonb_build_array(a,b,c,d),'complete',6);
  snapshot:=public.garage_alfort_mirror();
  assert not jsonb_path_exists(snapshot,'$.rows[*] ? (@.state == "removed")');
  perform pg_temp.capture(jsonb_build_array(a,b,c,jsonb_set(d,'{row_number}','7'),d),'complete',7);
  snapshot:=public.garage_alfort_mirror();
  assert jsonb_array_length(snapshot->'rows')=5,'duplicate physical rows are retained';
  assert (select count(*)=2 from jsonb_array_elements(snapshot->'rows') r
    where r->'issues' ? 'DUPLICATE_SOURCE_OBSERVATION');
  perform pg_temp.capture(jsonb_build_array(a,b,c,d),'complete',8);

  audit:=public.garage_alfort_cutover_audit(source);
  perform pg_temp.capture(jsonb_build_array(a,b,c,d),'complete',9);
  assert public.garage_alfort_cutover_audit(source)->>'fingerprint'=audit->>'fingerprint',
    'unchanged certified observations keep the cutover fingerprint';
  assert jsonb_array_length(audit->'archive_standard')>=1 and jsonb_array_length(audit->'archive_custom')>=1;
  assert exists(select from jsonb_array_elements(audit->'archive_standard') x
    where x->>'id'=old_order::text and x#>>'{impact,work_open}'='true');
  begin
    perform public.garage_apply_alfort_cutover(source,'stale fingerprint');
    raise exception 'stale audit was applied';
  exception when serialization_failure then null;
  end;
  perform public.garage_apply_alfort_cutover(source,audit->>'fingerprint');
  assert public.garage_alfort_mirror()->>'cutover_active'='true';
  assert not exists(select from jsonb_array_elements(public.garage_list_orders()) x where x->>'id'=old_order::text);
  assert exists(select from jsonb_array_elements(public.garage_list_orders()) x where x->>'id'=order_a::text);
  assert not exists(select from jsonb_array_elements(public.garage_custom_orders()) x where x->>'id'=custom_old::text);
  assert public.garage_custom_orders(custom_old)->>'id'=custom_old::text;
  assert exists(select from public.garage_order_tasks where id=active_task and assigned_to=mechanic);
  insert into garage_custom.orders(owner_id,vehicle,visit_date,status,payments,allocations)
    values(admin,'New custom',current_date,'open','[]','[]') returning id into custom_new;
  assert exists(select from jsonb_array_elements(public.garage_custom_orders()) x where x->>'id'=custom_new::text);

  perform set_config('request.jwt.claim.sub',mechanic::text,true);
  versions:=public.garage_list_orders();
  assert not exists(select from jsonb_array_elements(versions) x where x->>'id'=old_order::text);
  assert exists(select from jsonb_array_elements(versions) x where x->>'alfort_sheet_history'='true'
    and x->>'vehicle'='Historical vehicle' and x->'tasks'='[]'::jsonb and x->>'colour'='Синий'
    and x#>>'{alfort_source,wrapping}'='W01' and x->>'alfort_source_ambiguous'='false');
  assert versions::text not like '%750 BYN%';
  begin
    perform public.garage_alfort_mirror();
    raise exception 'mechanic read the raw mirror';
  exception when insufficient_privilege then null;
  end;
  perform set_config('request.jwt.claim.sub',admin::text,true);

  -- Replacing VIN A neither relinks to the old order nor leaves it active.
  perform pg_temp.capture(jsonb_build_array(pg_temp.observation(3,'TEST0000000000004',false,'Replacement'),b,c,d),'complete',10);
  snapshot:=public.garage_alfort_mirror();
  assert (select count(*)=1 from jsonb_array_elements(snapshot->'rows') r
    where r->>'state'='removed' and r#>>'{raw,vin}'=vin_a and r#>>'{order_snapshot,vehicle}'='ALFORT verified');
  assert not exists(select from jsonb_array_elements(public.garage_list_orders()) x where x->>'id'=order_a::text);
  perform pg_temp.capture(jsonb_build_array(a,b,c,d),'complete',11);
  assert exists(select from jsonb_array_elements(public.garage_list_orders()) x where x->>'id'=order_a::text);

  -- Application deletion retains the source and order evidence before cascade.
  perform public.garage_permanently_delete_order(order_a,false,(select version from public.garage_orders where id=order_a),gen_random_uuid());
  snapshot:=public.garage_alfort_mirror();
  assert (select count(*)=1 from jsonb_array_elements(snapshot->'rows') r
    where r->>'state'='removed' and r->>'removal_reason'='order_deleted'
      and r#>>'{order_snapshot,vehicle}'='ALFORT verified');
  assert not exists(select from public.garage_orders where id=order_a);
  perform pg_temp.capture(jsonb_build_array(jsonb_set(a,'{row_number}','7'),b,c,d),'complete',12);
  snapshot:=public.garage_alfort_mirror();
  assert (select count(*)=1 from jsonb_array_elements(snapshot->'rows') r
    where r#>>'{raw,vin}'=vin_a and r->>'state'='removed' and r->>'row_number'='3');
  perform public.garage_rollback_alfort_cutover(source);
  assert exists(select from jsonb_array_elements(public.garage_list_orders()) x where x->>'id'=old_order::text);
  assert exists(select from jsonb_array_elements(public.garage_custom_orders()) x where x->>'id'=custom_old::text);
  assert exists(select from jsonb_array_elements(public.garage_custom_orders()) x where x->>'id'=custom_new::text);
end $$;

-- Two actual visits of one car. Reuse the registered test source without the prior scenario's history.
rollback to savepoint fresh_source;
do $$
declare
  source constant uuid:='af000000-0000-4000-8000-000000000001';
  car constant text:='TEST0000000000099';
  first_order uuid:=gen_random_uuid(); second_order uuid:=gen_random_uuid();
  first_visit jsonb; second_visit jsonb; expected jsonb; snapshot jsonb; visible jsonb;
begin
  insert into public.garage_orders(id,vehicle,vin,planned_date,vehicle_group_code,source,created_by) values
    (first_order,'Repeat car',car,'2026-11-25','VG01','manager',auth.uid()),
    (second_order,'Repeat car',car,'2026-11-27','VG01','manager',auth.uid());
  insert into public.garage_sheet_orders(source_id,external_order_id,order_id,last_revision,last_order_version) values
    (source,gen_random_uuid(),first_order,1,1),(source,gen_random_uuid(),second_order,1,1);
  first_visit:=jsonb_set(pg_temp.observation(3,car,false,'Repeat car','2026-11-25'),'{raw,notes}','"First note"');
  second_visit:=jsonb_set(pg_temp.observation(4,car,false,'Repeat car','2026-11-27'),'{raw,notes}','"Second note"');
  expected:=jsonb_build_array(
    jsonb_build_object('order_id',first_order,'raw',first_visit->'raw'),
    jsonb_build_object('order_id',second_order,'raw',second_visit->'raw'));
  perform pg_temp.capture(jsonb_build_array(first_visit,second_visit),'complete',0);
  assert public.garage_alfort_mirror()->'rows' @> expected, 'each date binds its own order and note';
  perform public.garage_apply_alfort_cutover(source,public.garage_alfort_cutover_audit(source)->>'fingerprint');

  -- The second visit now occupies the first visit's former row.
  second_visit:=jsonb_set(second_visit,'{row_number}','3');
  first_visit:=jsonb_set(first_visit,'{row_number}','4');
  perform pg_temp.capture(jsonb_build_array(second_visit,first_visit),'complete',1);
  snapshot:=public.garage_alfort_mirror();
  assert snapshot->'rows' @> expected and snapshot#>>'{rows,0,order_id}'=second_order::text,
    'sorting changes position only';

  perform pg_temp.capture(jsonb_build_array(second_visit #- '{raw,wrapping_note}' #- '{raw,tint_note}'),'values',2);
  assert public.garage_alfort_mirror()->'rows' @> expected, 'a values-only read preserves both dates and notes';
  perform pg_temp.capture(jsonb_build_array(second_visit),'notes',2);
  assert exists(select from public.garage_manager_intake where order_id=first_order and source_missing),
    'the partial intake did not see the first visit';
  assert public.garage_alfort_mirror()->'rows' @> expected
    and public.garage_alfort_mirror()->'complete_read_at'=snapshot->'complete_read_at',
    'a notes-only read cannot replace the last complete mirror';

  perform pg_temp.capture(jsonb_build_array(second_visit),'complete',3);
  snapshot:=public.garage_alfort_mirror();
  assert jsonb_array_length(snapshot->'rows')=1 and snapshot->'rows' @> jsonb_build_array(expected->1),
    'a complete read hides the absent visit without archiving a VIN that is still present';
  visible:=public.garage_list_orders();
  assert not exists(select from jsonb_array_elements(visible) o where o->>'id'=first_order::text)
    and exists(select from jsonb_array_elements(visible) o where o->>'id'=second_order::text);
  assert (select count(*)=2 from public.garage_orders where id in (first_order,second_order)
    and status='published' and deleted_at is null), 'neither order was cancelled or deleted';

  perform pg_temp.capture(jsonb_build_array(second_visit,pg_temp.observation(4,car,false,'Repeat car','2026-11-28')),'complete',4);
  snapshot:=public.garage_alfort_mirror();
  assert snapshot#>>'{rows,0,order_id}'=second_order::text
    and snapshot#>>'{rows,1,state}'='review' and snapshot#>'{rows,1,order_id}'='null'::jsonb
    and snapshot#>'{rows,1,issues}' ? 'SOURCE_IDENTITY_CHANGED', 'a replacement date needs review';
  perform pg_temp.capture(jsonb_build_array(second_visit,first_visit),'complete',5);
  snapshot:=public.garage_alfort_mirror();
  assert jsonb_array_length(snapshot->'rows')=2 and snapshot->'rows' @> expected,
    'the returning date restores the original binding';
  assert exists(select from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=first_order::text);
end $$;
rollback;
