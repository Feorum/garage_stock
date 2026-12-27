-- Private synthetic directory. Cover both visit tables with the same id.
begin;
insert into auth.users(id,email) values
 ('dce00000-0000-4000-8000-000000000001','edit-a@example.invalid'),
 ('dce00000-0000-4000-8000-000000000002','edit-b@example.invalid');
update public.profiles set role='admin',active=true where id in
 ('dce00000-0000-4000-8000-000000000001','dce00000-0000-4000-8000-000000000002');
insert into public.garage_orders(id,vehicle,vehicle_group_code,source,status,created_by)
  values('dce00000-0000-4000-8000-000000000003','Test order','VG01','owner','published','dce00000-0000-4000-8000-000000000001');
insert into public.garage_order_tasks(id,order_id,work_code,work_name)
  values('dce00000-0000-4000-8000-000000000006','dce00000-0000-4000-8000-000000000003','W01','Тест');
insert into garage_custom.orders(id,owner_id,vehicle,visit_date,status,payments,allocations)
  values('dce00000-0000-4000-8000-000000000003','dce00000-0000-4000-8000-000000000001','Custom fixture',current_date,'closed','[]','[]');
do $$begin
  assert not has_table_privilege('authenticated','garage_docs.drafts','select,update,insert,delete');
  assert not has_table_privilege('authenticated','garage_docs.contract_templates','select,update,insert,delete');
  assert not has_function_privilege('anon','public.garage_document_editor(uuid,boolean,uuid,text)','execute');
  assert not has_function_privilege('service_role','public.garage_save_document_template(text,integer,jsonb)','execute');
  assert not has_function_privilege('anon','public.garage_save_document_draft(uuid,boolean,uuid,text,integer,jsonb)','execute');
end$$;
set local role authenticated;
set local request.jwt.claim.sub='dce00000-0000-4000-8000-000000000001';
do $$
declare
  oid constant uuid:='dce00000-0000-4000-8000-000000000003';
  cid constant uuid:='dce00000-0000-4000-8000-000000000004';
  cid2 constant uuid:='dce00000-0000-4000-8000-000000000005';
  client constant jsonb:='{"kind":"person","name":"Тест","address":"Город","signature":"Пример","unp":"","postal":"","representative":"","basis":""}';
  shop constant jsonb:='{"name":"СТО","fullName":"Учебная СТО","city":"Город","address":"Тест","site":"Пост",
    "taxId":"000000002","account":"SYNTH","bic":"TEST","bank":"Учебный банк","bankAddress":"Площадь",
    "phone":"","email":"test@example.invalid","title":"директора","representative":"Образца","basis":"Устава","signature":"Образец"}';
  templ constant jsonb:='{"title":"Услуги № {Номер}","opening":"{Заказчик} и {Мастерская}, {Должность} {Подписант}, {Основание мастерской}","terms":"1. Типовые работы\n2. До {Срок}"}';
  draft jsonb:='{"fields":{"number":"5/11","date":"2026-11-01","endDate":"2026-12-31"},"templateVersion":0,"clientVersion":1,"shopVersion":1,"customer":{},"shop":{},"works":[],"supplies":[],"parts":[],"includePlanned":false,"combineInvoice":false}';
  inv jsonb; extra jsonb; saved jsonb; text_value text;
