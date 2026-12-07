-- Synthetic data for the owner-only register, rolled back after the checks.
begin;
create function pg_temp.check_act_payment(ok boolean, label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Act payments: %',label; end if; end $$;

create function pg_temp.reject_act_payment(query_text text, expected text) returns void language plpgsql as $$
begin
  begin execute query_text; exception when others then if sqlstate=expected then return; end if; raise; end;
  raise exception 'Expected % for %',expected,query_text;
end $$;

create function pg_temp.payment_order(n integer) returns uuid language sql immutable as $$
  select ('9d000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid;
$$;

insert into public.garage_orders(id,vehicle,vehicle_group_code,vin,source,status,closed_at,created_by)
  select pg_temp.payment_order(n),'Act payment fixture '||n,'VG02','TEST-VIN','manager','closed',
    '2026-11-25T10:00Z','00000000-0000-4000-8000-000000000001' from generate_series(1,6) n;
insert into public.garage_order_tasks(id,order_id,work_code,work_name,status,working_mechanic_id,completed_at)
  select ('9d100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,pg_temp.payment_order(n),'W01','Fixture service',
    'completed','00000000-0000-4000-8000-000000000002',now() from (values (2),(5)) fixtures(n);

-- Historical documents represent itemised, missing, zero, and incomplete prices.
insert into garage_act.reserved_numbers(number) select (820000+n)||'/11' from generate_series(1,4) n;
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  select pg_temp.payment_order(n),(820000+n)||'/11','TEST','2026-11-01','2026-11-25','TEST-VIN',snapshot
  from (values (1,'{"allocated":{"work1":2445,"work2":55}}'::jsonb), (2,null),
    (3,'{"allocated":{"work":0}}'), (4,'{"allocated":{"work1":800,"work2":null}}')) v(n,snapshot);
update public.garage_orders set deleted_at=now() where id=pg_temp.payment_order(4);
insert into garage_act.config(customer_name,contractor_name,contract_number,contract_date,template_chunks)
  values('Fixture Client','Fixture Workshop','TEST','2026-11-01',1) on conflict do nothing;
insert into garage_act.template_parts values(0,'YWJj') on conflict do nothing;

set local role anon;
select pg_temp.reject_act_payment('select public.garage_act_payments()','42501');
select pg_temp.reject_act_payment($q$select public.garage_save_act_payment(pg_temp.payment_order(1),0,'bank_byn','paid')$q$,'42501');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.reject_act_payment('select public.garage_act_payments()','42501');
select pg_temp.reject_act_payment($q$select public.garage_save_act_payment(pg_temp.payment_order(1),0,'bank_byn','paid')$q$,'42501');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.reject_act_payment('select * from garage_act.payment_revisions','42501');
do $$
declare
  order_id uuid:=pg_temp.payment_order(5);
  allocations jsonb:=jsonb_build_object('9d100000-0000-4000-8000-000000000005',null);
  quote jsonb:=jsonb_build_object('agreed_total_kopeks',77000,'listed',allocations,'allocated',allocations);
  act_number text;
begin
  perform public.garage_save_commercial(pg_temp.payment_order(2),0,55000,'agreed');
  perform public.garage_save_commercial(order_id,0,77000,'agreed');
  act_number:=public.garage_act_get(order_id)->>'suggested_number';
  perform public.garage_act_save(order_id,act_number,'TEST','2026-11-01','2026-11-25',0,1,
    jsonb_build_object('mode','names','quote',quote),'TEST-VIN');
  perform public.garage_save_commercial(order_id,1,99900,'agreed');
end $$;

select pg_temp.check_act_payment((
  select count(*)=5 and bool_and(item->>'channel'='unknown' and item->>'status'='unknown' and item->>'version'='0')
    and array_agg((item->>'amount_kopeks')::integer order by item->>'order_id')
      is not distinct from array[2500,null,0,null,77000]
  from jsonb_array_elements(public.garage_act_payments()) item where item->>'vehicle' like 'Act payment fixture %'
), 'only issued acts, with original amounts and no inferred status');

-- Reprinting a legacy act can populate its formerly missing document snapshot from current prices.
do $$
declare
  allocations jsonb:=jsonb_build_object('9d100000-0000-4000-8000-000000000002',null);
  quote jsonb:=jsonb_build_object('agreed_total_kopeks',55000,'listed',allocations,'allocated',allocations);
  saved jsonb;
begin
  saved:=public.garage_act_save(pg_temp.payment_order(2),'820002/11','TEST-REPRINT','2026-11-01','2026-11-25',1,1,
    jsonb_build_object('mode','names','quote',quote),'TEST-VIN');
  perform pg_temp.check_act_payment(saved->'pricing_snapshot'=quote,'historical reprint stores current prices in its copy');
  perform pg_temp.check_act_payment((select item->'amount_kopeks' from jsonb_array_elements(public.garage_act_payments()) item
    where item->>'order_id'=pg_temp.payment_order(2)::text)='null'::jsonb,'reprint cannot establish the original issued amount');
end $$;

select pg_temp.check_act_payment((select item->'order_archived' from jsonb_array_elements(public.garage_act_payments()) item
  where item->>'order_id'=pg_temp.payment_order(4)::text)='true'::jsonb,'archived order retains its issued act');
select pg_temp.reject_act_payment($q$select public.garage_save_act_payment(pg_temp.payment_order(6),0,'bank_byn','paid')$q$,'22023');

select pg_temp.check_act_payment(public.garage_save_act_payment(pg_temp.payment_order(1),0,'bank_byn','unpaid')
  ='{"version":1,"channel":"bank_byn","status":"unpaid"}', 'mark unpaid');
select pg_temp.check_act_payment(public.garage_save_act_payment(pg_temp.payment_order(1),0,'bank_byn','unpaid')
  ='{"version":1,"channel":"bank_byn","status":"unpaid"}', 'identical retry preserves version');
select pg_temp.reject_act_payment($q$select public.garage_save_act_payment(pg_temp.payment_order(1),0,'bank_byn','paid')$q$,'40001');
select pg_temp.check_act_payment(public.garage_save_act_payment(pg_temp.payment_order(1),1,'bank_byn','paid')
  ='{"version":2,"channel":"bank_byn","status":"paid"}', 'mark paid with current version');
select pg_temp.check_act_payment(public.garage_save_act_payment(pg_temp.payment_order(2),0,'cash','unpaid')
  ='{"version":1,"channel":"cash","status":"unpaid"}', 'a historical act can be marked even with an unknown amount');

select pg_temp.check_act_payment((select item from jsonb_array_elements(public.garage_act_payments()) item
  where item->>'order_id'=pg_temp.payment_order(1)::text)=jsonb_build_object(
    'order_id',pg_temp.payment_order(1),'number','820001/11','act_date','2026-11-25','vehicle','Act payment fixture 1',
    'order_archived',false,'amount_kopeks',2500,'channel','bank_byn','status','paid','version',2
  ),'current payment mark is returned without other financial fields');
reset role;
select pg_temp.check_act_payment((select count(*)=2 and bool_and(recorded_by='00000000-0000-4000-8000-000000000001')
  from garage_act.payment_revisions where order_id=pg_temp.payment_order(1)), 'each distinct mark is attributed to the owner once');
rollback;
