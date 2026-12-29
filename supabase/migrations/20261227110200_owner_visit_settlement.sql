begin;

create function garage_board.require_owned_visit(p_order_id uuid) returns void
language plpgsql stable set search_path=pg_catalog as $$
begin
  if exists(select from garage_board.owner_visits where order_id=p_order_id and owner_id is distinct from auth.uid()) then
    raise exception using errcode='42501',message='Order unavailable.';
  end if;
end $$;
revoke all on function garage_board.require_owned_visit(uuid) from public,anon,authenticated,service_role;

-- The public RPCs reach these readers through ownership-checked definer functions.
revoke all on function garage_pay.quote(text,jsonb,uuid),garage_pay.order_financials(uuid),
  garage_results.read_order(uuid,boolean) from public,anon,authenticated,service_role;

create or replace function garage_pay.commercial_quote(p_vehicle_group_code text,p_tasks jsonb,p_order_id uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog set timezone='Europe/Minsk' as $$
declare original jsonb; agreed bigint;
begin
  perform garage_board.require_owned_visit(p_order_id);
  original:=garage_pay.quote(p_vehicle_group_code,p_tasks,p_order_id);
  select agreed_total_kopeks into agreed from garage_pay.commercial_terms where order_id=p_order_id;
  if agreed is null then return original; end if;
  return original||jsonb_build_object('agreed_total_kopeks',agreed);
end $$;

alter function garage_pay.owner_review_prices(uuid[]) rename to review_prices_before_owner_creation;
revoke all on function garage_pay.review_prices_before_owner_creation(uuid[]) from public,anon,authenticated,service_role;
create function garage_pay.owner_review_prices(p_order_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if p_order_ids is null or cardinality(p_order_ids)>100 then
    return garage_pay.review_prices_before_owner_creation(p_order_ids);
  end if;
  return garage_pay.review_prices_before_owner_creation(array(select id from unnest(p_order_ids) as orders(id)
    where not exists(select from garage_board.owner_visits v where v.order_id=id and v.owner_id is distinct from auth.uid())));
end $$;
revoke all on function garage_pay.owner_review_prices(uuid[]) from public,anon,authenticated,service_role;
grant execute on function garage_pay.owner_review_prices(uuid[]) to authenticated;

alter function garage_pay.save_commercial(uuid,integer,bigint,text) rename to save_commercial_before_owner_creation;
revoke all on function garage_pay.save_commercial_before_owner_creation(uuid,integer,bigint,text) from public,anon,authenticated,service_role;
create function garage_pay.save_commercial(p_order_id uuid,p_expected_version integer,p_agreed_total_kopeks bigint,p_basis text)
returns integer language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform garage_board.require_owned_visit(p_order_id);
  return garage_pay.save_commercial_before_owner_creation(p_order_id,p_expected_version,p_agreed_total_kopeks,p_basis);
end $$;
revoke all on function garage_pay.save_commercial(uuid,integer,bigint,text) from public,anon,authenticated,service_role;
grant execute on function garage_pay.save_commercial(uuid,integer,bigint,text) to authenticated;

alter function garage_pay.save_task_pricing(uuid,integer,bigint,text,uuid) rename to save_task_before_owner_creation;
revoke all on function garage_pay.save_task_before_owner_creation(uuid,integer,bigint,text,uuid)
  from public,anon,authenticated,service_role;
create function garage_pay.save_task_pricing(p_task_id uuid,p_expected_version integer,p_override_kopeks bigint,
    p_private_comment text,p_request_id uuid) returns integer
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform garage_board.require_owned_visit((select order_id from public.garage_order_tasks where id=p_task_id));
  return garage_pay.save_task_before_owner_creation(p_task_id,p_expected_version,p_override_kopeks,p_private_comment,p_request_id);
end $$;
revoke all on function garage_pay.save_task_pricing(uuid,integer,bigint,text,uuid) from public,anon,authenticated,service_role;
grant execute on function garage_pay.save_task_pricing(uuid,integer,bigint,text,uuid) to authenticated;

create or replace function garage_pay.worklist() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object('task_id',i.task_id,'order_id',o.id,'order_number','',
      'vehicle',o.vehicle,'work_name',c.work_name,'options',t.options,'completed_at',c.completed_at)
      || garage_pay.price_fields(i.task_id,(f.net_amount*100)::bigint,f.vat_rate)
      || garage_pay.payout(i.task_id,(f.net_amount*100)::bigint)
      order by c.completed_at desc,i.task_id),'[]'::jsonb)
    from garage_pay.items i join public.garage_task_completions c on c.task_id=i.task_id
    join public.garage_orders o on o.id=c.order_id join public.garage_order_tasks t on t.id=i.task_id and t.status='completed'
    left join public.garage_task_financials f on f.task_id=i.task_id
    where not exists(select from garage_board.owner_visits v where v.order_id=o.id and v.owner_id<>auth.uid())
  );
end $$;

