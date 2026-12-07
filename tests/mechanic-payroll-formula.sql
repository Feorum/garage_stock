-- Verify the owner payroll and close-review RPCs with captured BYN catalogue prices.
begin;
create function pg_temp.payroll_assert(ok boolean, explanation text) returns void language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'Mechanic payroll formula: %',explanation;
  end if;
end $$;

update public.garage_price_lists set status='retired' where status='active';
insert into public.garage_price_lists(id,name,source_sha256,status)
  values ('ed386be6-63ea-4207-9836-8212423eb270','Synthetic payroll catalogue',repeat('7',64),'active');
insert into public.garage_price_matrix(price_list_id,vehicle_group_code,work_code,net_amount)
  select 'ed386be6-63ea-4207-9836-8212423eb270'::uuid,vehicle_group_code,work_code,net_amount
  from (values ('VG02','W01',110),('VG02','W02',90),('VG02','W03',80),('VG02','W04',750),
               ('VG02','W19',120),('VG03','W19',87.50)) service(vehicle_group_code,work_code,net_amount);

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_save_mechanic_rate(mechanic.id,(now() at time zone 'Europe/Minsk')::date,mechanic.rate_bp,
  (select (existing->>'rate_bp')::integer from jsonb_array_elements(garage_mechanic_rates()) existing
    where (existing->>'mechanic_id')::uuid=mechanic.id
      and (existing->>'effective_date')::date=(now() at time zone 'Europe/Minsk')::date),gen_random_uuid())
from (values ('00000000-0000-4000-8000-000000000002'::uuid,1500),
             ('00000000-0000-4000-8000-000000000003'::uuid,2000)) mechanic(id,rate_bp);

select garage_create_order('Four wrapping services','VG02','manager',
  '[{"work_code":"W01"},{"work_code":"W02"},{"work_code":"W03"},{"work_code":"W04"}]',
  gen_random_uuid())->>'order_id' as wrapping_order \gset
