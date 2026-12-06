\set ON_ERROR_STOP on
-- Run on an isolated PostgreSQL database after all migrations and the auth shim.
-- Every input is synthetic. The final rollback removes the fixtures and functions.
begin;

create function public.alfort_test_assert(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'ALFORT assertion failed: %',label; end if;
  raise notice 'PASS: %',label;
end $$;

create function public.alfort_test_reject(statement text, expected text, label text) returns void language plpgsql as $$
declare failure text;
begin
  begin
    execute statement;
  exception when others then
    failure:=sqlstate;
  end;
  perform public.alfort_test_assert(failure=expected,label);
end $$;

create function public.alfort_test_order(p_vin text) returns jsonb language sql as $$
  select jsonb_build_object('vehicle','Synthetic model','vin',p_vin,'colour','Synthetic blue','vehicle_group_code','VG02',
    'planned_date','2026-12-10','due_date',null,'priority','normal','manager_label','Synthetic reference','instructions','')
$$;

create function public.alfort_test_row(p_row int,p_vin text,p_checkbox text,p_location text,p_handover text,p_notes text,p_date text default '10.12.2026') returns jsonb language sql as $$
  select jsonb_build_object('row_number',p_row,'source_key',case when p_vin<>'' and p_date<>''
      then '2026-12-10|'||p_vin end,
    'raw',jsonb_build_object('profile','alfort_v1','date',p_date,'day','#REF!','manager_label','Synthetic reference',
      'vehicle','Synthetic model','vin',p_vin,'colour','Synthetic blue','wrapping','W09','tint','','completion',p_checkbox,
      'location',p_location,'handover',p_handover,'notes',p_notes),
    'suggested_order',public.alfort_test_order(p_vin),
    'suggested_tasks','[{"task_key":"W09","work_code":"W09","options":{},"instructions":""}]'::jsonb,
    'issues','[]'::jsonb)
$$;

create function public.alfort_test_note(p_row jsonb,p_wrapping text default '',p_tint text default '') returns jsonb language sql as $$
  select jsonb_set(p_row,'{raw}',(p_row->'raw')||jsonb_build_object('wrapping_note',p_wrapping,'tint_note',p_tint))
$$;

create function public.alfort_test_payload(p_vin text) returns jsonb language sql as $$
  select jsonb_build_object('schema_version',1,'spreadsheet_id','synthetic-alfort-tab','submission_id',gen_random_uuid(),
    'external_order_id',gen_random_uuid(),'revision',1,'expected_order_version',null,'action','submit',
    'order',public.alfort_test_order(p_vin),'tasks',jsonb_build_array(
      jsonb_build_object('external_task_id',gen_random_uuid(),'work_code','W09','options','{}'::jsonb,'instructions','')))
$$;

create function public.alfort_test_pending(p_vin text,p_payload jsonb) returns jsonb language sql as $$
  select jsonb_build_object('schema_version',1,'entries',jsonb_build_object(
    '2026-12-10|'||p_vin,jsonb_build_object('external_order_id',p_payload->>'external_order_id','origin','request',
      'pending',jsonb_build_object('profile','alfort_v1','payload',p_payload)),
    '2026-12-10|TEST0000000000999',jsonb_build_object('origin','completed'),
    '2026-12-10|TEST0000000000333',jsonb_build_object('origin','completed')))
$$;

select gen_random_uuid() as alfort_owner,gen_random_uuid() as alfort_worker,gen_random_uuid() as alfort_other,
  gen_random_uuid() as alfort_source,gen_random_uuid() as legacy_source,gen_random_uuid() as legacy_lease \gset
insert into auth.users(id,email,raw_user_meta_data) values
  (:'alfort_owner','alfort-synthetic-owner@example.invalid','{"name":"Synthetic Owner"}'),
  (:'alfort_worker','alfort-synthetic-worker@example.invalid','{"name":"Synthetic Worker"}'),
  (:'alfort_other','alfort-synthetic-other@example.invalid','{"name":"Synthetic Worker 2"}');
update public.profiles set role='admin',active=true where id=:'alfort_owner';
update public.profiles set role='mechanic',active=true where id in (:'alfort_worker',:'alfort_other');

insert into public.garage_sheet_sources(id,spreadsheet_id,name,owner_id,secret_hash) values
  (:'alfort_source','synthetic-alfort-tab','Synthetic ALFORT',:'alfort_owner',public.garage_sheet_hash(repeat('t',40))),
  (:'legacy_source','synthetic-legacy-tab','Synthetic legacy',:'alfort_owner',public.garage_sheet_hash(repeat('u',40)));
insert into public.garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id,state,lease_token,lease_expires_at) values
  (:'alfort_source','1349432906',gen_random_uuid(),
    '{"schema_version":1,"entries":{"2026-12-10|TEST0000000000333":{"origin":"completed"}}}',null,null),
  (:'legacy_source','12345',gen_random_uuid(),'{}',:'legacy_lease',clock_timestamp()+interval '5 minutes');

