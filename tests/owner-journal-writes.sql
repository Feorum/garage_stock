-- Synthetic owner finance journal tests. All accounts, acts and money roll back.
begin;

create function pg_temp.journal_check(ok boolean,label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Owner journal: %',label; end if;
end $$;

create function pg_temp.journal_reject(query_text text,expected text) returns void language plpgsql as $$
begin
  begin
    execute query_text;
  exception when others then
    if sqlstate=expected then return; end if;
    raise;
  end;
  raise exception 'Expected % for %',expected,query_text;
end $$;

create function pg_temp.journal_id(n integer) returns uuid language sql immutable as $$
  select ('9fe00000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid
$$;
create function pg_temp.bank_line(n integer,revision integer,amount integer) returns jsonb language sql immutable as $$
  select jsonb_build_object('order_id',pg_temp.journal_id(n),'expected_version',revision,'amount_kopeks',amount)
$$;
create function pg_temp.journal_post(action text,draft jsonb,reason text,request_id uuid) returns jsonb language sql as $$
  select public.garage_journal_apply(action,draft,public.garage_journal_preview(action,draft)->>'token',reason,request_id)
$$;

insert into public.garage_orders(id,vehicle,vehicle_group_code,vin,source,status,closed_at,created_by)
  select pg_temp.journal_id(n),'Journal fixture '||n,'VG02','TEST-VIN','manager','closed',
    '2025-12-29T10:00Z','00000000-0000-4000-8000-000000000001' from generate_series(1,3) n;
insert into garage_act.reserved_numbers(number) select (834000+n)||'/12' from generate_series(1,3) n;
insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
  select pg_temp.journal_id(n),(834000+n)||'/12','TEST','2025-12-01','2025-12-29','TEST-VIN',
    jsonb_build_object('agreed_total_kopeks',case n when 1 then 120000 when 2 then 80000 else 10000 end)
  from generate_series(1,3) n;
insert into garage_custom.orders(id,owner_id,vehicle,services,visit_date,status,customer_kopeks,payments,allocations)
  values(pg_temp.journal_id(4),'00000000-0000-4000-8000-000000000004',
    'Private journal fixture','Fixture','2025-12-29','closed',25430,'[]','[]');
update public.profiles set role='admin',active=true where id='00000000-0000-4000-8000-000000000004';
update public.profiles set role='mechanic',active=true
  where id in ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003');

set local role anon;
select pg_temp.journal_reject($q$select public.garage_journal_preview('cash_add','{}')$q$,'42501');
select pg_temp.journal_reject($q$select public.garage_journal_apply('cash_add','{}','',null,gen_random_uuid())$q$,'42501');

set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.journal_reject($q$select public.garage_journal_preview('cash_add','{}')$q$,'42501');
select pg_temp.journal_reject($q$select public.garage_journal_apply('cash_add','{}','',null,gen_random_uuid())$q$,'42501');
select pg_temp.journal_reject($q$select * from garage_journal.expenses$q$,'42501');
select pg_temp.journal_reject($q$select * from garage_journal.audit$q$,'42501');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.journal_reject($q$select * from garage_journal.expense_payments$q$,'42501');
select pg_temp.journal_reject($q$select garage_cash.archive_movement(null,'Fixture')$q$,'42501');
select pg_temp.journal_reject($q$select garage_act.archive_alfort_receipt(null)$q$,'42501');

do $$
declare
  draft jsonb:=jsonb_build_object('kind','mechanic','moved_on','2026-01-02','amount_kopeks',12000,
    'method','cash','order_id',pg_temp.journal_id(1),'custom',false,'mechanic_id','00000000-0000-4000-8000-000000000002',
    'note','Synthetic payout','confirmed_from_source',false);
  payout_id uuid:=pg_temp.journal_id(11);
  replacement_id uuid:=pg_temp.journal_id(12);
  preview jsonb;
  result jsonb;
  extra jsonb;
begin
  preview:=public.garage_journal_preview('cash_add',draft);
  perform pg_temp.journal_check(preview->'before'='null' and preview->'after'->>'amount_kopeks'='12000'
    and preview->'impact'->'money_by_period'->0 @> '{"period_start":"2026-01-01","net_delta_kopeks":"-12000"}',
    'payout preview: before, after and January cash impact');
  perform pg_temp.journal_check(public.garage_cash_movements('2026-01-01')='[]','payout preview leaves no actual cash');
  result:=public.garage_journal_apply('cash_add',draft,preview->>'token',null,payout_id);
  perform pg_temp.journal_check(result->>'id'=payout_id::text and
    public.garage_journal_apply('cash_add',draft,preview->>'token',null,payout_id)=result,
    'identical replay returns saved response');
  perform pg_temp.journal_reject(format('select public.garage_journal_apply(%L,%L,%L,null,%L)','cash_add',
    draft||'{"amount_kopeks":12001}',preview->>'token',payout_id),'22023');
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000004',true);
  perform pg_temp.journal_reject(format('select public.garage_journal_apply(%L,%L,%L,null,%L)','cash_add',
    draft,preview->>'token',payout_id),'22023');
  perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  perform pg_temp.journal_reject(format('select public.garage_void_cash_movement(%L,%L)',payout_id,'Direct bypass'),'55000');

  draft:=draft||jsonb_build_object('id',payout_id,'amount_kopeks',15000);
  preview:=public.garage_journal_preview('cash_replace',draft);
  perform pg_temp.journal_check(preview->'before'->>'amount_kopeks'='12000' and preview->'after'->>'amount_kopeks'='15000'
    and preview->>'reason_required'='true'
    and preview->'impact'->'money_by_period'->0 @> '{"outflow_before_kopeks":"12000","outflow_after_kopeks":"15000","net_delta_kopeks":"-3000"}',
    'replacement preview affects only posted payout and net movement');
  perform pg_temp.journal_reject(format('select public.garage_journal_apply(%L,%L,%L,null,%L)','cash_replace',
    draft,preview->>'token',replacement_id),'22023');
  perform pg_temp.journal_check(jsonb_array_length(public.garage_cash_movements('2026-01-01'))=1,'missing reason rolls back replacement');
  perform pg_temp.journal_reject(format('select public.garage_journal_apply(%L,%L,%L,%L,%L)','cash_replace',
    draft||'{"moved_on":"2025-12-31"}',preview->>'token','Wrong month',replacement_id),'40001');
  perform pg_temp.journal_check(public.garage_cash_movements('2025-12-01')='[]','stale confirmation rolls back a changed target month');
  result:=public.garage_journal_apply('cash_replace',draft,preview->>'token','Corrected receipt',replacement_id);
  perform pg_temp.journal_check(result->>'source_id'=payout_id::text and result->>'replacement_id'=replacement_id::text,
    'correction preserves both identifiers');
  perform pg_temp.journal_check(public.garage_journal_apply('cash_replace',draft,preview->>'token','Corrected receipt',replacement_id)=result,
    'correction can be retried after old movement is archived');
  extra:=public.garage_cash_movements('2026-01-01');
  perform pg_temp.journal_check(jsonb_array_length(extra)=2 and (select sum((x->>'amount_kopeks')::integer)
    from jsonb_array_elements(extra) x where x->>'voided_at' is null)=15000,
    'one current payout and one historical payout');
  perform pg_temp.journal_reject(format('select public.garage_journal_apply(%L,%L,%L,%L,%L)','cash_replace',
    draft,preview->>'token','Other window',pg_temp.journal_id(13)),'40001');

  draft:=(draft-'id')||'{"kind":"mechanic_unpaid","amount_kopeks":0,"method":"none","moved_on":"2025-12-31"}';
  perform pg_temp.journal_post('cash_add',draft,null,pg_temp.journal_id(14));
  perform pg_temp.journal_check(public.garage_cash_movements('2025-12-01')->0->>'kind'='mechanic_unpaid',
    'pending payout remains an explicit zero-motion mark');
end $$;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
select pg_temp.journal_check(public.garage_my_cash_payouts()->0->>'amount_kopeks'='15000'
  and jsonb_array_length(public.garage_my_cash_payouts())=1
  and jsonb_array_length(public.garage_my_unpaid_marks())=1,'only active own payout and pending mark visible');
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000003';
select pg_temp.journal_check(public.garage_my_cash_payouts()='[]' and public.garage_my_unpaid_marks()='[]',
  'other mechanic cannot see the payout or mark');

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select public.garage_save_act_payment(pg_temp.journal_id(2),0,'bank_byn','unpaid');
select public.garage_save_act_payment(pg_temp.journal_id(3),0,'cash','unpaid');
do $$
declare
  receipt_id uuid:=pg_temp.journal_id(21);
  replacement_id uuid:=pg_temp.journal_id(22);
  void_id uuid:=pg_temp.journal_id(23);
  draft jsonb:=jsonb_build_object('received_on','2026-01-02','confirm_alfort',true,
    'amount_kopeks',200000,'lines',jsonb_build_array(pg_temp.bank_line(1,0,120000),pg_temp.bank_line(2,1,80000)));
  preview jsonb;
  replacement jsonb;
  result jsonb;
  unpaid jsonb;
begin
  perform pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','bank_add',
    draft||'{"amount_kopeks":199999}'),'22023');
  preview:=public.garage_journal_preview('bank_add',draft);
  perform pg_temp.journal_check(public.garage_alfort_receipts()='[]' and
    preview->'impact'->'money_by_period'->0 @> '{"received_delta_kopeks":"200000"}',
    'one previewed bank inflow across two acts');
  result:=public.garage_journal_apply('bank_add',draft,preview->>'token',null,receipt_id);
  perform pg_temp.journal_check(result->>'id'=receipt_id::text and jsonb_array_length(public.garage_alfort_receipts())=1,
    'bank batch written once');
  perform pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','act_mark',
    pg_temp.bank_line(1,1,120000)-'amount_kopeks'||'{"channel":"bank_byn","status":"unpaid"}'::jsonb),'55000');
  perform pg_temp.journal_reject(format('select public.garage_cancel_alfort_receipt(%L)',receipt_id),'55000');

  replacement:=draft||jsonb_build_object('id',receipt_id,'received_on','2025-12-31',
    'lines',jsonb_build_array(pg_temp.bank_line(1,1,120000),pg_temp.bank_line(2,2,80000)));
  perform pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','bank_replace',
    replacement||jsonb_build_object('amount_kopeks',130000,'lines',
      jsonb_build_array(pg_temp.bank_line(1,1,120000),pg_temp.bank_line(3,1,10000)))),'40001');
  perform pg_temp.journal_check(public.garage_alfort_receipts()->0->>'cancelled'='false',
    'invalid overlapping replacement leaves its previous receipt active');

  preview:=public.garage_journal_preview('bank_replace',replacement);
  perform pg_temp.journal_check(preview->'impact'->'money_by_period' @>
      '[{"period_start":"2025-12-01","received_delta_kopeks":"200000"},{"period_start":"2026-01-01","received_delta_kopeks":"-200000"}]',
    'moving a bank receipt transfers one total between months');
  result:=public.garage_journal_apply('bank_replace',replacement,preview->>'token','Date on original statement',replacement_id);
  perform pg_temp.journal_check(result->>'id'=replacement_id::text and result->>'source_id'=receipt_id::text
    and result->'after'->'lines'->0->>'prior_status'='unknown' and result->'after'->'lines'->1->>'prior_status'='unpaid',
    'replacement preserves original marks for a later full cancellation');

  draft:=jsonb_build_object('id',replacement_id);
  result:=pg_temp.journal_post('bank_void',draft,'Reversed by bank',void_id);
  perform pg_temp.journal_check(result->>'id'=replacement_id::text and result->'after'->>'cancelled'='true',
    'full receipt cancellation is confirmed');
  select value into unpaid from jsonb_array_elements(public.garage_act_payments())
    where value->>'order_id'=pg_temp.journal_id(2)::text;
  perform pg_temp.journal_check(unpaid @> '{"status":"unpaid","channel":"bank_byn","amount_kopeks":80000,"version":5}'
    and public.garage_act_payments() @> jsonb_build_array(jsonb_build_object('order_id',pg_temp.journal_id(1),
      'status','unknown','channel','unknown','amount_kopeks',120000,'version',4)),
    'both original marks and frozen issued amounts survive replacement and cancellation');
  perform pg_temp.journal_check((select bool_and((item->>'cancelled')::boolean)
    from jsonb_array_elements(public.garage_alfort_receipts()) item),
    'neither archived bank amount stays in active money');

  draft:=jsonb_build_object('order_id',pg_temp.journal_id(1),'expected_version',4,'channel','bank_byn','status','unpaid');
  result:=pg_temp.journal_post('act_mark',draft,'Reconciled with statement',pg_temp.journal_id(24));
  perform pg_temp.journal_check(result->>'version'='5' and result->'impact'->'money_by_period'='[]',
    'editing an act mark does not create dated money after cancellation');
  perform pg_temp.journal_reject(format('select public.garage_save_act_payment(%L,5,%L,%L)',
    pg_temp.journal_id(1),'bank_byn','paid'),'55000');
