-- A recipient's saved accrual and a dated disbursement describe different events.
begin;
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations,works)
values('93e70000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',
  'Personal statement fixture','Tint','2025-12-29','closed',99999,'[]','[]',
  '[{"id":"93e70000-0000-4000-8000-000000000002","kind":"work","name":"Synthetic tint","wrapping":false,
     "payments":[{"mechanic_id":"00000000-0000-4000-8000-000000000002","name":"Fixture A","kopeks":12346},
                 {"mechanic_id":"00000000-0000-4000-8000-000000000003","name":"Fixture B","kopeks":7700}]}]');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select public.garage_add_cash_movement(gen_random_uuid(),'mechanic_unpaid','2025-12-29',0,'none',
  '93e70000-0000-4000-8000-000000000001',true,'00000000-0000-4000-8000-000000000002',null,'',false);
-- A lost reply can cause a retry. The recipient must still see exactly one payout.
select public.garage_add_cash_movement('93e70000-0000-4000-8000-000000000003','mechanic','2026-01-03',5000,'cash',
  '93e70000-0000-4000-8000-000000000001',true,'00000000-0000-4000-8000-000000000002',null,'',false)
from generate_series(1,2);
select public.garage_add_cash_movement(gen_random_uuid(),'contractor','2026-01-03',4000,'cash',
  '93e70000-0000-4000-8000-000000000001',true,null,'Fixture A','',false);
-- The current roster includes an active third account with no share in this closed order.
select public.garage_add_cash_movement('93e70000-0000-4000-8000-000000000004','mechanic_unpaid','2025-12-30',0,'none',
  '93e70000-0000-4000-8000-000000000001',true,'00000000-0000-4000-8000-000000000004',null,'',false)
from generate_series(1,2);
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$
declare data jsonb:=public.garage_my_statement(); row jsonb;
begin
  select item into strict row from jsonb_array_elements(data->'accruals') item where item->>'vehicle'='Personal statement fixture';
  if row-array['colour','vin_suffix','closed_on'] is distinct from '{"order_id":"93e70000-0000-4000-8000-000000000001","custom":true,"vehicle":"Personal statement fixture","accrued_kopeks":12346}'::jsonb then
    raise exception 'Personal statement returned financial fields outside the recipient share'; end if;
  if row->>'closed_on' is distinct from (clock_timestamp() at time zone 'Europe/Minsk')::date::text
    or row->'colour' is distinct from 'null'::jsonb or row->'vin_suffix' is distinct from 'null'::jsonb then
    raise exception 'A new custom close needs its Minsk business date and no inferred vehicle identifiers'; end if;
  select item into strict row from jsonb_array_elements(data->'payouts') item where item->>'vehicle'='Personal statement fixture';
  if row-array['colour','vin_suffix','closed_on'] is distinct from '{"order_id":"93e70000-0000-4000-8000-000000000001","custom":true,"vehicle":"Personal statement fixture","paid_on":"2026-01-03","amount_kopeks":5000}'::jsonb then
    raise exception 'Personal disbursement must match the linked recipient and its actual date'; end if;
  select item into strict row from jsonb_array_elements(data->'unpaid') item where item->>'vehicle'='Personal statement fixture';
  if row-array['colour','vin_suffix','closed_on'] is distinct from '{"order_id":"93e70000-0000-4000-8000-000000000001","custom":true,"vehicle":"Personal statement fixture","marked_on":"2025-12-29"}'::jsonb then
    raise exception 'The earlier pending mark must stay separate and carry no cash amount'; end if;
end $$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
do $$
declare data jsonb:=public.garage_my_statement();
begin
  if (select item->'accrued_kopeks' from jsonb_array_elements(data->'accruals') item where item->>'vehicle'='Personal statement fixture') is distinct from '7700'::jsonb
    or exists(select from jsonb_array_elements((data->'payouts')||(data->'unpaid')) item where item->>'vehicle'='Personal statement fixture') then
    raise exception 'Another mechanic received the wrong accrual or payment'; end if;
end $$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
do $$
declare statement jsonb:=public.garage_my_statement(); mark jsonb;
begin
  select item into strict mark from jsonb_array_elements(statement->'unpaid') item
    where item->>'order_id'='93e70000-0000-4000-8000-000000000001';
  if mark-array['colour','vin_suffix','closed_on'] is distinct from '{"order_id":"93e70000-0000-4000-8000-000000000001","custom":true,"vehicle":"Personal statement fixture","marked_on":"2025-12-30"}'::jsonb
    or exists(select from jsonb_array_elements((statement->'payouts')||(statement->'accruals')) item
      where item->>'order_id'=mark->>'order_id') then
    raise exception 'A pending mark must not grant an accrual or expose another account’s payout'; end if;
end $$;
set local role anon;
do $$
begin
  begin perform public.garage_my_statement(); exception when insufficient_privilege then return; end;
  raise exception 'Anonymous statement access';
end $$;
rollback;