alter function garage_pay.history(uuid) rename to pay_history_before_owner_creation;
revoke all on function garage_pay.pay_history_before_owner_creation(uuid) from public,anon,authenticated,service_role;
create function garage_pay.history(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  perform garage_board.require_owned_visit((select order_id from public.garage_order_tasks where id=p_task_id));
  return garage_pay.pay_history_before_owner_creation(p_task_id);
end $$;
revoke all on function garage_pay.history(uuid) from public,anon,authenticated,service_role;
grant execute on function garage_pay.history(uuid) to authenticated;

create function garage_pay.guard_task_pay_revision() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  perform garage_board.require_owned_visit((select order_id from public.garage_order_tasks where id=new.task_id));
  return new;
end $$;
revoke all on function garage_pay.guard_task_pay_revision() from public,anon,authenticated,service_role;
create trigger owner_visit_task_pay_access before insert on garage_pay.revisions
for each row execute function garage_pay.guard_task_pay_revision();

alter function garage_pay.order_film(uuid) rename to order_film_before_owner_creation;
revoke all on function garage_pay.order_film_before_owner_creation(uuid) from public,anon,authenticated,service_role;
create function garage_pay.order_film(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  perform garage_board.require_owned_visit(p_order_id);
  return garage_pay.order_film_before_owner_creation(p_order_id);
end $$;
revoke all on function garage_pay.order_film(uuid) from public,anon,authenticated,service_role;
grant execute on function garage_pay.order_film(uuid) to authenticated;

alter function garage_pay.save_order_film(uuid,integer,text,text,bigint,jsonb,uuid) rename to save_film_before_owner_creation;
revoke all on function garage_pay.save_film_before_owner_creation(uuid,integer,text,text,bigint,jsonb,uuid)
  from public,anon,authenticated,service_role;
create function garage_pay.save_order_film(p_order_id uuid,p_expected_version integer,p_price_token text,
    p_mode text,p_amount_kopeks bigint,p_works jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform garage_board.require_owned_visit(p_order_id);
  return garage_pay.save_film_before_owner_creation(p_order_id,p_expected_version,p_price_token,
    p_mode,p_amount_kopeks,p_works,p_request_id);
end $$;
revoke all on function garage_pay.save_order_film(uuid,integer,text,text,bigint,jsonb,uuid)
  from public,anon,authenticated,service_role;
grant execute on function garage_pay.save_order_film(uuid,integer,text,text,bigint,jsonb,uuid) to authenticated;

alter function garage_pay.read_film_file(bigint,integer) rename to film_file_before_owner_creation;
revoke all on function garage_pay.film_file_before_owner_creation(bigint,integer) from public,anon,authenticated,service_role;
create function garage_pay.read_film_file(p_offset bigint,p_length integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare size bigint; chunk bytea;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  if not exists(select from garage_pay.film_revisions r join garage_board.owner_visits v using(order_id)
      where v.owner_id<>auth.uid()) then
    return garage_pay.film_file_before_owner_creation(p_offset,p_length);
  end if;
  if p_offset is null or p_offset<0 or p_length is null or p_length not between 1 and 262144 then
    raise exception using errcode='22023',message='Invalid film file range.';
  end if;
  -- Keep the byte offsets contiguous for the records this owner may export.
  with visible as (
    select r.byte_start,r.byte_end-r.byte_start as length,
      sum(r.byte_end-r.byte_start) over(order by r.byte_start)::bigint as end_offset
    from garage_pay.film_revisions r left join garage_board.owner_visits v using(order_id)
    where v.owner_id is null or v.owner_id=auth.uid()
  ), offsets as (
    select byte_start,end_offset-length as start_offset,end_offset from visible
  )
  select coalesce(max(o.end_offset),0),string_agg(substring(r.bytes
    from greatest(p_offset-o.start_offset+1,1)::integer
    for (least(o.end_offset,p_offset::numeric+p_length)-greatest(o.start_offset,p_offset))::integer),''::bytea order by o.byte_start)
  into size,chunk from offsets o left join garage_pay.film_revisions r
    on r.byte_start=o.byte_start and o.end_offset>p_offset and o.start_offset<p_offset::numeric+p_length;
  if p_offset>size then raise exception using errcode='22023',message='Invalid film file range.'; end if;
  return jsonb_build_object('size',size,'data',encode(coalesce(chunk,''::bytea),'base64'));
end $$;
revoke all on function garage_pay.read_film_file(bigint,integer) from public,anon,authenticated,service_role;
grant execute on function garage_pay.read_film_file(bigint,integer) to authenticated;

alter function garage_board.permanently_delete_order(uuid,boolean,integer,uuid) rename to delete_before_owner_creation;
revoke all on function garage_board.delete_before_owner_creation(uuid,boolean,integer,uuid)
  from public,anon,authenticated,service_role;
create function garage_board.permanently_delete_order(p_order_id uuid,p_custom boolean,p_expected_version integer,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not p_custom then perform garage_board.require_owned_visit(p_order_id); end if;
  return garage_board.delete_before_owner_creation(p_order_id,p_custom,p_expected_version,p_request_id);
end $$;
revoke all on function garage_board.permanently_delete_order(uuid,boolean,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function garage_board.permanently_delete_order(uuid,boolean,integer,uuid) to authenticated;

create or replace function garage_photos.can_remove_order_photo(p_name text) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
  select public.garage_is_owner() and (
    exists(select from garage_board.order_photo_cleanup q
      left join garage_board.owner_visits v on v.order_id=q.order_id
      where not q.custom and q.order_id::text=split_part(p_name,'/',1)
        and (v.order_id is null or v.owner_id=auth.uid()))
    or (split_part(p_name,'/',1)='custom' and exists(
      select from garage_board.order_photo_cleanup q join garage_custom.orders o on o.id=q.order_id
      where q.custom and q.order_id::text=split_part(p_name,'/',2) and o.owner_id=auth.uid()))
  )
$$;

create function garage_board.guard_owner_visit_changes() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if public.garage_is_owner() then
    if tg_table_name='garage_orders' then perform garage_board.require_owned_visit(old.id);
    else perform garage_board.require_owned_visit(old.order_id);
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function garage_board.guard_owner_visit_changes() from public,anon,authenticated,service_role;
create trigger owner_visit_order_access before update or delete on public.garage_orders
  for each row execute function garage_board.guard_owner_visit_changes();
create trigger owner_visit_work_access before update or delete on public.garage_order_tasks
  for each row execute function garage_board.guard_owner_visit_changes();

-- New visits have one customer amount due. Historic orders retain their copies
-- of commercial terms and issued documents.
alter function garage_pay.commercial_financials(uuid) rename to financials_before_owner_creation;
revoke all on function garage_pay.financials_before_owner_creation(uuid) from public,anon,authenticated,service_role;
create function garage_pay.commercial_financials(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare visit garage_board.owner_visits%rowtype; original jsonb; net bigint; agreed bigint; charge bigint; rows jsonb;
begin
  select * into visit from garage_board.owner_visits where order_id=p_order_id;
  if found and (not public.garage_is_owner() or visit.owner_id<>auth.uid()) then
    raise exception using errcode='42501',message='Order unavailable.';
  end if;
  original:=garage_pay.financials_before_owner_creation(p_order_id);
  if visit.order_id is null or original is null then return original; end if;
  net:=(original->>'effective_total_kopeks')::bigint;
  agreed:=(original#>>'{commercial,agreed_total_kopeks}')::bigint;
  if not visit.released and agreed is null and original->'tasks'='[]'::jsonb then
    return original||jsonb_build_object('effective_total_kopeks',null,'effective_tax_kopeks',null,'effective_gross_kopeks',null);
  end if;
  with prices as (
    select item,pos,(item->>'effective_kopeks')::bigint as amount
    from jsonb_array_elements(original->'tasks') with ordinality t(item,pos)
  ), charges as (
    select *,case when amount is null then null when visit.mode='grey' then 0
      when agreed is null then round(amount/5.0)::bigint
      else amount/5 + (row_number() over(order by amount%5 desc nulls last,pos)
        <=round(agreed/5.0)-sum(amount/5) over())::int end as line_charge
    from prices
  )
  select coalesce(jsonb_agg(item||jsonb_build_object('effective_tax_kopeks',line_charge,
    'effective_gross_kopeks',amount+line_charge) order by pos),'[]'::jsonb),
    case when visit.mode='grey' then 0 when agreed is not null then round(agreed/5.0)::bigint
      when count(*)=count(line_charge) then sum(line_charge)::bigint end
  into rows,charge from charges;
  return original||jsonb_build_object('tasks',rows,'effective_tax_kopeks',charge,'effective_gross_kopeks',net+charge);
end $$;
revoke all on function garage_pay.commercial_financials(uuid) from public,anon,authenticated,service_role;
grant execute on function garage_pay.commercial_financials(uuid) to authenticated;

alter function garage_payroll.read_order(uuid) rename to read_order_before_owner_creation;
revoke all on function garage_payroll.read_order_before_owner_creation(uuid) from public,anon,authenticated,service_role;
create function garage_payroll.read_order(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if exists(select from garage_board.owner_visits where order_id=p_order_id and owner_id<>auth.uid()) then
    raise exception using errcode='42501',message='Order unavailable.';
  end if;
  return garage_payroll.read_order_before_owner_creation(p_order_id);
end $$;
revoke all on function garage_payroll.read_order(uuid) from public,anon,authenticated,service_role;
grant execute on function garage_payroll.read_order(uuid) to authenticated;

alter function garage_act.get_document(uuid) rename to document_before_owner_creation;
revoke all on function garage_act.document_before_owner_creation(uuid) from public,anon,authenticated,service_role;
create function garage_act.get_document(p_order_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if exists(select from garage_board.owner_visits where order_id=p_order_id) then
    raise exception using errcode='55000',message='Completion act unavailable.';
  end if;
  return garage_act.document_before_owner_creation(p_order_id);
end $$;
revoke all on function garage_act.get_document(uuid) from public,anon,authenticated,service_role;
grant execute on function garage_act.get_document(uuid) to authenticated;

create function garage_act.check_owner_visit() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if exists(select from garage_board.owner_visits where order_id=new.order_id) then
    raise exception using errcode='42501',message='Completion act unavailable.';
  end if;
  return new;
end $$;
revoke all on function garage_act.check_owner_visit() from public,anon,authenticated,service_role;
create trigger owner_visit_act before insert or update on garage_act.documents
  for each row execute function garage_act.check_owner_visit();

create function garage_docs.require_order_customer(p_order_id uuid,p_custom boolean,p_id uuid) returns void
language plpgsql stable set search_path=pg_catalog as $$
begin
  perform garage_docs.require_visit(p_order_id,p_custom);
  if not p_custom and p_id is not null and exists(select from garage_board.owner_visits
    where order_id=p_order_id and customer_id<>p_id) then
    raise exception using errcode='42501',message='Use the order customer.';
  end if;
end $$;
alter function garage_docs.editor(uuid,boolean,uuid,text) rename to editor_before_owner_creation;
alter function garage_docs.save_draft(uuid,boolean,uuid,text,integer,jsonb) rename to save_draft_before_owner_creation;
revoke all on function garage_docs.editor_before_owner_creation(uuid,boolean,uuid,text),
  garage_docs.save_draft_before_owner_creation(uuid,boolean,uuid,text,integer,jsonb),
  garage_docs.require_order_customer(uuid,boolean,uuid) from public,anon,authenticated,service_role;
create function garage_docs.editor(p_order_id uuid,p_custom boolean,p_id uuid,p_kind text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  perform garage_docs.require_order_customer(p_order_id,p_custom,p_id);
  return garage_docs.editor_before_owner_creation(p_order_id,p_custom,p_id,p_kind);
end $$;
create function garage_docs.save_draft(p_order_id uuid,p_custom boolean,p_id uuid,p_kind text,
    p_expected_version integer,p_payload jsonb) returns integer
language plpgsql security definer set search_path=pg_catalog as $$
begin
  perform public.garage_lock_actor();
  perform garage_docs.require_order_customer(p_order_id,p_custom,p_id);
  if not p_custom then
    perform from public.garage_orders where id=p_order_id for share;
    perform garage_docs.require_order_customer(p_order_id,p_custom,p_id);
  end if;
  return garage_docs.save_draft_before_owner_creation(p_order_id,p_custom,p_id,p_kind,p_expected_version,p_payload);
end $$;
revoke all on function garage_docs.editor(uuid,boolean,uuid,text),
  garage_docs.save_draft(uuid,boolean,uuid,text,integer,jsonb) from public,anon,authenticated,service_role;
grant execute on function garage_docs.editor(uuid,boolean,uuid,text),
  garage_docs.save_draft(uuid,boolean,uuid,text,integer,jsonb) to authenticated;

create function garage_docs.keep_linked_customer() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if new.profile is null and exists(select from garage_board.owner_visits
    where owner_id=old.owner_id and customer_id=old.id) then
    raise exception using errcode='23503',message='This customer is linked to an order.';
  end if;
  return new;
end $$;
revoke all on function garage_docs.keep_linked_customer() from public,anon,authenticated,service_role;
create trigger keep_linked_customer before update of profile on garage_docs.clients
  for each row when (old.profile is not null and new.profile is null) execute function garage_docs.keep_linked_customer();

-- Order receipts have a known reference only when a customer total is known.
-- Contractor accruals are still distinct from actual journal movements.
create function garage_board.customer_due(p_order_id uuid) returns bigint
language sql stable set search_path=pg_catalog as $$
  select case when exists(select from garage_board.owner_visits where order_id=p_order_id)
    then (garage_pay.commercial_financials(p_order_id)->>'effective_gross_kopeks')::bigint
    else (select agreed_total_kopeks from garage_pay.commercial_terms where order_id=p_order_id) end
$$;
revoke all on function garage_board.customer_due(uuid) from public,anon,authenticated,service_role;

alter table garage_cash.movements add column visit_owner_id uuid;
create or replace view garage_journal.visible_cash as
  select m.id,m.kind,m.moved_on,m.amount_kopeks,m.method,m.order_id,m.custom,m.order_number,m.vehicle,m.mechanic_id,
    m.payee,m.note,m.known_customer_kopeks,m.confirmed_from_source,m.recorded_by,m.recorded_at,
    m.voided_at,m.voided_by,m.void_reason,p.expense_id
  from garage_cash.movements m
  left join garage_custom.orders c on m.custom and c.id=m.order_id
  left join garage_journal.expense_payments p on p.movement_id=m.id
  left join garage_journal.expenses e on e.id=p.expense_id
  where (not m.custom or (m.recorded_by=auth.uid() and (c.id is null or c.owner_id=auth.uid())))
    and (p.expense_id is null or e.owner_id=auth.uid())
    and (m.visit_owner_id is null or m.visit_owner_id=auth.uid());

create or replace view garage_journal.flow as
select m.id, 'cash:'||m.id as event_key, m.moved_on, m.kind, m.method, m.amount_kopeks,
  m.order_id, m.custom, m.vehicle, m.mechanic_id, m.payee, m.note, m.voided_at, m.void_reason,
  m.confirmed_from_source, e.id as expense_id, e.category, e.title as expense_title,
  d.number as act_number, right(nullif(btrim(o.vin),''),4) as vin_suffix,
  case when m.order_id is null then false
       when m.custom then c.id is not null and c.deleted_at is null
       else o.id is not null and o.deleted_at is null end as order_available,
  null::jsonb as lines
from garage_journal.visible_cash m
left join public.garage_orders o on not m.custom and o.id=m.order_id
left join garage_act.documents d on not m.custom and d.order_id=o.id
  and d.act_date<date_trunc('month',m.moved_on::timestamp)+interval '1 month'
left join garage_custom.orders c on m.custom and c.id=m.order_id
left join garage_journal.expenses e on e.id=m.expense_id
union all
select r.id,'bank:'||r.id,r.received_on,'alfort','bank_byn',r.amount_kopeks,
  null::uuid,false,null::text,null::uuid,'ALFORT','',x.recorded_at,null::text,false,
  null::uuid,null::text,null::text,null::text,null::text,false,
  (select jsonb_agg(jsonb_build_object('order_id',l.order_id,'number',l.number,'vehicle',l.vehicle,
      'amount_kopeks',l.amount_kopeks,'available',d.order_id is not null)
    order by l.number,l.order_id)
   from garage_act.alfort_receipt_lines l
   left join garage_act.documents d on d.order_id=l.order_id and d.number=l.number
   where l.receipt_id=r.id)
from garage_act.alfort_receipts r
left join garage_act.alfort_receipt_cancellations x on x.receipt_id=r.id;

create or replace view garage_journal.earnings as
with current_pay as (
  select distinct on (r.order_id) r.order_id,r.result
  from garage_payroll.revisions r join public.garage_orders o on o.id=r.order_id
  where o.status='closed' and not exists(select from garage_payroll.legacy_orders l where l.id=o.id)
  order by r.order_id,r.version desc
), legacy as (
  select t.order_id,t.id,r.shares from garage_payroll.legacy_orders l
  join public.garage_orders o on o.id=l.id and o.status='closed'
  join public.garage_order_tasks t on t.order_id=l.id and t.status='completed'
  left join garage_pay.items i on i.task_id=t.id
  left join garage_pay.revisions r on r.task_id=i.task_id and r.version=i.version
), shares(order_id,custom,mechanic_id,person,amount) as (
  select r.order_id,false,(p->>'mechanic_id')::uuid,p->>'name',(p->>'kopeks')::bigint
  from current_pay r cross join lateral jsonb_array_elements(r.result->'people') p
  union all
  select l.order_id,false,(s->>'mechanic_id')::uuid,s->>'name',(s->>'kopeks')::bigint
  from legacy l cross join lateral jsonb_array_elements(l.shares) s
  union all
  select l.order_id,false,m.mechanic_id,null,null
  from legacy l join public.garage_task_participants m on m.task_id=l.id and m.status='confirmed'
    and m.departed_at is null
  where not exists(select from jsonb_array_elements(l.shares) s where s->>'mechanic_id'=m.mechanic_id::text)
  union all
  select o.id,true,(p->>'mechanic_id')::uuid,p->>'name',(p->>'kopeks')::bigint
  from garage_custom.orders o cross join lateral jsonb_array_elements(o.works) w
  cross join lateral jsonb_array_elements(w->'payments') p
  where o.owner_id=auth.uid() and o.status='closed'
), folded as (
  select order_id,custom,mechanic_id,min(person) as saved_name,
    case when count(*)=count(amount) then sum(amount)::bigint end as accrued_kopeks
  from shares group by order_id,custom,mechanic_id
), participants as (
  select order_id,custom,mechanic_id from folded
  union
  select t.order_id,false,m.mechanic_id from public.garage_order_tasks t
  join public.garage_orders o on o.id=t.order_id and o.status='closed' and o.deleted_at is null
  join public.garage_task_participants m on m.task_id=t.id and m.status='confirmed' and m.departed_at is null
  where t.status='completed'
)
select k.custom,k.order_id,k.mechanic_id,coalesce(f.saved_name,p.name) as person,
  coalesce(o.vehicle,c.vehicle) as vehicle, right(nullif(btrim(o.vin),''),4) as vin_suffix,
  (coalesce(o.closed_at,c.closed_at,h.closed_at) at time zone 'Europe/Minsk')::date as closed_on,
  coalesce(o.deleted_at,c.deleted_at) is not null as archived,
  f.accrued_kopeks,
  case when k.custom then 'custom' when l.id is not null then 'legacy' else 'standard' end as origin
from participants k left join folded f using(order_id,custom,mechanic_id)
left join public.profiles p on p.id=k.mechanic_id
left join public.garage_orders o on not k.custom and o.id=k.order_id
left join garage_custom.orders c on k.custom and c.id=k.order_id and c.owner_id=auth.uid()
left join garage_pay.custom_close_evidence h on h.order_id=c.id
left join garage_payroll.legacy_orders l on l.id=o.id
left join garage_board.owner_visits v on v.order_id=o.id
where v.owner_id is null or v.owner_id=auth.uid();

create or replace view garage_journal.unpriced_visits as
select o.id as order_id,false as custom,o.vehicle,right(nullif(btrim(o.vin),''),4) as vin_suffix,
  (o.closed_at at time zone 'Europe/Minsk')::date as closed_on
from public.garage_orders o
where o.status='closed' and o.deleted_at is null
  and not exists(select from garage_board.owner_visits v where v.order_id=o.id and v.owner_id<>auth.uid())
  and not exists(select from garage_results.orders r where r.standard_order_id=o.id)
union all
select c.id,true,c.vehicle,null,(coalesce(c.closed_at,h.closed_at) at time zone 'Europe/Minsk')::date
from garage_custom.orders c left join garage_pay.custom_close_evidence h on h.order_id=c.id
where c.owner_id=auth.uid() and c.status='closed' and c.deleted_at is null
  and not exists(select from garage_results.orders r where r.custom_order_id=c.id);

create or replace function garage_results.month(p_month date) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_month is null or p_month not between date '0001-01-01' and date '9999-12-01'
    or extract(day from p_month)<>1 then
    raise exception using errcode='22023',message='Choose the first day of a month.';
  end if;
  return (select coalesce(jsonb_agg(garage_results.order_value(r)
    ||jsonb_build_object(
      'order_id',coalesce(o.id,c.id),'custom',c.id is not null,'vehicle',coalesce(o.vehicle,c.vehicle),
      'vin',o.vin,'archived',coalesce(o.deleted_at,c.deleted_at) is not null
    ) order by r.work_date desc,coalesce(o.id,c.id)),'[]')
    from garage_results.orders r
    left join public.garage_orders o on o.id=r.standard_order_id
    left join garage_custom.orders c on c.id=r.custom_order_id and c.owner_id=auth.uid()
    where (o.id is not null or c.id is not null)
      and not exists(select from garage_board.owner_visits v where v.order_id=o.id and v.owner_id<>auth.uid())
      and r.work_date>=p_month and r.work_date<p_month+interval '1 month');
end $$;

create or replace function garage_results.order_choices(p_query text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare term text := lower(btrim(coalesce(p_query,'')));
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if length(term)>120 then raise exception using errcode='22023',message='Search is too long.'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(choice)-'order_no' order by choice.order_date desc,choice.order_no,choice.order_id),'[]')
    from (
      select * from (
        select id order_id,false custom,vehicle,vin,order_no,
          coalesce(planned_date,due_date,(created_at at time zone 'Europe/Minsk')::date) order_date,
          deleted_at is not null archived
        from public.garage_orders o
        where (term='' or strpos(lower(concat_ws(' ',vehicle,vin)),term)>0)
          and not exists(select from garage_board.owner_visits v where v.order_id=o.id and v.owner_id<>auth.uid())
        union all
        select id,true,vehicle,null,null,visit_date,deleted_at is not null
        from garage_custom.orders
        where owner_id=auth.uid() and (term='' or strpos(lower(vehicle),term)>0)
      ) relevant order by order_date desc,order_no,order_id limit 60
    ) choice);
end $$;

alter function garage_cash.archive_movement(uuid,text) rename to archive_movement_before_owner_creation;
create function garage_cash.archive_movement(p_id uuid,p_reason text) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if exists(select from garage_cash.movements where id=p_id and visit_owner_id is not null
    and visit_owner_id is distinct from auth.uid()) then
    raise exception using errcode='42501',message='Movement unavailable.';
  end if;
  return garage_cash.archive_movement_before_owner_creation(p_id,p_reason);
end $$;
revoke all on function garage_cash.archive_movement(uuid,text) from public,anon,authenticated,service_role;

create or replace function garage_cash.entry_orders(p_kind text,p_query text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare needle text:=lower(btrim(coalesce(p_query,'')) collate pg_catalog."und-x-icu");
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_kind is null or p_kind not in ('customer_cash','mechanic','mechanic_unpaid','contractor') or length(needle)>120 then
    raise exception using errcode='22023',message='Invalid movement order search.';
  end if;
  return (select coalesce(jsonb_agg(to_jsonb(row) order by row.order_day desc,row.id),'[]'::jsonb) from (
    select o.id,false as custom,o.vehicle,o.vin,
      coalesce(o.planned_date,o.due_date,(o.created_at at time zone 'Europe/Minsk')::date) as order_day,
      case when p_kind='customer_cash' then garage_board.customer_due(o.id) end as customer_kopeks
    from public.garage_orders o
    where o.deleted_at is null and not exists(select from garage_board.owner_visits v
      where v.order_id=o.id and (v.owner_id<>auth.uid() or not v.released))
      and (needle='' or strpos(lower(concat_ws(' ',o.vehicle,o.vin) collate pg_catalog."und-x-icu"),needle)>0)
      and (p_kind<>'customer_cash' or
        (o.source='owner' and not exists(select from garage_act.documents d where d.order_id=o.id)
          and not garage_act.has_cash_receipt(o.id,false)))
    union all
    select o.id,true,o.vehicle,null::text,o.visit_date,
      case when p_kind='customer_cash' then o.customer_kopeks end
    from garage_custom.orders o
    where o.owner_id=auth.uid() and o.deleted_at is null
      and (needle='' or strpos(lower(o.vehicle collate pg_catalog."und-x-icu"),needle)>0)
      and (p_kind<>'customer_cash' or not garage_act.has_cash_receipt(o.id,true))
    order by order_day desc,id limit 40
  ) row);
end $$;

create or replace function garage_cash.write_movement(
  p_request_id uuid,p_kind text,p_moved_on date,p_amount_kopeks bigint,p_method text,
  p_order_id uuid,p_custom boolean,p_mechanic_id uuid,p_contractor text,p_note text,p_confirmed_from_source boolean
) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor();
  customer_total bigint; snapshot_vehicle text; snapshot_number text; selected_payee text;
  previous garage_cash.movements%rowtype;
  contractor text:=nullif(btrim(coalesce(p_contractor,'')),'');
  note text:=btrim(coalesce(p_note,''));
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_request_id is null or p_kind is null or p_kind not in ('customer_cash','mechanic','mechanic_unpaid','contractor','materials','rent','other')
    or p_moved_on is null or p_moved_on not between date '0001-01-01' and (statement_timestamp() at time zone 'Europe/Minsk')::date
    or p_amount_kopeks is null or p_amount_kopeks not between 0 and 999999999999
    or (p_amount_kopeks=0)<>(p_kind='mechanic_unpaid')
    or p_method is null or p_method not in ('cash','bank_byn','none')
    or (p_method='none')<>(p_kind='mechanic_unpaid') or (p_kind='customer_cash' and p_method<>'cash')
    or p_custom is null or (p_custom and p_order_id is null)
    or (p_order_id is not null)<>(p_kind in ('customer_cash','mechanic','mechanic_unpaid','contractor'))
    or (p_mechanic_id is not null)<>(p_kind in ('mechanic','mechanic_unpaid')) or (contractor is not null)<>(p_kind='contractor')
    or length(note)>500 or length(contractor)>120
    or p_confirmed_from_source is null or (p_kind<>'customer_cash' and p_confirmed_from_source) then
    raise exception using errcode='22023',message='Invalid actual movement.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('garage-cash:'||p_request_id::text,0));
  select * into previous from garage_cash.movements where id=p_request_id;
  if found then
    if previous.recorded_by=actor and previous.kind=p_kind and previous.moved_on=p_moved_on
      and previous.amount_kopeks=p_amount_kopeks and previous.method=p_method
      and previous.order_id is not distinct from p_order_id and previous.custom=p_custom
      and previous.mechanic_id is not distinct from p_mechanic_id
      and (p_kind<>'contractor' or previous.payee=contractor) and previous.note=note
      and previous.confirmed_from_source=p_confirmed_from_source then
      return previous.id;
    end if;
    raise exception using errcode='22023',message='Movement request already used.';
  end if;

  if p_order_id is not null then
    if p_custom then
      select o.vehicle,o.customer_kopeks into snapshot_vehicle,customer_total
        from garage_custom.orders o where o.id=p_order_id and o.owner_id=actor and o.deleted_at is null for update;
    else
      select o.vehicle,o.order_number into snapshot_vehicle,snapshot_number
        from public.garage_orders o where o.id=p_order_id and o.deleted_at is null
          and (p_kind<>'customer_cash' or o.source='owner')
          and not exists(select from garage_board.owner_visits v where v.order_id=o.id
            and (v.owner_id<>actor or not v.released)) for update;
    end if;
    if snapshot_vehicle is null then
      raise exception using errcode='22023',message='Movement order unavailable.';
    end if;
  end if;
  if p_kind='customer_cash' then
    if not p_custom then
      if exists(select from garage_act.documents where order_id=p_order_id) then
        raise exception using errcode='22023',message='Cash entry requires an order without an issued act.';
      end if;
      customer_total:=garage_board.customer_due(p_order_id);
    end if;
    if garage_act.has_cash_receipt(p_order_id,p_custom) then
      raise exception using errcode='23505',message='Cash receipt already entered for this order.';
    end if;
    if customer_total is not null then
      if customer_total<>p_amount_kopeks or p_confirmed_from_source then
        raise exception using errcode='40001',message='The known customer total changed or does not match.';
      end if;
    elsif not p_confirmed_from_source then
      raise exception using errcode='40001',message='Confirm the full cash receipt against the source.';
    end if;
  end if;
  if p_kind in ('mechanic','mechanic_unpaid') then
    select pr.name into selected_payee from public.profiles pr
      where pr.id=p_mechanic_id and pr.active and pr.role='mechanic' for share;
    if not found then
      raise exception using errcode='22023',message='Choose an active mechanic account.';
    end if;
  elsif p_kind='contractor' then
    selected_payee:=contractor;
  end if;
  insert into garage_cash.movements(id,kind,moved_on,amount_kopeks,method,order_id,custom,order_number,
      vehicle,mechanic_id,payee,note,known_customer_kopeks,confirmed_from_source,recorded_by,visit_owner_id)
    values(p_request_id,p_kind,p_moved_on,p_amount_kopeks,p_method,p_order_id,p_custom,snapshot_number,
      snapshot_vehicle,p_mechanic_id,selected_payee,note,
      case when p_kind='customer_cash' then customer_total end,p_confirmed_from_source,actor,
      (select owner_id from garage_board.owner_visits where not p_custom and order_id=p_order_id));
  perform garage_cash.notify_mechanic(p_mechanic_id);
  return p_request_id;
end $$;

alter function garage_journal.reference(uuid,boolean) rename to reference_before_owner_creation;
create function garage_journal.reference(p_order_id uuid,p_custom boolean) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare visit garage_board.owner_visits%rowtype; data jsonb; labor bigint; contractors bigint; costs bigint;
begin
  if not p_custom then select * into visit from garage_board.owner_visits where order_id=p_order_id; end if;
  if visit.order_id is not null and visit.owner_id<>auth.uid() then
    raise exception using errcode='42501',message='Order unavailable.';
  end if;
  data:=garage_journal.reference_before_owner_creation(p_order_id,p_custom);
  if visit.order_id is null then return data; end if;
  select sum((item->>'kopeks')::bigint) filter(where item->>'kind'='contractor'),
    sum((item->>'kopeks')::bigint) filter(where item->>'kind'='cost')
    into contractors,costs from jsonb_array_elements(garage_board.named_visit_amounts(p_order_id,visit.named_amounts,true)) item;
  labor:=(data#>>'{reference,labor_kopeks}')::bigint;
  if labor is null and exists(select from public.garage_orders where id=p_order_id and status='closed') then
    -- For new visits, fixed accruals can be final even when a service price is unknown.
    select (r.result->>'total_kopeks')::bigint into labor
    from (select result from garage_payroll.revisions where order_id=p_order_id order by version desc limit 1) r
    where r.result->'closed'='true' and r.result->'people'<>'[]' and not exists (
      select from public.garage_order_tasks t where t.order_id=p_order_id and t.status<>'cancelled'
        and t.work_code not in ('OPS_PREP','OPS_HEAT') and (t.status<>'completed' or not exists (
          select from jsonb_array_elements(r.result->'lines') l where l->>'task_id'=t.id::text
            and (l->'people'<>'[]' or l->'manual_shares'<>'null'))));
  end if;
  data:=jsonb_set(data,'{reference}',data->'reference'||jsonb_build_object(
    'labor_kopeks',labor+coalesce(contractors,0),'other_kopeks',costs,'named_contractor_kopeks',contractors));
  if data#>>'{reference,issued_act}'='false' and exists(select from public.garage_orders where id=p_order_id and deleted_at is null) then
    data:=jsonb_set(data,'{reference,revenue_kopeks}',coalesce(to_jsonb(garage_board.customer_due(p_order_id)),'null'));
  end if;
  return data;
end $$;
revoke all on function garage_journal.reference(uuid,boolean) from public,anon,authenticated,service_role;
create or replace function public.garage_order_result(p_order_id uuid,p_custom boolean) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not p_custom and exists(select from garage_board.owner_visits where order_id=p_order_id) then
    return garage_journal.reference(p_order_id,p_custom);
  end if;
  return garage_results.read_order(p_order_id,p_custom);
end $$;

alter function garage_results.save_order(uuid,boolean,integer,jsonb,uuid,integer) rename to save_before_owner_creation;
revoke all on function garage_results.save_before_owner_creation(uuid,boolean,integer,jsonb,uuid,integer)
  from public,anon,authenticated,service_role;
create function garage_results.save_order(p_order_id uuid,p_custom boolean,p_expected_version integer,p_result jsonb,
    p_request_id uuid,p_expected_terms_version integer default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if not p_custom then perform garage_board.require_owned_visit(p_order_id); end if;
  return garage_results.save_before_owner_creation(p_order_id,p_custom,p_expected_version,p_result,p_request_id,p_expected_terms_version);
end $$;
revoke all on function garage_results.save_order(uuid,boolean,integer,jsonb,uuid,integer) from public,anon,authenticated,service_role;
grant execute on function garage_results.save_order(uuid,boolean,integer,jsonb,uuid,integer) to authenticated;

alter function public.garage_report_detail(date,text,uuid,boolean,timestamptz,uuid,text) rename to detail_before_owner_creation;
alter function public.detail_before_owner_creation(date,text,uuid,boolean,timestamptz,uuid,text) set schema garage_journal;
revoke all on function garage_journal.detail_before_owner_creation(date,text,uuid,boolean,timestamptz,uuid,text)
  from public,anon,authenticated,service_role;
create function public.garage_report_detail(p_month date,p_scope text,p_id uuid default null,p_custom boolean default false,
    p_before timestamptz default null,p_before_id uuid default null,p_search text default '') returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare detail jsonb; visit garage_board.owner_visits%rowtype;
begin
  if not p_custom and p_scope in ('visit','cash_order') then perform garage_board.require_owned_visit(p_id); end if;
  detail:=garage_journal.detail_before_owner_creation(p_month,p_scope,p_id,p_custom,p_before,p_before_id,p_search);
  if not p_custom and p_scope='cash_order' then
    select * into visit from garage_board.owner_visits where order_id=p_id;
    if found then
      return detail||jsonb_build_object('customer_kopeks',garage_board.customer_due(p_id),'customer_allowed',visit.released);
    end if;
  end if;
  return detail;
end $$;
revoke all on function public.garage_report_detail(date,text,uuid,boolean,timestamptz,uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function public.garage_report_detail(date,text,uuid,boolean,timestamptz,uuid,text) to authenticated;

create function public.garage_owner_creation_ready() returns boolean
language sql stable security definer set search_path=pg_catalog as $$ select public.garage_is_owner() $$;
revoke all on function public.garage_owner_creation_ready() from public,anon,authenticated,service_role;
grant execute on function public.garage_owner_creation_ready() to authenticated;

insert into public.garage_schema_migrations(version) values('20261227110200');
notify pgrst,'reload schema';
commit;