select id as wrap_w01 from garage_order_tasks where order_id=:'wrapping_order' and work_code='W01' \gset
select id as wrap_w02 from garage_order_tasks where order_id=:'wrapping_order' and work_code='W02' \gset
select id as wrap_w03 from garage_order_tasks where order_id=:'wrapping_order' and work_code='W03' \gset
select id as wrap_w04 from garage_order_tasks where order_id=:'wrapping_order' and work_code='W04' \gset
select id as wrap_prep from garage_order_tasks where order_id=:'wrapping_order' and work_code='OPS_PREP' \gset
select id as wrap_heat from garage_order_tasks where order_id=:'wrapping_order' and work_code='OPS_HEAT' \gset
select garage_save_commercial(:'wrapping_order',0,112500,'agreed');
select garage_save_task_pricing(:'wrap_w01',0,99999,'Synthetic customer quote override',gen_random_uuid());
select pg_temp.payroll_assert(garage_order_payroll(:'wrapping_order') @> '{
  "formula_version":2,"basis_kopeks":82400,"stage_budget_kopeks":2472,"budget_basis_kopeks":77456,
  "cap_kopeks":19364,"reserve_kopeks":4500,"direct_kopeks":0,"total_kopeks":0,"rounding_kopeks":0
}', 'the whole captured catalogue funds the budget before any completion and the commercial quote funds the reserve');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select garage_check_work(:'wrap_w01',gen_random_uuid());
select garage_check_work(:'wrap_w02',gen_random_uuid());
select garage_check_work(:'wrap_w03',gen_random_uuid());
select garage_check_work(:'wrap_w04',gen_random_uuid());
select garage_check_work(:'wrap_heat',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select garage_check_work(:'wrap_prep',gen_random_uuid());

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_order_payroll(:'wrapping_order') as wrapping_payroll \gset
select pg_temp.payroll_assert(:'wrapping_payroll'::jsonb @> '{
  "direct_kopeks":12360,"total_kopeks":17300,"rounding_kopeks":-4,"additional_kopeks":0,"excess_kopeks":0,"people":[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","direct_kopeks":12360,"stage_kopeks":2472,
      "automatic_kopeks":14800,"kopeks":14800,"rounding_kopeks":-32},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","direct_kopeks":0,"stage_kopeks":2472,
      "automatic_kopeks":2500,"kopeks":2500,"rounding_kopeks":28}
  ]
}', 'round the combined automatic main and stage earnings per mechanic: '||:'wrapping_payroll');
select pg_temp.payroll_assert((select array_agg((line#>>'{people,0,payout_kopeks}')::integer order by (line->>'basis_kopeks')::integer)
  from jsonb_array_elements(:'wrapping_payroll'::jsonb->'lines') line)=array[960,1080,1320,9000],
  'each completed wrapping service has its own percentage in kopeks');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select garage_submit_work(:'wrapping_order',(select (work->>'version')::integer from jsonb_array_elements(garage_list_orders()) work
  where work->>'id'=:'wrapping_order'),gen_random_uuid(),'');
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_review_snapshot(:'wrapping_order') as review \gset
select pg_temp.payroll_assert(:'review'::jsonb->'payroll' @> '{
  "cap_kopeks":19364,"direct_kopeks":12360,"total_kopeks":17300,"rounding_kopeks":-4,
  "reserve_kopeks":4500,"additional_kopeks":7004
}', 'close review subtracts direct earnings from the main budget');
select garage_close_review(:'wrapping_order',(:'review'::jsonb->>'order_version')::integer,
  :'review'::jsonb->>'token',false,gen_random_uuid(),'');
select garage_order_payroll(:'wrapping_order') as closed_payroll \gset
select pg_temp.payroll_assert(:'closed_payroll'::jsonb @> '{
  "formula_version":2,"closed":true,"direct_kopeks":12360,"total_kopeks":17300,"rounding_kopeks":-4,
  "reserve_kopeks":4500,"additional_kopeks":7004,"history":[{"operation":"close"}]
}', 'closure stores the projected settlement');
select garage_save_commercial(:'wrapping_order',1,180000,'agreed');
select pg_temp.payroll_assert(garage_order_payroll(:'wrapping_order')=:'closed_payroll'::jsonb,
  'a commercial revision leaves the closed payroll and its reserve fixed');

select garage_create_order('Mixed payroll work','VG02','manager',
  '[{"work_code":"W01"},{"work_code":"W02"},{"work_code":"W19","options":{"tint_percent":15}}]',
  gen_random_uuid())->>'order_id' as mixed_order \gset
select id as mixed_wrapping from garage_order_tasks where order_id=:'mixed_order' and work_code='W01' \gset
select id as mixed_tint from garage_order_tasks where order_id=:'mixed_order' and work_code='W19' \gset
select id as mixed_prep from garage_order_tasks where order_id=:'mixed_order' and work_code='OPS_PREP' \gset
select id as mixed_heat from garage_order_tasks where order_id=:'mixed_order' and work_code='OPS_HEAT' \gset

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select garage_check_work(:'mixed_wrapping',gen_random_uuid());
select garage_check_work(:'mixed_tint',gen_random_uuid());
select garage_check_work(:'mixed_prep',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select garage_check_work(:'mixed_wrapping',gen_random_uuid());
select garage_check_work(:'mixed_prep',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
select garage_check_work(:'mixed_heat',gen_random_uuid());

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_order_payroll(:'mixed_order') as mixed_payroll \gset
select pg_temp.payroll_assert(:'mixed_payroll'::jsonb @> '{
  "basis_kopeks":25600,"stage_budget_kopeks":480,"budget_basis_kopeks":24640,"cap_kopeks":6160,
  "direct_kopeks":4520,"total_kopeks":5100,"rounding_kopeks":52,"excess_kopeks":0,"people":[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","direct_kopeks":2760,"stage_kopeks":132,
      "automatic_kopeks":2900,"kopeks":2900,"rounding_kopeks":8},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","direct_kopeks":1760,"stage_kopeks":132,
      "automatic_kopeks":1900,"kopeks":1900,"rounding_kopeks":8},
    {"mechanic_id":"00000000-0000-4000-8000-000000000004","direct_kopeks":0,"stage_kopeks":264,
      "automatic_kopeks":300,"kopeks":300,"rounding_kopeks":36}
  ]
}', 'pending wrapping reserves stage budget, completed wrapping pays stages, and tint pays only main earnings: '||:'mixed_payroll');
select pg_temp.payroll_assert(jsonb_array_length(:'mixed_payroll'::jsonb->'lines')=2
  and (:'mixed_payroll'::jsonb->'lines') @> jsonb_build_array(
    jsonb_build_object('task_id',:'mixed_wrapping','basis_kopeks',8800,'people','[
      {"mechanic_id":"00000000-0000-4000-8000-000000000002","payout_kopeks":1320},
      {"mechanic_id":"00000000-0000-4000-8000-000000000003","payout_kopeks":1760}]'::jsonb),
    jsonb_build_object('task_id',:'mixed_tint','basis_kopeks',9600,'wrapping',false,'people','[
      {"mechanic_id":"00000000-0000-4000-8000-000000000002","payout_kopeks":1440}]'::jsonb)
  ), 'both main mechanics receive their own percentage of the same Price');

select garage_save_order_payroll(:'mixed_order',:'mixed_payroll'::jsonb->>'token',
  '{00000000-0000-4000-8000-000000000002,00000000-0000-4000-8000-000000000003}',
  '{00000000-0000-4000-8000-000000000004}',
  '[{"mechanic_id":"00000000-0000-4000-8000-000000000002","kopeks":80}]',
  null,null,gen_random_uuid()) as corrected_payroll \gset
select pg_temp.payroll_assert(:'corrected_payroll'::jsonb @> '{
  "direct_kopeks":1760,"total_kopeks":2280,"rounding_kopeks":44,"people":[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","direct_kopeks":0,"stage_kopeks":80,
      "automatic_kopeks":2900,"override_kopeks":80,"kopeks":80,"rounding_kopeks":0},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","kopeks":1900,"rounding_kopeks":8},
    {"mechanic_id":"00000000-0000-4000-8000-000000000004","kopeks":300,"rounding_kopeks":36}
  ]
}', 'a manual total below the known stage allowance is entirely stage pay: '||:'corrected_payroll');
select garage_save_order_payroll(:'mixed_order',:'corrected_payroll'::jsonb->>'token',
  '{00000000-0000-4000-8000-000000000002,00000000-0000-4000-8000-000000000003}',
  '{00000000-0000-4000-8000-000000000004}','[]',null,null,gen_random_uuid());

select garage_pay_save_amounts(:'mixed_wrapping',0,
  '[{"mechanic_id":"00000000-0000-4000-8000-000000000002","kopeks":3101},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","kopeks":2250}]','',false,gen_random_uuid());
select garage_order_payroll(:'mixed_order') as manual_share_payroll \gset
select pg_temp.payroll_assert(:'manual_share_payroll'::jsonb @> '{
  "stage_budget_kopeks":480,"cap_kopeks":6160,"direct_kopeks":6791,"total_kopeks":6751,
  "rounding_kopeks":-40,"excess_kopeks":631,"people":[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","direct_kopeks":4541,"stage_kopeks":0,
      "automatic_kopeks":4501,"kopeks":4501,"rounding_kopeks":-40},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","direct_kopeks":2250,"stage_kopeks":0,
      "automatic_kopeks":2250,"kopeks":2250,"rounding_kopeks":0}
  ]
}', 'saved task shares are exact and excluded from stage accrual even above the main budget: '||:'manual_share_payroll');