set local role service_role;
select public.garage_acquire_sheet_reader(:'alfort_source',repeat('t',40),'synthetic-alfort-tab','1349432906')->>'lease_token' as alfort_lease \gset
select public.alfort_test_reject(format('select public.garage_sheet_feedback(%L,%L,1)',:'alfort_source',:'alfort_lease'),'22023',
  'ALFORT disables old feedback before its first capture');
select public.alfort_test_reject(format('select public.garage_sync_manager_comments(%L,%L,1,''[]'')',:'alfort_source',:'alfort_lease'),'22023',
  'ALFORT disables the old column J comment channel');
select public.alfort_test_assert(public.garage_sheet_feedback(:'legacy_source',:'legacy_lease',1)->'rows'='[]'::jsonb,
  'Legacy feedback remains callable');
select public.alfort_test_reject(format('select public.garage_capture_manager_rows(%L,%L,1,%L)',
  :'alfort_source',:'alfort_lease',jsonb_build_array(jsonb_set(
    public.alfort_test_row(3,'TEST0000000000111','FALSE','','',''),'{raw}','{"notes":"Legacy J"}'))),'P0001',
  'ALFORT refuses a legacy raw layout');
select public.alfort_test_row(3,'TEST0000000000111','FALSE','Альфорт','Ожидается после обеда',
  'Подготовка 1/2; этап 2; за работу 85 при выдаче; Оплата; 1200; gotówką; бонус €25') as ready,
  public.alfort_test_row(4,'TEST0000000000222','TRUE','','10.12.2026','Синтетическая история') as history,
  public.alfort_test_row(5,'','TRUE','','','История без VIN') as incomplete,
  public.alfort_test_row(6,'TEST0000000000333','FALSE','','','Прежняя обработанная строка') as prior_history \gset
select public.alfort_test_note(:'ready',
  'Антиманикюр; Ант.Маник; ЗМ в подарок; зона маникюра в подарок; антиманик подарок; Резервный код «щит»; 120; Капот 40×60 см; Плёнка на порогах',
  E'До сверки с каталогом · 10.12.2026\nБоковые стёкла 35%; Задняя полусфера до люка 15 проц.; Оплата 425 BYN') as ready_noted,
  public.alfort_test_note(:'history','Двери') as history_noted,
  clock_timestamp() as notes_time \gset
select public.alfort_test_reject(format('select public.garage_capture_alfort_notes(%L,%L,1,%L,%L)',
  :'alfort_source',:'alfort_lease',jsonb_build_array(:'ready'::jsonb),:'notes_time'),'P0001',
  'The note protocol requires both strings, including explicit empty notes');
select public.alfort_test_reject(format('select public.garage_capture_alfort_notes(%L,%L,1,%L,%L)',
  :'alfort_source',:'alfort_lease',jsonb_build_array(:'ready_noted'::jsonb,jsonb_set(:'ready_noted'::jsonb,'{row_number}','"003"')),:'notes_time'),
  'P0001','Numeric and zero-padded row positions collide');
select public.alfort_test_reject(format('select public.garage_capture_alfort_notes(%L,%L,1,%L,%L)',
  :'alfort_source',:'alfort_lease','[]',:'notes_time'::timestamptz+interval '1 day'),'22023',
  'A future read cannot prevent later genuine notes from being captured');
select public.alfort_test_reject(format('select public.garage_capture_alfort_notes(%L,%L,1,%L,%L)',
  :'legacy_source',:'legacy_lease','[]',:'notes_time'),'22023','Legacy feed cannot use the ALFORT note protocol');
select public.garage_capture_alfort_notes(:'alfort_source',:'alfort_lease',1,jsonb_build_array(
  :'ready_noted'::jsonb,:'history_noted'::jsonb,public.alfort_test_note(:'incomplete'),public.alfort_test_note(:'prior_history')),
  :'notes_time') as captured \gset
select public.alfort_test_reject(format('select public.garage_capture_alfort_notes(%L,%L,1,%L,%L)',
  :'alfort_source',:'alfort_lease','[]',:'notes_time'::timestamptz-interval '1 second'),'40001',
  'An older read cannot clear note evidence or mark captured rows missing');
