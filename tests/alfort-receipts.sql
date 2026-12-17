-- Synthetic ALFORT bank entries. Every write and the permanent deletion roll back.
begin;
create function pg_temp.receipt_check(ok boolean,label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'ALFORT receipt: %',label; end if; end $$;

create function pg_temp.receipt_reject(query_text text,expected text) returns void language plpgsql as $$
begin
  begin execute query_text; exception when others then if sqlstate=expected then return; end if; raise; end;
  raise exception 'Expected % for %',expected,query_text;
end $$;

create function pg_temp.receipt_order(n integer) returns uuid language sql immutable as $$
  select ('9e000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid;
$$;
create function pg_temp.receipt_line(n integer,revision integer,amount integer) returns jsonb language sql immutable as $$
  select jsonb_build_object('order_id',pg_temp.receipt_order(n),'expected_version',revision,'amount_kopeks',amount);
$$;
create function pg_temp.receipt_id(n integer) returns uuid language sql immutable as $$
  select ('9e100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid;
$$;
create function pg_temp.save_receipt(n integer,amount integer,lines jsonb,confirmed boolean default true) returns uuid
language sql as $$
  select public.garage_save_alfort_receipt(pg_temp.receipt_id(n),'2026-11-25',amount,lines,confirmed);
$$;
create function pg_temp.receipt_item(n integer) returns jsonb language sql stable as $$
  select item from jsonb_array_elements(public.garage_alfort_receipts()) item where item->>'id'=pg_temp.receipt_id(n)::text;
$$;
create function pg_temp.payment_item(n integer) returns jsonb language sql stable as $$
  select item from jsonb_array_elements(public.garage_act_payments()) item where item->>'order_id'=pg_temp.receipt_order(n)::text;
$$;

insert into public.garage_orders(id,vehicle,vehicle_group_code,vin,source,status,closed_at,created_by)
  select pg_temp.receipt_order(n),'Receipt fixture '||n,'VG02','TEST-VIN','manager','closed',
    '2026-11-25T10:00Z','00000000-0000-4000-8000-000000000001' from generate_series(1,8) n;
insert into garage_act.reserved_numbers(number) select (830000+n)||'/11' from generate_series(1,7) n;
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  select pg_temp.receipt_order(n),(830000+n)||'/11','TEST','2026-11-01','2026-11-25','TEST-VIN',
    case when n<7 then jsonb_build_object('agreed_total_kopeks',case when n<6 then n*1000 else 0 end) end
  from generate_series(1,7) n;

set local role anon;
select pg_temp.receipt_reject('select public.garage_alfort_receipts()','42501');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,1000,jsonb_build_array(pg_temp.receipt_line(1,0,1000)))','42501');
select pg_temp.receipt_reject('select public.garage_cancel_alfort_receipt(pg_temp.receipt_id(1))','42501');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.receipt_reject('select public.garage_alfort_receipts()','42501');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,1000,jsonb_build_array(pg_temp.receipt_line(1,0,1000)))','42501');
select pg_temp.receipt_reject('select public.garage_cancel_alfort_receipt(pg_temp.receipt_id(1))','42501');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.receipt_reject('select * from garage_act.alfort_receipts','42501');
select pg_temp.receipt_reject('select * from garage_act.alfort_receipt_lines','42501');
select public.garage_save_act_payment(pg_temp.receipt_order(2),0,'bank_byn','unpaid');
select public.garage_save_act_payment(pg_temp.receipt_order(4),0,'cash','unpaid');
select public.garage_save_act_payment(pg_temp.receipt_order(5),0,'bank_byn','paid');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,1000,jsonb_build_array(pg_temp.receipt_line(1,0,1000)),false)','22023');
select pg_temp.receipt_reject($q$select public.garage_save_alfort_receipt(pg_temp.receipt_id(1),
  (now() at time zone 'Europe/Minsk')::date+1,1000,jsonb_build_array(pg_temp.receipt_line(1,0,1000)),true)$q$,'22023');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,1001,jsonb_build_array(pg_temp.receipt_line(1,0,1000)))','22023');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,2000,jsonb_build_array(pg_temp.receipt_line(1,0,1000),pg_temp.receipt_line(1,0,1000)))','22023');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,1100,jsonb_build_array(pg_temp.receipt_line(1,0,1100)))','40001');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,2000,jsonb_build_array(pg_temp.receipt_line(2,0,2000)))','40001');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,5000,jsonb_build_array(pg_temp.receipt_line(1,0,1000),pg_temp.receipt_line(4,1,4000)))','40001');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,5000,jsonb_build_array(pg_temp.receipt_line(5,1,5000)))','40001');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,6000,jsonb_build_array(pg_temp.receipt_line(6,0,6000)))','40001');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,7000,jsonb_build_array(pg_temp.receipt_line(7,0,7000)))','40001');
select pg_temp.receipt_reject('select pg_temp.save_receipt(1,8000,jsonb_build_array(pg_temp.receipt_line(8,0,8000)))','40001');
select pg_temp.receipt_check(pg_temp.receipt_item(1) is null and pg_temp.payment_item(1)->>'version'='0',
  'rejected batches leave no receipt and no partial mark');