select garage_save_mechanic_rate('00000000-0000-4000-8000-000000000003',
  (now() at time zone 'Europe/Minsk')::date,1500,2000,gen_random_uuid());
select garage_create_order('Two half-ruble earnings','VG03','manager',
  '[{"work_code":"W19","options":{"tint_percent":15}}]',gen_random_uuid())->>'order_id' as half_ruble_order \gset
select id as half_ruble_tint from garage_order_tasks where order_id=:'half_ruble_order' and work_code='W19' \gset
select garage_save_commercial(:'half_ruble_order',0,null,'agreed');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select garage_check_work(:'half_ruble_tint',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select garage_check_work(:'half_ruble_tint',gen_random_uuid());
select garage_submit_work(:'half_ruble_order',(select version from garage_orders where id=:'half_ruble_order'),gen_random_uuid(),'');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_review_snapshot(:'half_ruble_order') as half_ruble_review \gset
select pg_temp.payroll_assert(:'half_ruble_review'::jsonb->'payroll' @> '{
  "direct_kopeks":2100,"total_kopeks":2200,"rounding_kopeks":100,"people":[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","direct_kopeks":1050,"stage_kopeks":0,
      "automatic_kopeks":1100,"kopeks":1100,"rounding_kopeks":50},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","direct_kopeks":1050,"stage_kopeks":0,
      "automatic_kopeks":1100,"kopeks":1100,"rounding_kopeks":50}
  ],"lines":[{"basis_kopeks":7000,"wrapping":false,"people":[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","payout_kopeks":1050},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","payout_kopeks":1050}
  ]}]
}', 'two mechanics each earning 10.50 BYN receive 11 BYN apiece in the close preview');
select garage_close_review(:'half_ruble_order',(:'half_ruble_review'::jsonb->>'order_version')::integer,
  :'half_ruble_review'::jsonb->>'token',false,gen_random_uuid(),'');
select garage_order_payroll(:'half_ruble_order') as half_ruble_closed \gset
select pg_temp.payroll_assert(:'half_ruble_closed'::jsonb @> '{"closed":true,"history":[{"operation":"close"}]}'
  and (:'half_ruble_closed'::jsonb - array['closed','history','token','version'])
    = ((:'half_ruble_review'::jsonb->'payroll') - array['closed','history','token','version']),
  'closing persists the individually rounded payroll from the close preview');
reset role;
rollback;