select public.alfort_test_assert(:'captured'::jsonb->'alfort_historical_rows' @> '[4,5,6]',
  'Current TRUE, incomplete TRUE and previously processed history are all reserved');

select public.alfort_test_payload('TEST0000000000111') as payload \gset
select public.alfort_test_assert(public.garage_ingest_sheet(:'alfort_source',repeat('t',40),:'payload')->>'status'='conflict',
  'Bare webhook payload cannot bypass the ALFORT reader');
select public.garage_checkpoint_sheet_pull(:'alfort_source',:'alfort_lease',1,
  public.alfort_test_pending('TEST0000000000111',:'payload'))->>'version' as alfort_version \gset
select public.garage_ingest_sheet(:'alfort_source',repeat('t',40),:'payload') as receipt \gset
select public.alfort_test_assert(:'receipt'::jsonb->>'status'='accepted','Confirmed ALFORT reader delivery creates one app order');
select public.alfort_test_assert(public.garage_ingest_sheet(:'alfort_source',repeat('t',40),:'payload')=:'receipt'::jsonb,
  'Exact retry returns the unchanged ALFORT receipt');

reset role;
select public.alfort_test_assert(
  not has_function_privilege('authenticated','garage_board.ingest_sheet_before_alfort(uuid,text,jsonb)','execute')
  and not has_function_privilege('authenticated','garage_board.garage_sheet_feedback(uuid,uuid,integer)','execute')
  and not has_function_privilege('authenticated','garage_board.garage_list_orders()','execute')
  and not has_function_privilege('authenticated','garage_board.alfort_operational_source(jsonb)','execute')
  and not has_function_privilege('authenticated','public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz)','execute')
  and not has_function_privilege('anon','public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz)','execute'),
  'Browser can access source projections only through the authorized public RPC');
select order_id as order_id from public.garage_sheet_orders where source_id=:'alfort_source' \gset
select id as order_task from public.garage_order_tasks where work_code='W09' and order_id=:'order_id' \gset
savepoint second_admin;
update public.profiles set role='admin' where id=:'alfort_other';
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_other',true) as claim \gset
select public.alfort_test_assert(not exists(select from jsonb_array_elements(public.garage_list_orders()) o
  where o->>'id'=:'order_id' and o#>>'{alfort_source,tint_note}' like '%425 BYN%'),
  'Another admin does not own this source and cannot read its private snapshot');
rollback to second_admin;
-- Simulate instructions already present from a previous integration or editor.
update public.garage_orders set instructions='Доводка; Оплата 70 р',manager_comment='EUR 81'
  where id=:'order_id';
update public.garage_order_tasks set instructions='Синтетическое действие; 650'
  where id=:'order_task';
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_owner',true) as claim \gset
select public.alfort_test_assert((select count(*)=3 from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'status'='history' and i->>'order_id' is null),'Owner history contains only private unlinked rows');
select (o->'alfort_source') as owner_raw from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=:'order_id' \gset
select public.alfort_test_assert(:'owner_raw'::jsonb=:'ready_noted'::jsonb->'raw','Owner gets the complete A:L row and both exact cell notes');
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'status'='history' and i#>>'{original,wrapping_note}'='Двери' and i#>>'{latest,wrapping_note}'='Двери'),
  'Historical cell notes are visible to the source owner without a linked visit');
select public.garage_create_order('Synthetic private visit','VG02','owner',
  jsonb_build_array(jsonb_build_object('work_code','W09','assigned_to',:'alfort_other')),gen_random_uuid())->>'order_id' as private_id \gset

select set_config('request.jwt.claim.sub',:'alfort_worker',true) as claim \gset
select public.alfort_test_assert(
  not exists(select from public.garage_manager_intake)
  and not exists(select from public.garage_sheet_submissions)
  and not exists(select from public.garage_task_financials where task_id=:'order_task')
  and not exists(select from public.garage_orders where id=:'order_id')
  and not exists(select from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=:'private_id'),
  'Mechanic cannot query source snapshots, financials or another mechanic’s private visit');