do $$
declare lines jsonb:=jsonb_build_array(pg_temp.receipt_line(1,0,1000),pg_temp.receipt_line(2,1,2000),pg_temp.receipt_line(3,0,3000));
        recorded jsonb;
begin
  perform pg_temp.receipt_check(pg_temp.save_receipt(1,6000,lines)=pg_temp.receipt_id(1),'balanced bank receipt');
  recorded:=pg_temp.receipt_item(1);
  perform pg_temp.receipt_check(recorded->>'received_on'='2026-11-25' and recorded->>'amount_kopeks'='6000'
    and recorded->>'cancelled'='false' and jsonb_array_length(recorded->'lines')=3,'financial report contract');
  perform pg_temp.receipt_check(pg_temp.save_receipt(1,6000,jsonb_build_array(lines->2,lines->0,lines->1))=pg_temp.receipt_id(1),
    'request retry accepts line order changes without writing another revision');
  perform pg_temp.receipt_reject('select pg_temp.save_receipt(1,2000,jsonb_build_array(pg_temp.receipt_line(2,1,2000)))','22023');
  perform pg_temp.receipt_check(pg_temp.payment_item(1)->>'status'='paid' and pg_temp.payment_item(1)->>'channel'='bank_byn'
    and pg_temp.payment_item(1)->>'version'='1' and pg_temp.payment_item(2)->>'version'='2','each act is marked exactly once');
  perform pg_temp.receipt_reject($q$select public.garage_save_act_payment(pg_temp.receipt_order(1),1,'bank_byn','unpaid')$q$,'55000');

  perform public.garage_permanently_delete_order(pg_temp.receipt_order(3),false,1,gen_random_uuid());
  perform pg_temp.receipt_check(pg_temp.payment_item(3) is null and pg_temp.receipt_item(1)=recorded
    and recorded->'lines'->2=jsonb_build_object('order_id',pg_temp.receipt_order(3),'number','830003/11',
      'vehicle','Receipt fixture 3','amount_kopeks',3000),'permanent order deletion preserves original receipt snapshots');

  perform pg_temp.receipt_check(public.garage_cancel_alfort_receipt(pg_temp.receipt_id(1))=pg_temp.receipt_id(1)
    and public.garage_cancel_alfort_receipt(pg_temp.receipt_id(1))=pg_temp.receipt_id(1),'cancellation can be retried');
  perform pg_temp.receipt_check(pg_temp.receipt_item(1)=(recorded||'{"cancelled":true}'::jsonb) and pg_temp.payment_item(3) is null,
    'cancelled receipt preserves its lines without recreating a deleted order');
  perform pg_temp.receipt_check(pg_temp.payment_item(1)->>'channel'='unknown' and pg_temp.payment_item(1)->>'status'='unknown'
    and pg_temp.payment_item(1)->>'version'='2' and pg_temp.payment_item(2)->>'channel'='bank_byn'
    and pg_temp.payment_item(2)->>'status'='unpaid' and pg_temp.payment_item(2)->>'version'='3','both previous marks are restored');
  perform pg_temp.receipt_check(pg_temp.save_receipt(1,6000,lines)=pg_temp.receipt_id(1)
    and pg_temp.receipt_item(1)->>'cancelled'='true','late request replay cannot reactivate a cancelled receipt');
  perform pg_temp.receipt_check(pg_temp.save_receipt(2,1000,jsonb_build_array(pg_temp.receipt_line(1,2,1000)))=pg_temp.receipt_id(2),
    'a new receipt can use an act restored by cancellation');
end $$;
-- Cross-month fixture: payment and replay must preserve the issued date and amount.
reset role;
insert into public.garage_orders(id,vehicle,vehicle_group_code,vin,source,status,closed_at,created_by)
  values(pg_temp.receipt_order(9),'Cross-month receipt fixture','VG02','TEST-VIN','manager','closed',
    '2025-12-29T10:00Z','00000000-0000-4000-8000-000000000001');
insert into garage_act.reserved_numbers(number) values('830009/12');
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  values(pg_temp.receipt_order(9),'830009/12','TEST','2025-12-01','2025-12-29','TEST-VIN',
    '{"agreed_total_kopeks":60000}');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';

do $$
declare request uuid:=pg_temp.receipt_id(9);
        lines jsonb:=jsonb_build_array(pg_temp.receipt_line(9,0,60000));
begin
  perform pg_temp.receipt_check(public.garage_save_alfort_receipt(request,'2026-01-04',60000,lines,true)=request,
    'January receipt settles December act');
  perform pg_temp.receipt_check(public.garage_save_alfort_receipt(request,'2026-01-04',60000,lines,true)=request,
    'cross-month retry returns original receipt');
  perform pg_temp.receipt_check(pg_temp.payment_item(9) @> '{"act_date":"2025-12-29","amount_kopeks":60000,"status":"paid","version":1}',
    'issued date and amount remain frozen and payment revision is not repeated');
  perform pg_temp.receipt_check((select count(*)=1 and sum((item->>'amount_kopeks')::bigint)=60000
    from jsonb_array_elements(public.garage_alfort_receipts()) item
    where item->>'id'=request::text and item->>'received_on'='2026-01-04'),
    'one receipt, attributed to January only');
end $$;
rollback;
