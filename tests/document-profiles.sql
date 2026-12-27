-- Only synthetic parties. No order, act, worksheet or payment is needed to maintain a directory.
begin;
insert into auth.users(id,email) values
 ('dcd00000-0000-4000-8000-000000000001','documents-one@example.invalid'),
 ('dcd00000-0000-4000-8000-000000000002','documents-two@example.invalid');
update public.profiles set role='admin',active=true where id in
 ('dcd00000-0000-4000-8000-000000000001','dcd00000-0000-4000-8000-000000000002');
do $$ begin
  assert not has_table_privilege('authenticated','garage_docs.clients','select,insert,update,delete');
  assert not has_table_privilege('authenticated','garage_docs.workshops','select,insert,update,delete');
  assert not has_function_privilege('anon','public.garage_document_directory()','execute');
  assert not has_function_privilege('service_role','public.garage_save_document_client(uuid,integer,jsonb)','execute');
  assert not has_function_privilege('anon','public.garage_delete_document_client(uuid,integer)','execute');
  assert not has_function_privilege('anon','public.garage_save_document_workshop(integer,jsonb)','execute');
end $$;
set local role authenticated;
set local request.jwt.claim.sub='dcd00000-0000-4000-8000-000000000001';
do $$
declare
  cid constant uuid:='dcd00000-0000-4000-8000-000000000003';
  fixture constant jsonb:='{"kind":"person","name":"Тестовый клиент","address":"Тестовый проезд","signature":"Тест Т.","unp":"","postal":"","representative":"","basis":""}';
  org constant jsonb:='{"kind":"company","name":"Фирма","address":"Город","signature":"Образец","unp":"000000001","postal":"Ящик","representative":"директора Образца","basis":"Устава"}';
  workshop constant jsonb:='{"name":"СТО","fullName":"Учебная СТО","city":"Город","address":"Тест","site":"Пост",
    "taxId":"000000002","account":"SYNTHETIC-ACCOUNT","bic":"TEST","bank":"Учебный банк","bankAddress":"Площадь",
    "phone":"","email":"test@example.invalid","title":"директора","representative":"Образца","basis":"Устава","signature":"Образец"}';
  extra jsonb;
  changed jsonb;
begin
  assert public.garage_document_directory()='{"clients":[],"workshop":null}'::jsonb;
  assert public.garage_save_document_client(cid,0,fixture)=1;
  assert public.garage_save_document_client(cid,0,fixture)=1;
  assert public.garage_save_document_client(gen_random_uuid(),0,org)=1;
  assert jsonb_array_length(public.garage_document_directory()->'clients')=2;
  foreach extra in array array['{"passport":"SYNTH"}'::jsonb,'{"account":"SYNTH"}','{"bank":"SYNTH"}',
    '{"personalNumber":"SYNTH"}','{"address":{"iban":"SYNTH"}}','{"signature":null}','{"name":"Паспорт: SYNTH"}',
    '{"representative":"Чужие данные"}','{"address":"BY00 TEST 0000 0000 0000 0000 0000"}','{"kind":"other"}'] loop
    begin
      perform public.garage_save_document_client(cid,1,fixture||extra);
      raise exception 'Unapproved profile data accepted.';
    exception when invalid_parameter_value then null; end;
  end loop;
  begin
    perform public.garage_save_document_client(cid,1,null);
    raise exception 'Null profile accepted.';
  exception when invalid_parameter_value then null; end;
  changed:=fixture||'{"address":"Новое место"}';
  assert public.garage_save_document_client(cid,1,changed)=2;
  assert public.garage_save_document_client(cid,1,changed)=2;
  assert public.garage_document_directory()->'clients' @> jsonb_build_array(jsonb_build_object('id',cid,'profile',changed,'version',2));
  begin
    perform public.garage_save_document_client(cid,1,fixture);
    raise exception 'Lost client update.';
  exception when serialization_failure then null; end;
  begin
    perform public.garage_delete_document_client(cid,1);
    raise exception 'Deleted a newer client.';
  exception when serialization_failure then null; end;
  assert public.garage_save_document_workshop(0,workshop)=1;
  assert public.garage_save_document_workshop(0,workshop)=1;
  foreach extra in array array['{"address":"Паспорт: SYNTHETIC"}'::jsonb,
    '{"bank":"Инд. Номер: SYNTHETIC"}','{"account":"Паспорт: SYNTHETIC"}',
    '{"site":"БИК: TEST"}','{"fullName":"BY00 TEST 0000 0000 0000 0000 0000"}'] loop
    begin
      perform public.garage_save_document_workshop(1,workshop||extra);
      raise exception 'One-use data reached another customer through the workshop.';
    exception when invalid_parameter_value then null; end;
  end loop;
  begin
    perform public.garage_save_document_workshop(1,workshop||'{"customer":"SYNTH"}');
    raise exception 'Unknown workshop field saved.';
  exception when invalid_parameter_value then null; end;
  assert public.garage_save_document_workshop(1,workshop||'{"account":"UPDATED"}')=2;
  assert public.garage_document_directory()#>>'{workshop,details,account}'='UPDATED';
  begin
    perform public.garage_save_document_workshop(1,workshop);
    raise exception 'Lost workshop update.';
  exception when serialization_failure then null; end;
