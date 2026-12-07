-- Synthetic registrations only. All fixtures and permissions checks are rolled back.
begin;
create function pg_temp.workbook_check(ok boolean,label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Workbook export: %',label; end if; end $$;

create function pg_temp.workbook_reject(query_text text,expected text) returns void language plpgsql as $$
begin
  begin execute query_text; exception when others then if sqlstate=expected then return; end if; raise; end;
  raise exception 'Expected % for %',expected,query_text;
end $$;

select pg_temp.workbook_check((select provolatile='s' and not prosecdef from pg_proc
  where oid='public.garage_xlsx_december_snapshot(text)'::regprocedure),'PostgREST treats the public RPC as a read-only request');

set local role service_role;
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('a',64))$q$,'42501');
select pg_temp.workbook_reject('select * from garage_xlsx.registrations','42501');
reset role;

insert into garage_xlsx.registrations(installation_id,owner_uuid,project_ref,token_hash,active)
  values('9f000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',
    'abcdefghijklmnopqrst',decode(repeat('a',64),'hex'),true);
select pg_temp.workbook_reject($q$insert into garage_xlsx.registrations(installation_id,owner_uuid,project_ref,token_hash,active)
  values('9f000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001',
    'abcdefghijklmnopqrst',decode(repeat('b',64),'hex'),true)$q$,'23505');

-- Minsk midnight at the end of December is still December in UTC.
insert into public.garage_orders(id,vehicle,vin,vehicle_group_code,source,status,closed_at,created_by)
  values ('9f010000-0000-4000-8000-000000000001','Workbook fixture December','WORKBOOK-TEST','VG02','owner','closed',
      '2026-12-01T10:00Z','00000000-0000-4000-8000-000000000001'),
    ('9f010000-0000-4000-8000-000000000002','Workbook fixture January','WORKBOOK-TEST','VG02','owner','closed',
      '2026-12-31T21:00Z','00000000-0000-4000-8000-000000000001');

set local role anon;
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('a',64))$q$,'42501');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('a',64))$q$,'42501');

set local role service_role;
set local request.jwt.claim.role='service_role';
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
set local request.jwt.claims='{"role":"service_role","marker":"original"}';
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('b',64))$q$,'42501');
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('A',64))$q$,'42501');
do $$
declare payload jsonb:=public.garage_xlsx_december_snapshot(repeat('a',64));
begin
  perform pg_temp.workbook_check(payload->>'month'='2026-12' and payload->>'project_ref'='abcdefghijklmnopqrst'
    and payload->>'installation_id'='9f000000-0000-4000-8000-000000000001'
    and payload->>'owner_uuid'='00000000-0000-4000-8000-000000000001','fixed registration identity');
  perform pg_temp.workbook_check((select count(*)=1 and bool_and(item->>'date'='2026-12-01')
    from jsonb_array_elements(payload->'snapshot'->'visits') item where item->>'vin'='WORKBOOK-TEST'),
    'Minsk date boundaries include only December');
  perform pg_temp.workbook_check(current_setting('request.jwt.claims',true)='{"role":"service_role","marker":"original"}'
    and current_setting('request.jwt.claim.role',true)='service_role'
    and auth.uid()='00000000-0000-4000-8000-000000000002','the service claims are restored');
end $$;

reset role;
update garage_xlsx.registrations set owner_uuid='00000000-0000-4000-8000-000000000002';
set local role service_role;
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('a',64))$q$,'42501');
reset role;
update garage_xlsx.registrations set active=false;
set local role service_role;
select pg_temp.workbook_reject($q$select public.garage_xlsx_december_snapshot(repeat('a',64))$q$,'42501');
rollback;
