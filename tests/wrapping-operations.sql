-- Exercise wrapping stages with the actual team, close, payroll, and act contracts.
begin;
create function pg_temp.ops_assert(ok boolean, message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Wrapping operations: %', message; end if; end $$;

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_create_order('Ops tint only','VG02','manager','[{"work_code":"W19","options":{"tint_percent":15}}]',gen_random_uuid())->>'order_id' as tint \gset
select pg_temp.ops_assert((select count(*)=1 and min(work_code)='W19' from garage_order_tasks where order_id=:'tint'),'tint has no wrapping stages');

select garage_create_order('Ops owner','VG02','owner',
  '[{"work_code":"W01","assigned_to":"00000000-0000-4000-8000-000000000002"},{"work_code":"W02","assigned_to":"00000000-0000-4000-8000-000000000002"}]',
  gen_random_uuid())->>'order_id' as private \gset
select pg_temp.ops_assert((select count(*)=2 and bool_and(assigned_to='00000000-0000-4000-8000-000000000002')
  from garage_order_tasks where order_id=:'private' and work_code in ('OPS_PREP','OPS_HEAT')),'manual owner wrapping adds each stage once and makes them available to its mechanic');

select garage_create_order('Ops shared','VG02','manager','[{"work_code":"W01"}]',gen_random_uuid())->>'order_id' as shared \gset
select id as prep from garage_order_tasks where order_id=:'shared' and work_code='OPS_PREP' \gset
select id as heat from garage_order_tasks where order_id=:'shared' and work_code='OPS_HEAT' \gset
select id as film from garage_order_tasks where order_id=:'shared' and work_code='W01' \gset
select pg_temp.ops_assert((select count(*)=3 from garage_order_tasks where order_id=:'shared'),'shared wrapping checklist completed on create');
select garage_edit_order(:'shared',1,'{"vehicle":"Ops shared edited","vehicle_group_code":"VG02"}',
  jsonb_build_array(jsonb_build_object('id',:'film','work_code','W01')),gen_random_uuid());
select pg_temp.ops_assert((select count(*)=2 from garage_order_tasks where order_id=:'shared'
  and status='pending' and id in (:'prep',:'heat')),'editing scope retains the stage identities');

select garage_create_order('Ops removable','VG02','manager','[{"work_code":"W09"}]',gen_random_uuid())->>'order_id' as removable \gset
select garage_edit_order(:'removable',1,'{"vehicle":"Ops removable","vehicle_group_code":"VG02"}',
  '[{"work_code":"W19","options":{"tint_percent":15}}]',gen_random_uuid());
select pg_temp.ops_assert((select count(*)=1 and min(work_code)='W19' from garage_order_tasks
  where order_id=:'removable' and status<>'cancelled'),'changing wrapping to tint retires unstarted stages');

select garage_save_task_pricing(:'film',0,112500,'',gen_random_uuid());
select garage_save_commercial(:'shared',0,null,'agreed');
select garage_save_mechanic_rate('00000000-0000-4000-8000-000000000002',(now() at time zone 'Europe/Minsk')::date,2500,
  (select (existing->>'rate_bp')::integer from jsonb_array_elements(garage_mechanic_rates()) existing
    where existing->>'mechanic_id'='00000000-0000-4000-8000-000000000002'
      and (existing->>'effective_date')::date=(now() at time zone 'Europe/Minsk')::date),gen_random_uuid());

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.ops_assert((select jsonb_array_length(o->'tasks')=3 from jsonb_array_elements(garage_list_orders()) o
  where o->>'id'=:'shared'),'mechanic sees the same shared checklist');
select garage_check_work(:'film',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select garage_check_work(:'prep',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
select garage_check_work(:'heat',gen_random_uuid());
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.ops_assert(jsonb_array_length(garage_order_financials(:'shared')->'tasks')=1
  and garage_order_financials(:'shared')->>'effective_total_kopeks'='112500','payroll stages do not affect gross quote');
select pg_temp.ops_assert((select not exists(select from jsonb_array_elements(garage_pay_worklist()) x
  where x->>'task_id' in (:'prep',:'heat'))),'no separate compensation items');
select pg_temp.ops_assert(garage_order_payroll(:'shared')->'prep_ids'='["00000000-0000-4000-8000-000000000003"]'
  and garage_order_payroll(:'shared')->'heat_ids'='["00000000-0000-4000-8000-000000000004"]'
  and garage_order_payroll(:'shared')->'people' @> '[
    {"mechanic_id":"00000000-0000-4000-8000-000000000002","direct_kopeks":400,"stage_kopeks":0,
      "automatic_kopeks":400,"kopeks":400,"rounding_kopeks":0},
    {"mechanic_id":"00000000-0000-4000-8000-000000000003","direct_kopeks":0,"stage_kopeks":48,
      "automatic_kopeks":0,"kopeks":0,"rounding_kopeks":-48},
    {"mechanic_id":"00000000-0000-4000-8000-000000000004","direct_kopeks":0,"stage_kopeks":48,
      "automatic_kopeks":0,"kopeks":0,"rounding_kopeks":-48}]',
    'standalone stage earnings on the captured 20.01 BYN catalogue price round down to zero');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select garage_submit_work(:'shared',(select version from garage_orders where id=:'shared'),gen_random_uuid(),'');
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select garage_review_snapshot(:'shared') as review \gset
select garage_close_review(:'shared',(:'review'::jsonb->>'order_version')::integer,:'review'::jsonb->>'token',false,gen_random_uuid(),'');
select pg_temp.ops_assert(garage_order_payroll(:'shared') @> '{"total_kopeks":400,"rounding_kopeks":-96}'
  and garage_order_payroll(:'shared')#>>'{history,0,operation}'='close','closure freezes one payroll calculation');
reset role;
select pg_temp.ops_assert(garage_act.price_quote(:'shared')->'allocated'=jsonb_build_object(:'film',112500),
  'act quote only contains completed billed service');

rollback;