end $$;

do $$
declare
  expense_id uuid:=pg_temp.journal_id(31);
  payment_id uuid:=pg_temp.journal_id(32);
  draft jsonb:=jsonb_build_object('period_start','2025-12-01','category','tax','title','Synthetic withholding',
    'source','Fixture statement','amount_kopeks',null,'expected_version',0);
  expense_draft jsonb;
  preview jsonb;
  result jsonb;
begin
  result:=pg_temp.journal_post('expense_save',draft,null,expense_id);
  perform pg_temp.journal_check(result->'after' @> '{"amount_kopeks":null,"version":1,"payments_complete":false}',
    'unknown tax is distinct from explicit zero and starts incomplete');
  expense_draft:=draft||jsonb_build_object('id',expense_id,'expected_version',1,'amount_kopeks',13500);
  result:=pg_temp.journal_post('expense_save',expense_draft,'Accrual from fixture notice',pg_temp.journal_id(33));
  perform pg_temp.journal_check(result->'after' @> '{"amount_kopeks":13500,"version":2,"paid_kopeks":"0"}',
    'editing tax creates no cash payment');
  expense_draft:=expense_draft||'{"expected_version":2,"payments_complete":true}';
  preview:=public.garage_journal_preview('expense_save',expense_draft);

  draft:=jsonb_build_object('kind','other','moved_on','2026-01-09','amount_kopeks',9000,'method','bank_byn','custom',false,
    'note','Fixture tax payment','confirmed_from_source',false,'expense_id',expense_id);
  result:=pg_temp.journal_post('cash_add',draft,null,payment_id);
  perform pg_temp.journal_check(result->'impact'->'expenses'->0->'after'
    @> '{"paid_kopeks":"9000","amount_kopeks":13500,"payments_complete":false,"version":3}'
    and result->'impact'->'money_by_period'->0 @> '{"period_start":"2026-01-01","outflow_delta_kopeks":"9000"}',
    'tax payment updates reconciliation, leaves accrual unchanged, and books January cash once');
  perform pg_temp.journal_reject(format('select public.garage_journal_apply(%L,%L,%L,%L,%L)','expense_save',
    expense_draft,preview->>'token','Before new payment',pg_temp.journal_id(34)),'40001');

  expense_draft:=expense_draft||'{"expected_version":3}';
  result:=pg_temp.journal_post('expense_save',expense_draft,'Checked all payments',pg_temp.journal_id(34));
  perform pg_temp.journal_check(result->'after' @> '{"payments_complete":true,"version":4}'
    and (result->'after'->>'amount_kopeks')::bigint-(result->'after'->>'paid_kopeks')::bigint=4500,
    'verified tax balance is 45 BYN');
  perform pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','expense_void',
    jsonb_build_object('id',expense_id,'expected_version',4)),'55000');