select public.alfort_test_reject('select public.garage_manager_intakes()','42501','Mechanic cannot call Owner intake history RPC');
select o as mechanic_order from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=:'order_id' \gset
select public.alfort_test_assert(:'mechanic_order'::jsonb#>>'{alfort_source,handover}'='Ожидается после обеда'
  and :'mechanic_order'::jsonb#>>'{alfort_source,location}'='Альфорт'
  and :'mechanic_order'::jsonb#>>'{alfort_source,completion}'='FALSE'
  and :'mechanic_order'::jsonb#>>'{alfort_source,notes}' like 'Подготовка 1/2%этап 2%'
  and :'mechanic_order'::text not like all(array['%85 при выдаче%','%Оплата%','%1200%','%gotówką%','%€25%','%EUR 81%','%650%','%70 р%'])
  and :'mechanic_order'::text like '%Скрыто%',
  'Mechanic sees original operating fields and safe portions with commercial clauses masked');
select public.alfort_test_assert(:'mechanic_order'::jsonb#>>'{alfort_source,wrapping_note}'=
  E'Антиманикюр\nАнт.Маник\nЗМ в подарок\nзона маникюра в подарок\nантиманик подарок\nСкрыто\nСкрыто\nКапот 40×60 см\nПлёнка на порогах'
  and :'mechanic_order'::jsonb#>>'{alfort_source,tint_note}'=
  E'До сверки с каталогом · 10.12.2026\nБоковые стёкла 35%\nЗадняя полусфера до люка 15 проц.\nСкрыто',
  'Mechanic sees operational fragments, date, abbreviation, size and gift context with ambiguous or financial clauses hidden');
select public.garage_check_work(:'order_task',gen_random_uuid()) as checked_work \gset
reset role;

select public.garage_sheet_hash(jsonb_build_array(to_jsonb(o),to_jsonb(t),to_jsonb(f))::text) as work_before
  from public.garage_orders o join public.garage_order_tasks t on t.order_id=o.id and t.work_code='W09'
  left join public.garage_task_financials f on f.task_id=t.id where o.id=:'order_id' \gset
select count(*) as payroll_before from garage_payroll.revisions \gset

set local role service_role;
select public.alfort_test_row(20,'TEST0000000000111','TRUE','Виталик','12.12.2026','Механический этап 50%') as changed,
  public.alfort_test_row(21,'TEST0000000000222','FALSE','','','Переоткрытая строка') as reopened,
  public.alfort_test_row(22,'TEST0000000000444','FALSE','','','Уточнили VIN') as corrected \gset
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  :'corrected'::jsonb,:'reopened'::jsonb,:'changed'::jsonb)) as refreshed \gset
select public.alfort_test_assert(:'refreshed'::jsonb->'alfort_historical_rows' @> '[21,22]',
  'Changed I and repaired missing VIN cannot reopen historical rows');
select public.alfort_test_payload('TEST0000000000222') as history_payload \gset
select public.garage_checkpoint_sheet_pull(:'alfort_source',:'alfort_lease',:'alfort_version',
  public.alfort_test_pending('TEST0000000000222',:'history_payload'))->>'version' as alfort_version \gset
select public.alfort_test_assert(public.garage_ingest_sheet(:'alfort_source',repeat('t',40),:'history_payload')->>'status'='conflict',
  'Historical row stays blocked even with an exact pending reader snapshot');
select public.alfort_test_row(23,'TEST0000000000555','FALSE','Альфорт','','First duplicate') as duplicate_one,
  public.alfort_test_row(24,'TEST0000000000555','FALSE','Виталик','','Second duplicate') as duplicate_two,
  jsonb_set(public.alfort_test_row(26,'TEST0000000000222','FALSE','','','A distinct visit','11.12.2026'),
    '{source_key}','"2026-12-11|TEST0000000000222"') as next_visit \gset
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  :'duplicate_one'::jsonb,:'changed'::jsonb,:'duplicate_two'::jsonb,:'next_visit'::jsonb,
  jsonb_set(:'changed'::jsonb,'{row_number}','25'))) as duplicated \gset
select public.alfort_test_payload('TEST0000000000555') as duplicate_payload \gset
select public.garage_checkpoint_sheet_pull(:'alfort_source',:'alfort_lease',:'alfort_version',
  public.alfort_test_pending('TEST0000000000555',:'duplicate_payload'))->>'version' as alfort_version \gset
select public.alfort_test_assert(public.garage_ingest_sheet(:'alfort_source',repeat('t',40),:'duplicate_payload')->>'status'='conflict',
  'Duplicate source identity is quarantined server-side even with exact checkpoints');

reset role;
select id,version from public.garage_manager_intake where source_id=:'alfort_source' and alfort_history
  and original_source_key like '%0222' \gset historical_
select id,version from public.garage_manager_intake where source_id=:'alfort_source'
  and original_source_key like '%0555' \gset duplicate_
