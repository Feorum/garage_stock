\set ON_ERROR_STOP on
-- Run only on a disposable migrated database. HTTP and Vault are local mocks.
begin;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema net;
create table net.requests(url text,body jsonb,timeout_milliseconds integer);
create function net.http_post(url text,body jsonb,timeout_milliseconds integer) returns bigint language sql as $$
  insert into net.requests values(url,body,timeout_milliseconds) returning 1::bigint
$$;
create schema vault;
create table vault.decrypted_secrets(id uuid default gen_random_uuid(),decrypted_secret text);
create function vault.create_secret(secret text,name text,description text) returns uuid language sql as $$
  insert into vault.decrypted_secrets(decrypted_secret) values(secret) returning id
$$;
create function public.alfort_direct_test(ok boolean,label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Direct ALFORT: %',label; end if;
  raise notice 'PASS: %',label;
end $$;

select garage_board.alfort_direct_admin('setup',jsonb_build_object('book','1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U',
  'probe_book','synthetic-test-book','service_email','garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com',
  'owner_email','owner@example.invalid'));
select public.alfort_direct_test((select count(*)=1 and bool_and(
  url='https://cjcevfdhzaemxqhhxtrt.supabase.co/functions/v1/alfort-direct'
  and jsonb_typeof(body->'ticket')='string' and (body-'ticket')='{}') from net.requests),'Fixed endpoint with a one-use ticket only');
select body->>'ticket' as ticket from net.requests \gset
truncate net.requests;
set local role service_role;
select public.garage_alfort_direct('claim',:'ticket','{}') as task \gset
select :'task'::jsonb->>'worker' as worker \gset
select public.alfort_direct_test(:'task'::jsonb->>'kind'='provision' and :'worker'<>:'ticket','Provision uses a distinct worker token');
select public.alfort_direct_test(public.garage_alfort_direct('claim',:'ticket','{}') is null
  and public.garage_alfort_direct('credential',:'ticket','{}')='false','Ticket replay and token crossover fail closed');
select public.alfort_direct_test(public.garage_alfort_direct('provision',:'worker',jsonb_build_object(
  'private_key',E'-----BEGIN PRIVATE KEY-----\n'||repeat('k',1100)||E'\n-----END PRIVATE KEY-----\n',
  'certificate',E'-----BEGIN CERTIFICATE-----\n'||repeat('c',700)||E'\n-----END CERTIFICATE-----\n'))='true',
  'Provision accepts exact Edge PEM including its terminal newline');
select public.alfort_direct_test(public.garage_alfort_direct('finish',:'worker','{"ok":true,"updated":0,"code":"direct_ok"}')='true',
  'Provision finishes with no writer enabled');
reset role;
select public.alfort_direct_test(garage_board.alfort_direct_admin('status')->>'certificate' like '-----BEGIN CERTIFICATE-----%'
  and not has_function_privilege('authenticated','public.garage_alfort_direct(text,uuid,jsonb)','execute')
  and not has_function_privilege('service_role','garage_board.alfort_direct_admin(text,jsonb)','execute')
  and not has_table_privilege('service_role','garage_board.alfort_direct_config','select'),'Admin status and worker ACLs are separate');
select garage_board.alfort_direct_admin('probe');
select body->>'ticket' as ticket from net.requests \gset
truncate net.requests;
set local role service_role;
select public.garage_alfort_direct('claim',:'ticket','{}') as task \gset
select :'task'::jsonb->>'worker' as worker \gset
select public.alfort_direct_test(:'task'::jsonb->>'book'='synthetic-test-book'
  and :'task'::jsonb->>'kind'='probe' and :'task'::jsonb->>'gid'='1349432906'
  and public.garage_alfort_direct('credential',:'worker','{}')->>'private_key' like '-----BEGIN PRIVATE KEY-----%',
  'Probe uses only the separately pinned synthetic workbook without a registered source');
select public.alfort_direct_test(public.garage_alfort_direct('prepare',:'worker','{"rows":[]}')='false','Probe cannot plan real orders');
select public.garage_alfort_direct('finish',:'worker','{"ok":true,"updated":1,"code":"direct_ok"}');
reset role;

select gen_random_uuid() as owner_id,gen_random_uuid() as mechanic_id,gen_random_uuid() as source_id,
  gen_random_uuid() as nonce \gset
insert into auth.users(id,email,raw_user_meta_data) values
  (:'owner_id','direct-alfort-owner@example.invalid','{"name":"Платон Direct"}'),
  (:'mechanic_id','direct-alfort-mechanic@example.invalid','{"name":"Мирон Direct"}');
update public.profiles set role='admin',active=true where id=:'owner_id';
update public.profiles set role='mechanic',active=true where id=:'mechanic_id';
insert into public.garage_sheet_sources(id,spreadsheet_id,name,owner_id,secret_hash)
  values(:'source_id','1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U','Synthetic direct',:'owner_id',public.garage_sheet_hash(repeat('t',40)));
insert into public.garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id)
  values(:'source_id','1349432906',gen_random_uuid());
