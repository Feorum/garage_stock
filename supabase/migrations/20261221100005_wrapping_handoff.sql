begin;

-- Keep the checklist and the private remainder flag on actual services only.
create or replace function public.garage_vehicle_view(p_order jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  with old as materialized (
    select garage_board.garage_vehicle_view(jsonb_set(p_order,'{tasks}',coalesce((
      select jsonb_agg(item) from jsonb_array_elements(p_order->'tasks') item
      where item->>'work_code' not in ('OPS_PREP','OPS_HEAT')), '[]'::jsonb))) as info,
      garage_board.can_submit((p_order->>'id')::uuid) as can_submit
  )
  select old.info||jsonb_build_object('can_submit',old.can_submit,
    'handed_by',case when public.garage_is_owner() or v.handed_by=auth.uid() then v.handed_by end,
    'return_note',case when v.origin='inline' and v.handed_by=auth.uid() then v.return_note else old.info->>'return_note' end,
    'can_close',(old.info->>'can_close')::boolean and (v.state='review' or not garage_board.has_check(o.id)) is true)||
    case when old.can_submit and public.garage_can_view_order(o.id) then
      jsonb_build_object('has_unfinished_work',exists(select from public.garage_order_tasks
        where order_id=o.id and work_code not in ('OPS_PREP','OPS_HEAT')
          and status in ('pending','in_progress','blocked')))
    else '{}'::jsonb end
  from public.garage_orders o left join public.garage_vehicle_visits v on v.order_id=o.id
    cross join old
  where o.id=(p_order->>'id')::uuid
$$;

create or replace function garage_board.review_snapshot(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set timezone='UTC' as $$
declare parent public.garage_orders%rowtype; prior garage_payroll.revisions%rowtype;
  financials jsonb; payroll jsonb; projected jsonb; fingerprint jsonb;
  active_tasks integer; completed_tasks integer; missing boolean;
begin
  perform garage_payroll.require_owner();
  select * into parent from public.garage_orders where id=p_order_id and deleted_at is null;
  if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;

  financials:=public.garage_order_financials(p_order_id);
  payroll:=public.garage_order_payroll(p_order_id);
  select count(*) filter(where status<>'cancelled'),count(*) filter(where status='completed')
    into active_tasks,completed_tasks from public.garage_order_tasks
    where order_id=p_order_id and work_code not in ('OPS_PREP','OPS_HEAT');
  if financials->>'currency' is distinct from 'BYN'
     or jsonb_typeof(financials->'tasks') is distinct from 'array'
     or jsonb_array_length(financials->'tasks') is distinct from active_tasks
     or jsonb_typeof(payroll->'applicable') is distinct from 'boolean'
     or ((payroll->>'applicable')::boolean and (
        jsonb_typeof(payroll->'lines') is distinct from 'array'
        or jsonb_array_length(payroll->'lines') is distinct from completed_tasks)) then
    raise exception using errcode='55000',message='The order review could not be calculated.';
  end if;
  if parent.status='published' then
    if (payroll->>'applicable')::boolean is not true then
      raise exception using errcode='55000',message='Payroll could not be calculated for the review.';
    end if;
    select * into prior from garage_payroll.revisions where order_id=p_order_id order by version desc limit 1;
    projected:=garage_payroll.closing_projection(p_order_id,prior);
    -- Retain the open payroll view's editing token and metadata. Surface the
    -- money that would actually be captured by this close.
    payroll:=payroll||(projected-'closed');
  end if;
  missing:=exists(select from garage_board.wrapping_transition where order_id=p_order_id and needs_review)
    or financials->>'effective_total_kopeks' is null
    or exists(select from jsonb_array_elements(financials->'tasks') t where t->>'effective_kopeks' is null)
    or ((payroll->>'applicable')::boolean and (
      payroll->'missing_rates'<>'[]'::jsonb or payroll->'missing_prices'<>'[]'::jsonb
      or payroll->>'basis_kopeks' is null or payroll->>'total_kopeks' is null));

  fingerprint:=jsonb_build_object('order_id',parent.id,'order_version',parent.version,'status',parent.status,
    'financials',financials,'payroll',payroll,'requires_acknowledgement',missing,
    'visit',(select to_jsonb(v) from public.garage_vehicle_visits v where v.order_id=p_order_id),
    'tasks',(select jsonb_agg(to_jsonb(t) order by t.id) from public.garage_order_tasks t where t.order_id=p_order_id),
    'participants',(select jsonb_agg(to_jsonb(m) order by m.id)
      from public.garage_task_participants m join public.garage_order_tasks t on t.id=m.task_id where t.order_id=p_order_id),
    'completions',(select jsonb_agg(to_jsonb(c) order by c.task_id)
      from public.garage_task_completions c where c.order_id=p_order_id),
    'people',(select jsonb_agg(to_jsonb(p) order by p.id) from garage_board.review_people(p_order_id) p));
  return jsonb_build_object('order_id',parent.id,'order_version',parent.version,'financials',financials,'payroll',payroll,
    'requires_acknowledgement',missing,'token',encode(sha256(convert_to(fingerprint::text,'UTF8')),'hex'));
end $$;

create or replace function garage_board.close_review(p_order_id uuid,p_expected_version integer,p_expected_token text,
    p_acknowledge_missing boolean,p_request_id uuid,p_note text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare parent public.garage_orders%rowtype; payload jsonb; receipt jsonb; review jsonb; stage text;
begin
  perform public.garage_lock_actor();
  perform garage_payroll.require_owner();
  if p_order_id is null or p_expected_version is null or p_expected_version<1
     or coalesce(p_expected_token,'')='' or p_acknowledge_missing is null or p_request_id is null then
    raise exception using errcode='22023',message='Review the order before closing it.';
  end if;
  payload:=jsonb_build_object('operation','close_review','order_id',p_order_id,'version',p_expected_version,
    'token',p_expected_token,'acknowledge_missing',p_acknowledge_missing,'note',p_note);
  receipt:=public.garage_begin_request(p_request_id,payload);
  if not public.garage_can_view_order(p_order_id) then
    raise exception using errcode='42501',message='Order unavailable.';
  end if;
  if receipt is not null then return receipt; end if;

  -- The parent serializes regular task, commercial and payroll writers.
  -- Payroll settings may already own the parent before taking a request lock.
  -- Use NOWAIT to avoid an inverted lock order if a request ID is reused.
  select * into parent from public.garage_orders where id=p_order_id and deleted_at is null for update nowait;
  if not found then raise exception using errcode='42501',message='Order unavailable.'; end if;
  select coalesce((select state from public.garage_vehicle_visits where order_id=p_order_id),'available') into stage;
  -- Preserve the existing close predicate for available visits from before the
  -- checklist workflow. A checklist contribution still requires a handoff.
  if parent.status<>'published' or parent.version<>p_expected_version
     or stage not in ('available','review')
     or (stage='available' and garage_board.has_check(p_order_id)) then
    raise exception using errcode='40001',message='The visit changed or cannot be closed in its current state.';
  end if;
  if exists(select from public.garage_order_tasks where order_id=p_order_id
      and status not in ('completed','cancelled') and (work_code not in ('OPS_PREP','OPS_HEAT') or status<>'pending'))
     or not exists(select from public.garage_order_tasks where order_id=p_order_id
      and status='completed' and work_code not in ('OPS_PREP','OPS_HEAT')) then
    raise exception using errcode='22023',message='Resolve remaining work before closing the order.';
  end if;

  perform p.id from public.profiles p join garage_board.review_people(p_order_id) r on r.id=p.id
    order by p.id for share of p nowait;
  -- Rate changes take the exclusive lock before inserting revisions, including
  -- a first rate for a mechanic. Read the review after acquiring these locks.
  perform pg_advisory_xact_lock_shared(1863854945,1);
  select garage_board.review_snapshot(p_order_id) into review;
  if review->>'token' is distinct from p_expected_token then
    raise exception using errcode='40001',message='The work or amounts changed. Review the current order.';
  end if;
  if (review->>'requires_acknowledgement')::boolean and not p_acknowledge_missing then
    raise exception using errcode='22023',message='Acknowledge the missing prices or rates before closing.';
  end if;

  -- An unused helper stage must not block closure or keep ALFORT pending.
  -- Retire it only after the owner has confirmed the exact review snapshot.
  with unused as (
    update public.garage_order_tasks set status='cancelled', version=version+1
      where order_id=p_order_id and work_code in ('OPS_PREP','OPS_HEAT') and status='pending'
      returning id
  )
  insert into public.garage_task_events(order_id,task_id,actor_id,action,note)
    select p_order_id,id,auth.uid(),'cancel','Этап не отмечен при закрытии заказа.' from unused;

  -- Give the existing transition its own receipt. A caller repeating this
  -- request must match the outer receipt, including the review and acknowledgement.
  receipt:=public.garage_vehicle_action(p_order_id,'close',p_expected_version,gen_random_uuid(),p_note);
  return public.garage_finish_request(p_request_id,payload,receipt);
exception when lock_not_available then
  raise exception using errcode='40001',message='The order is being updated. Review it again before closing.';
end $$;

-- Keep references in audit storage. Return exactly the same public projection
-- on first submission and on replay, including requests saved before upgrade.
create or replace function public.garage_begin_request(p_request_id uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_require_actor(); receipt public.garage_requests%rowtype;
begin
  if p_request_id is null then raise exception 'A request ID is required.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||':'||p_request_id::text,0));
  if exists(select from garage_board.removed_order_requests where
      request_hash=public.garage_sheet_hash(actor::text||':'||p_request_id::text))
    or exists(select from garage_board.removed_order_receipts where
      request_hash=public.garage_sheet_hash(actor::text||':'||p_request_id::text)) then
    raise exception using errcode='40001',message='The order was deleted.';
  end if;
  select * into receipt from public.garage_requests where actor_id=actor and request_id=p_request_id;
  if found then
    if receipt.payload is distinct from p_payload then raise exception 'This request ID was already used for a different operation.'; end if;
    return case when jsonb_typeof(receipt.response)='object' then receipt.response-'order_number' else receipt.response end;
  end if;
  return null;
end $$;

create or replace function public.garage_finish_request(p_request_id uuid, p_payload jsonb, p_response jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  insert into public.garage_requests(actor_id, request_id, payload, response) values (auth.uid(), p_request_id, p_payload, p_response);
  return case when jsonb_typeof(p_response)='object' then p_response-'order_number' else p_response end;
end $$;

insert into public.garage_schema_migrations(version) values('20261221100005');
notify pgrst,'reload schema';
commit;