select public.alfort_test_assert((select count(*)=:'payroll_before' from garage_payroll.revisions)
  and (select public.garage_sheet_hash(jsonb_build_array(to_jsonb(o),to_jsonb(t),to_jsonb(f))::text)=:'work_before'
  from public.garage_orders o join public.garage_order_tasks t on t.order_id=o.id and t.work_code='W09'
  left join public.garage_task_financials f on f.task_id=t.id where o.id=:'order_id'),
  'Reordering, I/J/K/L edits, historical rows and duplicates preserve app work, price and payouts');

set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_owner',true) as claim \gset
select public.alfort_test_reject(format('select public.garage_publish_manager_intake(%L,%L,%L,%L,gen_random_uuid())',
  :'historical_id',:'historical_version',public.alfort_test_order('TEST0000000000222'),'[{"work_code":"W09"}]'),'40001',
  'Owner cannot manually publish a historical row after reopening');
select public.alfort_test_reject(format('select public.garage_publish_manager_intake(%L,%L,%L,%L,gen_random_uuid())',
  :'duplicate_id',:'duplicate_version',public.alfort_test_order('TEST0000000000555'),'[{"work_code":"W09"}]'),'P0001',
  'Owner cannot publish an ambiguous duplicate');
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'id'=:'duplicate_id' and jsonb_array_length(i->'observations')=2),
  'Owner can reconcile both duplicate source occurrences');
select id,version from public.garage_manager_intake where source_id=:'alfort_source'
  and original_source_key='2026-12-11|TEST0000000000222' \gset next_
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'id'=:'next_id' and i->>'status'='identity_review'),
  'Changed date replacing a missing historical VIN needs reconciliation');
select public.alfort_test_reject(format('select public.garage_publish_manager_intake(%L,%L,%L,%L,gen_random_uuid())',
  :'next_id',:'next_version',public.alfort_test_order('TEST0000000000222')||'{"planned_date":"2026-12-11"}',
  '[{"work_code":"W09"}]'),'40001','Manual publication cannot revive history through a changed date');
reset role;
set local role service_role;
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  :'duplicate_one'::jsonb,:'changed'::jsonb,:'duplicate_two'::jsonb,:'next_visit'::jsonb,:'reopened'::jsonb,
  jsonb_set(:'changed'::jsonb,'{row_number}','25'))) as reconciled \gset
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_owner',true) as claim \gset
select version as next_version from public.garage_manager_intake where id=:'next_id' \gset
select public.alfort_test_reject(format('select public.garage_publish_manager_intake(%L,%L,%L,%L,gen_random_uuid())',
  :'next_id',:'next_version',public.alfort_test_order('TEST0000000000999'),'[{"work_code":"W09"}]'),
  '40001','An edited identity cannot retarget a legacy completed key absent from intake history');
select public.garage_publish_manager_intake(:'next_id',:'next_version',
  public.alfort_test_order('TEST0000000000222')||'{"planned_date":"2026-12-11"}',
  '[{"work_code":"W09"}]',gen_random_uuid())->>'order_id' as next_order \gset
select set_config('request.jwt.claim.sub',:'alfort_worker',true) as claim \gset
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=:'next_order'
  and o#>>'{alfort_source,notes}'='A distinct visit'),
  'The same VIN on a distinct complete date can publish and use the mechanic projection');
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=:'order_id'
  and o->>'status'='published' and o->>'alfort_source_ambiguous'='true'
  and o#>>'{alfort_source,completion}'='TRUE' and o#>>'{alfort_source,location}'='Виталик'
  and o#>>'{alfort_source,handover}'='12.12.2026'
  and o#>>'{alfort_source,wrapping_note}' like '%ЗМ в подарок%'),
  'Linked duplicate keeps the last unique A:L without treating I as app closure');

reset role;
set local role service_role;
select public.garage_capture_alfort_notes(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  public.alfort_test_note(:'next_visit'),public.alfort_test_note(:'reopened','Фары'),
  public.alfort_test_note(:'changed'),public.alfort_test_note(:'duplicate_one','Бампер'),
  public.alfort_test_note(:'duplicate_two','Капот')),clock_timestamp()) as cleared \gset
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  jsonb_set(:'duplicate_two','{row_number}','23'),jsonb_set(:'duplicate_one','{row_number}','24'),
  :'next_visit'::jsonb,:'reopened'::jsonb,:'changed'::jsonb)) as resorted \gset
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_owner',true) as claim \gset
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'id'=:'duplicate_id' and i#>>'{observations,0,raw,wrapping_note}'='Капот'
    and i#>>'{observations,1,raw,wrapping_note}'='Бампер'),
  'After a value-only sort, note evidence follows exact observations rather than physical row numbers');
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'order_id'=:'order_id' and i#>>'{original,wrapping_note}' like '%ЗМ в подарок%'
    and i#>>'{latest,wrapping_note}'='' and i#>>'{latest,tint_note}'=''),
  'Owner retains the original note evidence after an explicit clear and a value-only read');
