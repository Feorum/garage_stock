-- A full cash receipt is one dated event on an owner's order without an act.
begin;
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations)
values('93e71000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',
  'Cash movement fixture','Fixture','2025-12-27','closed',25430,'[]','[]');
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
create function pg_temp.full_cash(request uuid,amount bigint) returns uuid language sql as $$
  select public.garage_add_cash_movement(request,'customer_cash','2025-12-29',amount,'cash',
    '93e71000-0000-4000-8000-000000000001',true,null,null,'',false)
$$;
do $$
declare receipt uuid:=gen_random_uuid(); month_view jsonb;
begin
  begin perform pg_temp.full_cash(receipt,25429); raise exception 'Accepted a mismatched full receipt';
    exception when serialization_failure then null; end;
  if pg_temp.full_cash(receipt,25430) is distinct from receipt or pg_temp.full_cash(receipt,25430) is distinct from receipt then
    raise exception 'Cash receipt retry failed'; end if;
  begin perform pg_temp.full_cash(gen_random_uuid(),25430); raise exception 'Accepted a duplicate receipt';
    exception when unique_violation then null; end;
  select value into strict month_view from jsonb_array_elements(public.garage_cash_movements('2025-12-01'))
    where value->>'id'=receipt::text;
  if month_view->'amount_kopeks' is distinct from '25430'::jsonb or month_view->>'moved_on'<>'2025-12-29' then
    raise exception 'Wrong receipt amount or cash month'; end if;
  perform public.garage_void_cash_movement(receipt,'Fixture correction');
  perform public.garage_void_cash_movement(receipt,'Fixture correction');
  select value into strict month_view from jsonb_array_elements(public.garage_cash_movements('2025-12-01'))
    where value->>'id'=receipt::text;
  if month_view->>'voided_at' is null or month_view->>'void_reason'<>'Fixture correction' then
    raise exception 'Missing cancelled receipt history'; end if;
  perform pg_temp.full_cash(gen_random_uuid(),25430);
end $$;
rollback;