insert into vault.decrypted_secrets(id,decrypted_secret)
  select credential_secret_id,repeat('t',40) from public.garage_sheet_pull_feeds where source_id=:'source_id';
update garage_board.alfort_direct_config
  set owner_guard_url='https://script.google.com/macros/s/AKfycbx_fixture_deployment_00000/exec'
  where singleton;
insert into public.garage_orders(vehicle,vehicle_group_code,source,created_by,vin,planned_date)
  values('Synthetic direct vehicle','VG02','manager',:'owner_id','TEST0000000000011','2026-12-06')
  returning id as order_id \gset
insert into public.garage_sheet_orders(source_id,external_order_id,order_id,last_revision,last_order_version)
  values(:'source_id',gen_random_uuid(),:'order_id',1,1);
insert into public.garage_order_tasks(order_id,work_code,work_name,status,working_mechanic_id,completed_at)
  values(:'order_id','W11','Private work name must not leak','completed',:'mechanic_id',clock_timestamp()) returning id as task_id \gset
insert into public.garage_task_completions(task_id,order_id,mechanic_id,work_code,work_name)
  values(:'task_id',:'order_id',:'mechanic_id','W11','Synthetic private completion');
update public.garage_order_tasks set status='cancelled' where order_id=:'order_id' and work_code in ('OPS_PREP','OPS_HEAT');
-- Flush fixture signals before enabling the writer.
set constraints all immediate;

create function public.alfort_direct_enable_reject(p_data jsonb) returns boolean language plpgsql as $$
begin
  perform garage_board.alfort_direct_admin('enable',p_data);
  return false;
exception when raise_exception then return true;
end $$;
select public.alfort_direct_test(public.alfort_direct_enable_reject('{}'),'Enable requires the stopped Apps Script attestation');
insert into garage_board.alfort_report_state(source_id,source_key,order_id,pending_block,pending_baseline)
  values(:'source_id','2026-12-06|TEST0000000000011',:'order_id','Old writer issued this',repeat('1',64));
select public.alfort_direct_test(public.alfort_direct_enable_reject('{"script_stopped":true}'),'Enable rejects unsettled legacy work');
delete from garage_board.alfort_report_state where source_id=:'source_id';
select garage_board.alfort_direct_admin('enable','{"script_stopped":true}');
select public.alfort_direct_test((select count(*)=1 from net.requests),'Enable queues one initial dirty read');

set local role service_role;
select public.garage_acquire_sheet_reader(:'source_id',repeat('t',40),
  '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U','1349432906')->>'lease_token' as legacy_lease \gset
select public.alfort_direct_test(
  public.garage_alfort_completion_commands(:'source_id',:'legacy_lease',1,'[]')->'commands'='[]'::jsonb
  and public.garage_alfort_progress_commands(:'source_id',:'legacy_lease',1,'[]')->'commands'='[]'::jsonb
  and not public.garage_alfort_progress_dispatch(:'source_id',repeat('t',40),
    '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U','1349432906','[{}]'),
  'Both Apps Script writer versions are fenced while its reader remains available');
reset role;

select body->>'ticket' as ticket from net.requests \gset
truncate net.requests;
select '[{"row_number":11,"vin":"TEST0000000000011","source_key":"2026-12-06|TEST0000000000011",
  "notes":"Оставить ключи","checked":false,"blocked":false}]'::jsonb as observations \gset
select encode(extensions.hmac(convert_to('garage-alfort-owner-guard/key/v1','UTF8'),
  convert_to(repeat('t',40),'UTF8'),'sha256'),'hex') as expected_guard_key \gset