end $$;

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000004';
select pg_temp.journal_check(
  not exists (select from jsonb_array_elements(public.garage_cash_movements('2026-01-01')) m
    where m->>'id'=pg_temp.journal_id(32)::text) and
  public.garage_journal_preview('cash_add',jsonb_build_object('kind','other','moved_on','2026-01-09',
    'amount_kopeks',100,'method','bank_byn','custom',false,'confirmed_from_source',false))
    ->'impact'->'money_by_period'->0->>'outflow_before_kopeks'='15000',
  'legacy money and preview totals both exclude linked expenses belonging to another owner');
select pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','cash_void',
  jsonb_build_object('id',pg_temp.journal_id(32))),'22023');
select pg_temp.journal_reject(format('select public.garage_void_cash_movement(%L,%L)',
  pg_temp.journal_id(32),'Other owner'),'22023');
select pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','expense_void',
  jsonb_build_object('id',pg_temp.journal_id(31),'expected_version',4)),'22023');
select pg_temp.journal_post('cash_add',jsonb_build_object('kind','customer_cash','moved_on','2025-12-29','amount_kopeks',25430,
  'method','cash','order_id',pg_temp.journal_id(4),'custom',true,'confirmed_from_source',false),null,pg_temp.journal_id(41));

set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select pg_temp.journal_reject(format('select public.garage_journal_preview(%L,%L)','cash_void',
  jsonb_build_object('id',pg_temp.journal_id(41))),'22023');
select pg_temp.journal_post('cash_void',jsonb_build_object('id',pg_temp.journal_id(32)),
  'Tax payment entered against wrong period',pg_temp.journal_id(35));
select pg_temp.journal_post('expense_void',jsonb_build_object('id',pg_temp.journal_id(31),'expected_version',5),
  'Fixture expense canceled',pg_temp.journal_id(36));

reset role;
select pg_temp.journal_check((select count(*)=1 from garage_journal.audit
    where source_id=pg_temp.journal_id(11) and replacement_id=pg_temp.journal_id(12)
      and action='cash_replace' and before_data->>'amount_kopeks'='12000' and after_data->>'amount_kopeks'='15000'
      and reason='Corrected receipt')
  and (select count(*)=2 from garage_journal.audit where source_id=pg_temp.journal_id(31)
    and action='expense_payment_change')
  and (select count(*)=1 from garage_journal.expense_payments where movement_id=pg_temp.journal_id(32)
    and expense_id=pg_temp.journal_id(31))
  and (select voided_at is not null and version=6 from garage_journal.expenses where id=pg_temp.journal_id(31)),
  'audit is append-only across corrections, payment linkage and archive');
rollback;