end $$;

set local request.jwt.claim.sub='dcd00000-0000-4000-8000-000000000002';
do $$
declare cid constant uuid:='dcd00000-0000-4000-8000-000000000003';
begin
  assert public.garage_document_directory()='{"clients":[],"workshop":null}'::jsonb;
  begin
    perform public.garage_delete_document_client(cid,2);
    raise exception 'Deleted another owner client.';
  exception when serialization_failure then null; end;
  begin
    perform public.garage_save_document_client(cid,2,
      '{"kind":"person","name":"Другое имя","address":"","signature":"","unp":"","postal":"","representative":"","basis":""}');
    raise exception 'Changed another owner client.';
  exception when serialization_failure then null; end;
end $$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$ begin
  begin perform public.garage_document_directory(); raise exception 'Mechanic read.';
  exception when insufficient_privilege then null; end;
  begin perform public.garage_save_document_client(gen_random_uuid(),0,'{}'); raise exception 'Mechanic client write.';
  exception when insufficient_privilege then null; end;
  begin perform public.garage_delete_document_client(gen_random_uuid(),1); raise exception 'Mechanic delete.';
  exception when insufficient_privilege then null; end;
  begin perform public.garage_save_document_workshop(0,'{}'); raise exception 'Mechanic workshop write.';
  exception when insufficient_privilege then null; end;
end $$;
set local request.jwt.claim.sub='dcd00000-0000-4000-8000-000000000001';
select public.garage_delete_document_client('dcd00000-0000-4000-8000-000000000003',2);
do $$ begin
  -- A late create/write replay must not recreate a removed customer.
  perform public.garage_delete_document_client('dcd00000-0000-4000-8000-000000000003',2);
  begin
    perform public.garage_save_document_client('dcd00000-0000-4000-8000-000000000003',0,
      '{"kind":"person","name":"Тестовый клиент","address":"Тестовый проезд","signature":"Тест Т.","unp":"","postal":"","representative":"","basis":""}');
    raise exception 'Recreated a deleted customer during a retry.';
  exception when serialization_failure then null; end;
  begin
    perform public.garage_save_document_client('dcd00000-0000-4000-8000-000000000003',3,
      '{"kind":"person","name":"Другой клиент","address":"","signature":"","unp":"","postal":"","representative":"","basis":""}');
    raise exception 'Updated a deleted customer.';
  exception when serialization_failure then null; end;
  assert jsonb_array_length(public.garage_document_directory()->'clients')=1;
  assert public.garage_document_directory()#>>'{clients,0,profile,kind}'='company';
  assert public.garage_document_directory()#>>'{workshop,details,account}'='UPDATED';
end $$;
reset role;
do $$ begin
  assert not exists(select from public.garage_requests where actor_id='dcd00000-0000-4000-8000-000000000001');
  assert exists(select from garage_docs.clients where id='dcd00000-0000-4000-8000-000000000003'
    and owner_id='dcd00000-0000-4000-8000-000000000001' and profile is null and version=3);
end $$;
update public.profiles set active=false where id='dcd00000-0000-4000-8000-000000000001';
set local role authenticated;
do $$ begin
  begin perform public.garage_document_directory(); raise exception 'Inactive account read.';
  exception when insufficient_privilege then null; end;
end $$;
rollback;