set local role service_role;
select public.garage_alfort_direct('claim',:'ticket','{}')->>'worker' as worker \gset
select public.alfort_direct_test(public.garage_alfort_direct_owner_guard(:'ticket') is null
  and public.garage_alfort_direct_owner_guard(:'worker')->>'key'=:'expected_guard_key'
  and not has_function_privilege('authenticated','public.garage_alfort_direct_owner_guard(uuid)','execute'),
  'Only the claimed sync worker receives a domain-separated guard credential');
select public.alfort_direct_test(public.garage_alfort_direct('prepare',:'worker',jsonb_build_object(
  'rows',jsonb_set(:'observations'::jsonb,'{0,notes}','"Менеджер, Мирон Direct - Зона маникюра"')
))->'commands'='[]'::jsonb,'Manager text containing the desired plain report is never claimed or duplicated');
reset role;
select public.alfort_direct_test((select review->0->'reason_codes'='["ALFORT_REPORT_BLOCK_REVIEW"]'::jsonb
  from garage_board.alfort_direct_config),'An unowned report lookalike is marked for review');
set local role service_role;
select public.garage_alfort_direct('prepare',:'worker',jsonb_build_object('rows',:'observations'::jsonb))->'commands' as commands \gset
select public.alfort_direct_test(jsonb_array_length(:'commands'::jsonb)=1 and
  :'commands'::jsonb->0->>'complete'='false' and :'commands'::jsonb->0->>'block'='Мирон Direct - Зона маникюра'
  and :'commands' not like '%Private%','Actual confirmed work emits a public progress block without changing I');
select jsonb_build_object('phase','adding','nonce',:'nonce','id',1200) as adding,
  jsonb_build_object('phase','protected','nonce',:'nonce','id',1200) as protected \gset
select public.alfort_direct_test(public.garage_alfort_direct('journal',:'worker',jsonb_build_object('journal',:'adding'::jsonb))='true'
  and public.garage_alfort_direct('journal',:'worker',jsonb_build_object('journal',:'protected'::jsonb))='true','Protection journal advances exactly');
select (:'protected'::jsonb||jsonb_build_object('phase','dispatched','identity_hash',repeat('a',64),'rows',jsonb_build_array(
  jsonb_build_object('row_number',11,'generation',:'commands'::jsonb->0->>'generation','before_hash',repeat('b',64),'after_hash',repeat('c',64))
))) as dispatched \gset
select public.alfort_direct_test(public.garage_alfort_direct('dispatch',:'worker',jsonb_build_object(
  'commands',:'commands'::jsonb,'journal',:'dispatched'::jsonb))='true','Exact current order evidence and journal dispatch atomically');
select (:'dispatched'::jsonb||'{"phase":"settled"}'::jsonb) as settled \gset
select public.alfort_direct_test(public.garage_alfort_direct('ack',:'worker',jsonb_build_object(
  'rows',:'observations'::jsonb,'journal',:'settled'::jsonb))='false'
  and public.garage_alfort_direct('journal',:'worker','{"journal":null}')='false'
  and public.garage_alfort_direct('finish',:'worker','{"ok":true,"updated":1,"code":"direct_ok"}')='false',
  'A preimage cannot acknowledge a write or clear an uncertain fence');
reset role;

-- Owner closure occurs after a partial report was dispatched. Its dirty
-- generation must survive dead-worker recovery of that earlier write.
update public.garage_orders set status='closed',closed_at=clock_timestamp() where id=:'order_id';
select public.alfort_direct_test((select count(*)=0 from net.requests)
  and (select seq>0 from garage_board.alfort_direct_dirty),'Closure stays dirty without parallel dispatch');
update garage_board.alfort_direct_config set worker_expires_at=clock_timestamp()-interval '1 second';
select garage_board.alfort_direct_kick();
select body->>'ticket' as retry_ticket from net.requests \gset
truncate net.requests;
select jsonb_set(:'observations'::jsonb,'{0,notes}',to_jsonb('Оставить ключи, '||(:'commands'::jsonb->0->>'block'))) as progress_observations \gset
select jsonb_build_object('profile','alfort_v1','date','2026-12-06','vin','TEST0000000000011','completion','false',
  'notes',:'progress_observations'::jsonb->0->>'notes') as progress_raw \gset