select set_config('request.jwt.claim.sub',:'alfort_worker',true) as claim \gset
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_list_orders()) o where o->>'id'=:'order_id'
  and o#>>'{alfort_source,wrapping_note}'='' and o#>>'{alfort_source,tint_note}'=''),
  'Explicit blanks clear the notes of the confirmed visit');
reset role;
select public.alfort_test_assert((select count(*)=:'payroll_before' from garage_payroll.revisions)
  and (select public.garage_sheet_hash(jsonb_build_array(to_jsonb(o),to_jsonb(t),to_jsonb(f))::text)=:'work_before'
  from public.garage_orders o join public.garage_order_tasks t on t.order_id=o.id and t.work_code='W09'
  left join public.garage_task_financials f on f.task_id=t.id where o.id=:'order_id'),
  'Capturing, clearing and reordering notes leaves the visit, work, price and payouts intact');

select public.alfort_test_row(31,'','FALSE','','','Удалённый пример без VIN') as removed_raw,
  jsonb_set(:'duplicate_one','{row_number}','24') as identical_duplicate \gset
insert into garage_board.removed_source_keys(source_id,key_hash) values
  (:'alfort_source',public.garage_sheet_hash('observation:'||public.garage_sheet_hash((:'removed_raw'::jsonb->'raw')::text)));

set local role service_role;
select public.garage_capture_alfort_notes(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  public.alfort_test_note(:'changed'),public.alfort_test_note(:'duplicate_one','Бампер'),
  public.alfort_test_note(:'identical_duplicate','Капот'),public.alfort_test_note(:'removed_raw','Крыша')),clock_timestamp()) as filtered \gset
select public.alfort_test_assert(:'filtered'::jsonb->'owner_managed_rows' @> '[31]',
  'Cell notes cannot bypass an existing value-only removal marker');
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  :'changed'::jsonb,:'duplicate_one'::jsonb,:'identical_duplicate'::jsonb)) as legacy_duplicates \gset
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_owner',true) as claim \gset
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_manager_intakes()) i
  where i->>'id'=:'duplicate_id' and i#>'{observations,0,raw,wrapping_note}' is null
    and i#>'{observations,1,raw,wrapping_note}' is null
    and i#>>'{last_noted_observations,0,raw,wrapping_note}'='Бампер'
    and i#>>'{last_noted_observations,1,raw,wrapping_note}'='Капот'),
  'Notes from indistinguishable duplicate values stay available without assigning them by stale row positions');

reset role;
set local role service_role;
select public.garage_capture_alfort_notes(:'alfort_source',:'alfort_lease',:'alfort_version',
  jsonb_build_array(public.alfort_test_note(:'changed','Зона маникюра в подарок')),clock_timestamp()) as one \gset
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',
  jsonb_build_array(jsonb_set(:'changed','{raw,wrapping}','"Крыша"'))) as different_scope \gset
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_worker',true) as claim \gset
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_list_orders()) o
  where o->>'id'=:'order_id' and o#>'{alfort_source,wrapping_note}' is null),
  'A value-only scope edit cannot transfer an older gift to different work');
reset role;
set local role service_role;
select public.garage_capture_alfort_notes(:'alfort_source',:'alfort_lease',:'alfort_version',jsonb_build_array(
  public.alfort_test_note(:'changed','Зона маникюра в подарок'),
  public.alfort_test_note(jsonb_set(:'changed','{row_number}','26'))),clock_timestamp()) as two \gset
select public.garage_capture_manager_rows(:'alfort_source',:'alfort_lease',:'alfort_version',
  jsonb_build_array(:'changed'::jsonb)) as one_again \gset
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub',:'alfort_worker',true) as claim \gset
select public.alfort_test_assert(exists(select from jsonb_array_elements(public.garage_list_orders()) o
  where o->>'id'=:'order_id' and o#>'{alfort_source,wrapping_note}' is null),
  'A collapsed duplicate cannot inherit an uncertain gift');

rollback;