begin
  inv:=draft||'{"fields":{"number":"5/11","date":"2026-11-01","vehicle":"Тест","plate":""},"works":[{"name":"Оклейка","count":"1","kopeks":null},{"name":"Полировка","count":"2","kopeks":0}]}'::jsonb;
  perform public.garage_save_document_workshop(0,shop);
  perform public.garage_save_document_client(cid,0,client);
  perform public.garage_save_document_client(cid2,0,client);
  draft:=draft||jsonb_build_object('source',public.garage_document_editor(oid,false,cid,'contract')->>'source');
  inv:=inv||jsonb_build_object('source',public.garage_document_editor(oid,false,cid,'invoice')->>'source');
  assert public.garage_document_editor(oid,false,cid,'contract')->>'version'='0';
  assert public.garage_save_document_draft(oid,false,cid,'contract',0,draft)=1;
  assert public.garage_save_document_draft(oid,false,cid,'contract',0,draft)=1;
  assert public.garage_save_document_draft(oid,false,cid,'invoice',0,inv)=1;
  assert public.garage_document_editor(oid,false,null,'invoice')=jsonb_build_array(cid);
  assert public.garage_document_editor(oid,true,cid,'invoice')->>'version'='0';
  assert public.garage_document_editor(oid,false,cid2,'invoice')->>'version'='0';
  assert public.garage_document_editor(oid,false,cid,'invoice')->'payload'=inv;
  begin
    perform public.garage_save_document_draft(oid,true,cid2,'invoice',0,inv);
    raise exception 'Reused a different visit token.';
  exception when serialization_failure then null; end;
  assert public.garage_save_document_draft(oid,true,cid2,'invoice',0,inv||jsonb_build_object(
    'source',public.garage_document_editor(oid,true,cid2,'invoice')->>'source'))=1;
  foreach extra in array array['{"once":{}}'::jsonb,'{"passport":"PRIVATE"}','{"confirmed":true}','{"inspected":true}',
    '{"customer":{"bankLines":"PRIVATE"}}','{"fields":{"account":"X"}}','{"shop":{"private":""}}',
    '{"customer":{"address":"Паспорт: TEST"}}','{"customer":{"name":"BY00 TEST 0000 0000 0000 0000 0000"}}',
    '{"works":[{"name":"Test","count":"2","kopeks":23.42}]}','{"works":[{"name":"Test","count":"1","kopeks":0,"account":"TEST"}]}',
    '{"works":[{"name":"Идентификационный номер: TEST","count":"1","kopeks":0}]}','{"works":[{"name":"Test","count":"1","kopeks":-1}]}'] loop
    begin
      perform public.garage_save_document_draft(oid,false,cid,'invoice',1,inv||extra);
      raise exception 'Unapproved draft field accepted.';
    exception when invalid_parameter_value then null; end;
  end loop;
  begin
    perform public.garage_save_document_draft(oid,false,cid,'invoice',0,inv||'{"works":[]}');
    raise exception 'Overwrote a concurrent edit.';
  exception when serialization_failure then null; end;
  begin
    perform public.garage_save_document_draft(oid,false,cid,'invoice',1,inv||'{"shopVersion":2}');
    raise exception 'Accepted stale workshop details.';
  exception when serialization_failure then null; end;
  -- A task price can change without incrementing the parent order version.
  perform public.garage_save_task_pricing('dce00000-0000-4000-8000-000000000006',0,12754,'',gen_random_uuid());
  assert public.garage_document_editor(oid,false,cid,'invoice')->>'source'<>inv->>'source';
  begin
    perform public.garage_save_document_draft(oid,false,cid,'invoice',1,inv||'{"works":[]}');
    raise exception 'Stale price replaced an existing draft.';
  exception when serialization_failure then null; end;
  assert public.garage_document_editor(oid,false,cid,'invoice')->'payload'=inv;
  assert public.garage_document_editor(oid,false,cid,'contract')->>'source'=draft->>'source';
  foreach text_value in array array['Паспорт: EXAMPLE','Инд. номер 0000000A000BB0','BY00 TEST 0000 0000 0000 0000 0000','БИК: DEMO'] loop
    foreach extra in array array[
        jsonb_build_object('opening',(templ->>'opening')||' '||text_value),
        jsonb_build_object('terms',(templ->>'terms')||' '||text_value)] loop
      begin
        perform public.garage_save_document_template('person',0,templ||extra);
        raise exception 'One-time value escaped into permanent text.';
      exception when invalid_parameter_value then null; end;
    end loop;
  end loop;
  foreach extra in array array['{"title":"No number"}'::jsonb,'{"opening":"{Заказчик}"}',
      '{"terms":"{Срок} и {Срок}"}','{"extra":true}','{"terms":"{Срок} {private}"}'] loop
    begin
      perform public.garage_save_document_template('person',0,templ||extra);
      raise exception 'Missing or invalid template token.';
    exception when invalid_parameter_value then null; end;
  end loop;
  begin
    perform public.garage_save_document_template('company',0,templ);
    raise exception 'Accepted company contract with no representative.';
  exception when invalid_parameter_value then null; end;
  assert public.garage_save_document_template('person',0,templ)=1;
  assert public.garage_save_document_template('person',0,templ)=1;
  saved:=public.garage_document_editor(oid,false,cid,'contract');
  assert saved#>>'{payload,templateVersion}'='0' and saved#>>'{latest,version}'='1';
  draft:=draft||'{"templateVersion":1}';
  assert public.garage_save_document_draft(oid,false,cid,'contract',1,draft)=2;
  assert public.garage_save_document_template('person',1,templ||'{"terms":"Новые условия до {Срок}"}')=2;
  saved:=public.garage_document_editor(oid,false,cid,'contract');
  assert saved#>'{pinned,body}'=templ and saved#>>'{latest,version}'='2';
  assert public.garage_document_editor(oid,false,cid2,'contract')#>>'{latest,version}'='2';
  begin
    perform public.garage_save_document_template('person',1,templ);
    raise exception 'Overwrote a concurrent template revision.';
  exception when serialization_failure then null; end;
  perform set_config('request.jwt.claim.sub','dce00000-0000-4000-8000-000000000002',true);
  perform public.garage_save_document_client(cid,0,client);
  assert (public.garage_document_editor(oid,false,cid,'contract')-'source')='{"version":0,"payload":null,"latest":null,"pinned":null}'::jsonb;
  assert public.garage_document_editor(oid,false,null,'contract')='[]';
  begin
    perform public.garage_document_editor(oid,true,cid,'invoice');
    raise exception 'Another owner read a private visit.';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  begin perform public.garage_document_editor(oid,false,cid,'invoice'); raise exception 'Mechanic read.';
  exception when insufficient_privilege then null; end;
  begin perform public.garage_save_document_draft(oid,false,cid,'invoice',1,inv); raise exception 'Mechanic saved.';
  exception when insufficient_privilege then null; end;
  begin perform public.garage_save_document_template('person',2,templ); raise exception 'Mechanic template.';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub','dce00000-0000-4000-8000-000000000001',true);
  perform public.garage_delete_document_client(cid,1);
  assert public.garage_document_editor(oid,false,null,'contract')='[]';
  begin perform public.garage_save_document_draft(oid,false,cid,'invoice',0,inv); raise exception 'Deleted client reused.';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
delete from garage_custom.orders where id='dce00000-0000-4000-8000-000000000003';
do $$begin
  assert not exists(select from garage_docs.drafts where owner_id='dce00000-0000-4000-8000-000000000001');
  assert not exists(select from public.garage_requests where actor_id='dce00000-0000-4000-8000-000000000001');
end $$;
rollback;