select public.alfort_direct_test((select confirmed_note_hash is null from garage_board.alfort_report_state where source_id=:'source_id')
  and garage_board.alfort_strip_report(:'source_id',:'progress_raw'::jsonb)->>'notes'='Оставить ключи'
  and garage_board.alfort_strip_report(:'source_id',jsonb_set(:'progress_raw'::jsonb,'{completion}','"true"'))->>'notes'
    =:'progress_raw'::jsonb->>'notes',
  'Before ACK only the exact dispatched I and L postimage can be stripped during import');
set local role service_role;
select public.garage_alfort_direct('claim',:'retry_ticket','{}') as retry \gset
select :'retry'::jsonb->>'worker' as retry_worker \gset
select public.alfort_direct_test(:'retry'::jsonb->'journal'=:'dispatched'::jsonb and :'retry_worker'<>:'worker'
  and public.garage_alfort_direct('journal',:'worker','{"journal":null}')='false','Recovery preserves the journal and invalidates the first worker');
select public.alfort_direct_test(public.garage_alfort_direct('ack',:'retry_worker',jsonb_build_object(
  'rows',:'progress_observations'::jsonb,'journal',:'settled'::jsonb))='true','Recovery acknowledges the exact postimage');
select public.garage_alfort_direct('journal',:'retry_worker',jsonb_build_object('journal',:'settled'::jsonb||'{"phase":"releasing"}'::jsonb));
select public.garage_alfort_direct('journal',:'retry_worker','{"journal":null}');
select public.alfort_direct_test(public.garage_alfort_direct('finish',:'retry_worker','{"ok":true,"updated":1,"code":"direct_ok"}')='true',
  'Recovery completes after protection release');
reset role;
select public.alfort_direct_test((select confirmed_note_hash=public.garage_sheet_hash(:'progress_raw'::jsonb->>'notes')
  from garage_board.alfort_report_state where source_id=:'source_id')
  and garage_board.alfort_strip_report(:'source_id',:'progress_raw'::jsonb)->>'notes'='Оставить ключи',
  'ACK saves the hash of the full exact note and strips only its owned comma separator');
select public.alfort_direct_test(
  garage_board.alfort_strip_report(:'source_id',jsonb_set(:'progress_raw'::jsonb,'{notes}',to_jsonb('  '||(:'progress_raw'::jsonb->>'notes'))))->>'notes'
    ='  '||(:'progress_raw'::jsonb->>'notes'),
  'A manager edit to any byte of the confirmed plain note disables stripping');
select public.alfort_direct_test((select count(*)=1 from net.requests),'The newer owner closure receives exactly one subsequent kick');
select body->>'ticket' as close_ticket from net.requests \gset
truncate net.requests;
set local role service_role;
select public.garage_alfort_direct('claim',:'close_ticket','{}')->>'worker' as close_worker \gset
select public.garage_alfort_direct('prepare',:'close_worker',jsonb_build_object('rows',:'progress_observations'::jsonb))->'commands' as close_commands \gset
select public.alfort_direct_test(jsonb_array_length(:'close_commands'::jsonb)=1
  and :'close_commands'::jsonb->0->>'complete'='true'
  and :'close_commands'::jsonb->0->>'block'=:'commands'::jsonb->0->>'block'
  and :'close_commands'::jsonb->0->>'previous_block'=:'commands'::jsonb->0->>'block',
  'Owner closure only sets I and reuses the previously confirmed block');
select public.garage_alfort_direct('finish',:'close_worker','{"ok":true,"updated":0,"code":"direct_ok"}');
reset role;
select public.alfort_direct_test((select more_work and retry_at>clock_timestamp() and last_code='alfort_deferred_rows'
  from garage_board.alfort_direct_config) and (select count(*)=0 from net.requests),'An undispatched row is retried with backoff');
-- Simulate the next committed minute feed after the retry window without a
-- database sleep. This uses the same hook as the Apps Script reader.
update garage_board.alfort_direct_config set retry_at=clock_timestamp()-interval '1 second';
set local role service_role;
select public.garage_commit_sheet_pull(:'source_id',:'legacy_lease',1,'{}','{}','[]');
reset role;
select public.alfort_direct_test((select count(*)=1 from net.requests),'The regular reader completion retries deferred work');
select body->>'ticket' as final_ticket from net.requests \gset
truncate net.requests;
select gen_random_uuid() as nonce \gset
set local role service_role;
select public.garage_alfort_direct('claim',:'final_ticket','{}')->>'worker' as final_worker \gset
select public.garage_alfort_direct('prepare',:'final_worker',jsonb_build_object('rows',:'progress_observations'::jsonb))->'commands' as final_commands \gset
select jsonb_build_object('phase','adding','nonce',:'nonce','id',1201) as adding,
  jsonb_build_object('phase','protected','nonce',:'nonce','id',1201) as protected \gset
select public.garage_alfort_direct('journal',:'final_worker',jsonb_build_object('journal',:'adding'::jsonb));
select public.garage_alfort_direct('journal',:'final_worker',jsonb_build_object('journal',:'protected'::jsonb));
select (:'protected'::jsonb||jsonb_build_object('phase','dispatched','identity_hash',repeat('a',64),'rows',jsonb_build_array(
  jsonb_build_object('row_number',11,'generation',:'final_commands'::jsonb->0->>'generation','before_hash',repeat('b',64),'after_hash',repeat('c',64))
))) as dispatched \gset
select public.alfort_direct_test(public.garage_alfort_direct('dispatch',:'final_worker',jsonb_build_object(
  'commands',:'close_commands'::jsonb,'journal',:'dispatched'::jsonb))='false',
  'A previous generation cannot dispatch a new finalization');
select public.alfort_direct_test(public.garage_alfort_direct('dispatch',:'final_worker',jsonb_build_object(
  'commands',:'final_commands'::jsonb,'journal',:'dispatched'::jsonb))='true','The exact authorized finalization can dispatch');
select (:'dispatched'::jsonb||'{"phase":"settled"}'::jsonb) as settled,
  jsonb_set(:'progress_observations'::jsonb,'{0,checked}','true') as final_observations \gset
select public.alfort_direct_test(public.garage_alfort_direct('ack',:'final_worker',jsonb_build_object(
  'rows',:'final_observations'::jsonb,'journal',:'settled'::jsonb))='true','Finalization requires a checked native postimage without changing L');
select public.garage_alfort_direct('journal',:'final_worker',jsonb_build_object('journal',:'settled'::jsonb||'{"phase":"releasing"}'::jsonb));
select public.garage_alfort_direct('journal',:'final_worker','{"journal":null}');
select public.garage_alfort_direct('finish',:'final_worker','{"ok":true,"updated":1,"code":"direct_ok"}');
reset role;
select public.alfort_direct_test((select count(*)=0 from net.requests) and
  (select confirmed_check and direct_confirmed from garage_board.alfort_report_state where source_id=:'source_id'),
  'Exact finalization settles the queue and confirms the existing report once');

-- Exercise the upgrade on the already-checked row with a previously
-- confirmed marked report, manager text on both sides, and no note hash.
select garage_board.alfort_report_block(id,order_number) as legacy_block from public.garage_orders where id=:'order_id' \gset
select E'  Оставить ключи \n\n' as manager_prefix, E'\nПозвонить вечером  ' as manager_suffix \gset
select jsonb_set(jsonb_set(:'final_observations'::jsonb,'{0,row_number}','230'),'{0,notes}',
  to_jsonb(:'manager_prefix'||:'legacy_block'||:'manager_suffix')) as legacy_observations,
  jsonb_set(jsonb_set(:'final_observations'::jsonb,'{0,row_number}','230'),'{0,notes}',
  to_jsonb(:'manager_prefix'||(:'commands'::jsonb->0->>'block')||:'manager_suffix')) as converted_observations \gset
update garage_board.alfort_report_state set confirmed_block=:'legacy_block',confirmed_check=false,confirmed_note_hash=null,
  append_prefix_hash=public.garage_sheet_hash(:'manager_prefix') where source_id=:'source_id';
update garage_board.alfort_direct_config set more_work=true;
select garage_board.alfort_direct_kick();
select body->>'ticket' as format_ticket from net.requests \gset
truncate net.requests;
select gen_random_uuid() as nonce \gset
set local role service_role;
select public.garage_alfort_direct('claim',:'format_ticket','{}')->>'worker' as format_worker \gset
select public.garage_alfort_direct('prepare',:'format_worker',jsonb_build_object('rows',:'legacy_observations'::jsonb))->'commands' as format_commands \gset
select public.alfort_direct_test(jsonb_array_length(:'format_commands'::jsonb)=1
  and :'format_commands'::jsonb->0->>'row_number'='230'
  and :'format_commands'::jsonb->0->>'previous_block'=:'legacy_block'
  and :'format_commands'::jsonb->0->>'block'='Мирон Direct - Зона маникюра',
  'A closed and already checked row can convert its exact marked report in place');
select jsonb_build_object('phase','adding','nonce',:'nonce','id',1202) as adding,
  jsonb_build_object('phase','protected','nonce',:'nonce','id',1202) as protected \gset
select public.garage_alfort_direct('journal',:'format_worker',jsonb_build_object('journal',:'adding'::jsonb));
select public.garage_alfort_direct('journal',:'format_worker',jsonb_build_object('journal',:'protected'::jsonb));
select (:'protected'::jsonb||jsonb_build_object('phase','dispatched','identity_hash',repeat('a',64),'rows',jsonb_build_array(
  jsonb_build_object('row_number',230,'generation',:'format_commands'::jsonb->0->>'generation','before_hash',repeat('b',64),'after_hash',repeat('c',64))
))) as dispatched \gset
select public.alfort_direct_test(public.garage_alfort_direct('dispatch',:'format_worker',jsonb_build_object(
  'commands',:'format_commands'::jsonb,'journal',:'dispatched'::jsonb))='true','The formatter and dispatch agree on the plain report');
select (:'dispatched'::jsonb||'{"phase":"settled"}'::jsonb) as settled \gset
select public.alfort_direct_test(public.garage_alfort_direct('ack',:'format_worker',jsonb_build_object(
  'rows',jsonb_set(:'converted_observations'::jsonb,'{0,checked}','false'),'journal',:'settled'::jsonb))='false'
  and public.garage_alfort_direct('ack',:'format_worker',jsonb_build_object(
  'rows',:'converted_observations'::jsonb,'journal',:'settled'::jsonb))='true',
  'The conversion requires the existing true I and the exact untouched manager prefix and suffix');
select public.garage_alfort_direct('journal',:'format_worker',jsonb_build_object('journal',:'settled'::jsonb||'{"phase":"releasing"}'::jsonb));
select public.garage_alfort_direct('journal',:'format_worker','{"journal":null}');
select public.alfort_direct_test(public.garage_alfort_direct('prepare',:'format_worker',jsonb_build_object(
  'rows',:'converted_observations'::jsonb))->'commands'='[]'::jsonb,'Retry of the exact converted checked row is a no-op');
select public.alfort_direct_test(public.garage_alfort_direct('prepare',:'format_worker',jsonb_build_object(
  'rows',jsonb_set(:'converted_observations'::jsonb,'{0,notes}',to_jsonb(
    (:'converted_observations'::jsonb->0->>'notes')||', Мирон Direct - Зона маникюра'))
))->'commands'='[]'::jsonb,'An edited or duplicated confirmed report cannot be rewritten');
select public.garage_alfort_direct('finish',:'format_worker','{"ok":true,"updated":1,"code":"direct_ok"}');
reset role;
select public.alfort_direct_test((select not confirmed_check and
    confirmed_note_hash=public.garage_sheet_hash(:'converted_observations'::jsonb->0->>'notes')
    from garage_board.alfort_report_state where source_id=:'source_id')
  and (select review->0->'reason_codes'='["ALFORT_REPORT_BLOCK_REVIEW"]'::jsonb from garage_board.alfort_direct_config),
  'The conversion does not claim the human checkbox and a changed report enters review');

select public.garage_alfort_direct_status() is null;
set local role authenticated;
select set_config('request.jwt.claim.sub',:'mechanic_id',true);
select public.alfort_direct_test(public.garage_alfort_direct_status() is null,'Mechanics cannot inspect the owner-only connection status');
select set_config('request.jwt.claim.sub',:'owner_id',true);
select public.alfort_direct_test(public.garage_alfort_direct_status()->'enabled'='true','Owner can inspect compact connection status');
reset role;
select garage_board.alfort_direct_admin('disable');
select public.alfort_direct_test((select not alfort_direct_enabled from public.garage_sheet_pull_feeds where source_id=:'source_id')
  and exists(select from garage_board.alfort_report_state where source_id=:'source_id' and direct_confirmed and confirmed_block is not null),
  'Disable leaves the confirmed report state available to the importer');
rollback;
