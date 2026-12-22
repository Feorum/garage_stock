begin;

create schema garage_journal;
revoke all on schema garage_journal from public, anon, authenticated, service_role;

create table garage_journal.expenses (
  id uuid primary key,
  owner_id uuid not null,
  period_start date not null check (period_start between date '0001-01-01' and date '9999-12-01'
    and extract(day from period_start)=1),
  category text not null check (category in ('tax','rent','other')),
  title text not null check (title~'[^[:space:]]' and length(title)<=120),
  source text not null check (source~'[^[:space:]]' and length(source)<=500),
  amount_kopeks bigint check (amount_kopeks between 0 and 999999999999),
  payments_complete boolean not null default false,
  version integer not null check (version>0),
  voided_at timestamptz
);
create index garage_journal_expense_month on garage_journal.expenses(owner_id,period_start,id);

create table garage_journal.expense_payments (
  movement_id uuid primary key references garage_cash.movements(id),
  expense_id uuid not null references garage_journal.expenses(id)
);
create index garage_journal_expense_payment_expense on garage_journal.expense_payments(expense_id);

create table garage_journal.audit (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  occurred_at timestamptz not null default clock_timestamp(),
  action text not null,
  source_id uuid not null,
  replacement_id uuid,
  reason text check (length(btrim(reason)) between 1 and 240),
  before_data jsonb,
  after_data jsonb,
  request_id uuid not null
);
create index garage_journal_audit_source on garage_journal.audit(actor_id,source_id,occurred_at desc,id);
create index garage_journal_audit_replacement on garage_journal.audit(actor_id,replacement_id,occurred_at desc,id);

-- Replay the original response only for an exact retry by the same actor.
create table garage_journal.commands (
  request_id uuid primary key,
  actor_id uuid not null,
  action text not null,
  payload jsonb not null,
  preview_token text not null,
  reason text,
  response jsonb not null
);
alter table garage_journal.expenses enable row level security;
alter table garage_journal.expense_payments enable row level security;
alter table garage_journal.audit enable row level security;
alter table garage_journal.commands enable row level security;
revoke all on all tables in schema garage_journal from public, anon, authenticated, service_role;

-- The protected implementations still own the order, act, amount and payout
-- constraints. Public legacy calls and journal calls share the lock below.
alter function garage_cash.add_movement(uuid,text,date,bigint,text,uuid,boolean,uuid,text,text,boolean)
  rename to write_movement;
alter function garage_cash.void_movement(uuid,text) rename to archive_movement;
alter function garage_act.save_payment(uuid,integer,text,text) rename to write_payment;
alter function garage_act.save_alfort_receipt(uuid,date,bigint,jsonb,boolean) rename to write_alfort_receipt;
alter function garage_act.cancel_alfort_receipt(uuid) rename to archive_alfort_receipt;
revoke all on function garage_cash.write_movement(uuid,text,date,bigint,text,uuid,boolean,uuid,text,text,boolean),
  garage_cash.archive_movement(uuid,text),garage_act.write_payment(uuid,integer,text,text),
  garage_act.write_alfort_receipt(uuid,date,bigint,jsonb,boolean),garage_act.archive_alfort_receipt(uuid)
  from public,anon,authenticated,service_role;

create function garage_journal.lock_owner() returns uuid
language plpgsql set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor();
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  -- Order/document locks also coordinate with writers outside of this journal,
  -- including issuance and price updates. Take those after this journal lock.
  perform pg_advisory_xact_lock(1863854945,6);
  return actor;
end $$;

-- Keep the existing shared standard-order stream and the original custom-order
-- review scope, and apply the expense owner's boundary wherever money is read.
create view garage_journal.visible_cash as
  select m.*,p.expense_id
  from garage_cash.movements m
  left join garage_custom.orders c on m.custom and c.id=m.order_id
  left join garage_journal.expense_payments p on p.movement_id=m.id
  left join garage_journal.expenses e on e.id=p.expense_id
  where (not m.custom or (m.recorded_by=auth.uid() and (c.id is null or c.owner_id=auth.uid())))
    and (p.expense_id is null or e.owner_id=auth.uid());
revoke all on garage_journal.visible_cash from public,anon,authenticated,service_role;

create function garage_journal.cash_snapshot(p_id uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select (to_jsonb(m)-'order_number')||jsonb_build_object('category',e.category,'expense_title',e.title,
      'act_number',d.number,'vin_suffix',right(nullif(btrim(o.vin),''),4))
  from garage_journal.visible_cash m
  left join garage_journal.expenses e on e.id=m.expense_id and e.owner_id=auth.uid()
  left join public.garage_orders o on not m.custom and o.id=m.order_id
  left join garage_act.documents d on d.order_id=o.id
  where m.id=p_id
$$;

create or replace function garage_cash.read_month(p_month date) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then
    raise exception using errcode='42501',message='Owner access required.';
  end if;
  if p_month is null or p_month not between date '0001-01-01' and date '9999-12-01'
      or extract(day from p_month)<>1 then
    raise exception using errcode='22023',message='Choose a calendar month.';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',m.id,'kind',m.kind,'moved_on',m.moved_on,'amount_kopeks',m.amount_kopeks,'method',m.method,
    'order_id',m.order_id,'custom',m.custom,'order_number',m.order_number,'vehicle',m.vehicle,
    'order_available',case when m.custom then
      exists(select from garage_custom.orders o where o.id=m.order_id and o.owner_id=auth.uid() and o.deleted_at is null)
      else exists(select from public.garage_orders o where o.id=m.order_id and o.deleted_at is null) end,
    'payee',m.payee,'note',m.note,'voided_at',m.voided_at,'void_reason',m.void_reason
  ) order by m.moved_on desc,m.recorded_at desc,m.id),'[]'::jsonb)
  from garage_journal.visible_cash m
  where m.moved_on>=p_month and m.moved_on<p_month + interval '1 month');
end $$;

create function garage_journal.lock_cash_order(p_order_id uuid,p_custom boolean) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  if p_custom then
    perform 1 from garage_custom.orders where id=p_order_id and owner_id=auth.uid() for update;
  else
    perform 1 from public.garage_orders where id=p_order_id for update;
  end if;
end $$;

create function garage_journal.bank_snapshot(p_id uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select to_jsonb(r) || jsonb_build_object('cancelled',c.receipt_id is not null,
    'lines',(select coalesce(jsonb_agg(to_jsonb(l)-'receipt_id' order by l.order_id),'[]'::jsonb)
      from garage_act.alfort_receipt_lines l where l.receipt_id=r.id))
  from garage_act.alfort_receipts r
  left join garage_act.alfort_receipt_cancellations c on c.receipt_id=r.id
  where r.id=p_id
$$;

create function garage_journal.act_snapshot(p_id uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select jsonb_build_object('order_id',d.order_id,'number',d.number,'act_date',d.act_date,'vehicle',o.vehicle,
    'amount_kopeks',a.amount_kopeks,'channel',coalesce(p.channel,'unknown'),'status',coalesce(p.status,'unknown'),
    'version',coalesce(p.version,0),'has_cash_receipt',garage_act.has_cash_receipt(d.order_id,false),
    'receipt_id',(select l.receipt_id from garage_act.alfort_receipt_lines l
      where l.order_id=d.order_id and l.number=d.number and not exists(
        select from garage_act.alfort_receipt_cancellations c where c.receipt_id=l.receipt_id) limit 1))
  from garage_act.documents d join public.garage_orders o on o.id=d.order_id
  left join garage_act.issued_amounts a on a.order_id=d.order_id
  left join lateral (select channel,status,version from garage_act.payment_revisions
    where order_id=d.order_id order by version desc limit 1) p on true
  where d.order_id=p_id
$$;

create function garage_journal.expense_snapshot(p_id uuid) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select to_jsonb(e) || jsonb_build_object('paid_kopeks',coalesce((
    select sum(m.amount_kopeks)
    from garage_journal.expense_payments p join garage_cash.movements m on m.id=p.movement_id
    where p.expense_id=e.id and m.voided_at is null),0)::text)
  from garage_journal.expenses e where e.id=p_id and e.owner_id=auth.uid()
$$;

create function garage_journal.assert_version(p_current jsonb,p_expected integer,p_draft jsonb) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  if p_expected is null or p_expected<0 then
    raise exception using errcode='22023',message='Provide the version being edited.';
  end if;
  if coalesce((p_current->>'version')::integer,0)<>p_expected then
    raise exception using errcode='40001',message='Financial data changed.',
      detail=jsonb_build_object('current',p_current,'draft',p_draft)::text;
  end if;
end $$;

create function garage_journal.require_live(p_source jsonb,p_id uuid) returns void
language plpgsql set search_path=pg_catalog as $$
begin
  if p_id is null or p_source is null then
    raise exception using errcode='22023',message='Financial record unavailable.';
  end if;
  if (p_source->>'voided_at') is not null or (p_source->>'cancelled')::boolean is true then
    raise exception using errcode='40001',message='Financial record already archived.',
      detail=jsonb_build_object('current',p_source)::text;
  end if;
end $$;

create function garage_journal.record_audit(
  p_action text,p_source_id uuid,p_replacement_id uuid,p_reason text,p_before jsonb,p_after jsonb,p_request_id uuid
) returns void language sql set search_path=pg_catalog as $$
  insert into garage_journal.audit(actor_id,action,source_id,replacement_id,reason,before_data,after_data,request_id)
  values(auth.uid(),p_action,p_source_id,p_replacement_id,p_reason,p_before,p_after,p_request_id)
$$;

-- Keep the posted cash amount and its possible expense association in one place.
-- A later payment change invalidates any previous completeness confirmation.
create function garage_journal.cash_change(p_action text,p_payload jsonb,p_reason text,p_id uuid) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare
  draft record;
  source_id uuid:=(p_payload->>'id')::uuid;
  movement_id uuid;
  before_data jsonb;
  after_data jsonb;
  old_expense uuid;
  next_expense uuid;
  target_order record;
  expense_key uuid;
  prior_expenses jsonb:='{}';
  changes jsonb:='[]';
  expense_data jsonb;
begin
  if p_action<>'cash_add' then
    before_data:=garage_journal.cash_snapshot(source_id);
    perform garage_journal.require_live(before_data,source_id);
    old_expense:=(before_data->>'expense_id')::uuid;
  elsif source_id is not null then
    raise exception using errcode='22023',message='A new movement does not have a source ID.';
  end if;

  if p_action<>'cash_void' then
    select * into draft from jsonb_to_record(p_payload) as x(
      kind text,moved_on date,amount_kopeks bigint,method text,order_id uuid,custom boolean,
      mechanic_id uuid,contractor text,note text,confirmed_from_source boolean,expense_id uuid);
    next_expense:=case when p_payload?'expense_id' then draft.expense_id else old_expense end;
    if next_expense is not null then
      expense_data:=garage_journal.expense_snapshot(next_expense);
      perform garage_journal.require_live(expense_data,next_expense);
      if draft.kind is distinct from (case expense_data->>'category' when 'rent' then 'rent' else 'other' end) then
        raise exception using errcode='22023',message='The payment category must match the period expense.';
      end if;
    end if;
  end if;

  -- Lock both visits before an archive can notify the old recipient. Order
  -- workflows may already hold a visit lock when they publish board updates.
  for target_order in
    select order_id,custom from (
      select (before_data->>'order_id')::uuid order_id,(before_data->>'custom')::boolean custom
      union select (p_payload->>'order_id')::uuid,(p_payload->>'custom')::boolean
    ) orders where order_id is not null order by custom,order_id
  loop
    perform garage_journal.lock_cash_order(target_order.order_id,target_order.custom);
  end loop;
  perform id from public.profiles
    where id in ((before_data->>'mechanic_id')::uuid,(p_payload->>'mechanic_id')::uuid)
    order by id for share;
  if source_id is not null then
    perform 1 from garage_cash.movements where id=source_id for update;
  end if;
  for expense_key in select id from (select distinct unnest(array[old_expense,next_expense]) id) keys
      where id is not null order by id loop
    perform 1 from garage_journal.expenses where id=expense_key and owner_id=auth.uid() for update;
    if not found then
      raise exception using errcode='22023',message='Expense unavailable.';
    end if;
    prior_expenses:=prior_expenses || jsonb_build_object(expense_key,garage_journal.expense_snapshot(expense_key));
  end loop;

  if p_action<>'cash_add' then
    perform garage_cash.archive_movement(source_id,p_reason);
  end if;
  if p_action<>'cash_void' then
    movement_id:=garage_cash.write_movement(p_id,draft.kind,draft.moved_on,draft.amount_kopeks,draft.method,
      draft.order_id,draft.custom,draft.mechanic_id,draft.contractor,draft.note,draft.confirmed_from_source);
    if next_expense is not null then
      insert into garage_journal.expense_payments(movement_id,expense_id) values(p_id,next_expense);
    end if;
    after_data:=garage_journal.cash_snapshot(p_id)-'recorded_at' || '{"id":null}'::jsonb;
  end if;

  for expense_key in select key::uuid from jsonb_object_keys(prior_expenses) key order by key loop
    update garage_journal.expenses set payments_complete=false,version=version+1 where id=expense_key;
    changes:=changes || jsonb_build_array(jsonb_build_object('before',prior_expenses->expense_key::text,
      'after',garage_journal.expense_snapshot(expense_key)));
  end loop;

  return jsonb_build_object('id',coalesce(movement_id,source_id),'source_id',coalesce(source_id,movement_id),
    'replacement_id',case when p_action='cash_replace' then movement_id end,'before',before_data,
    'after',after_data,'reason_required',p_action<>'cash_add','expenses',changes);
end $$;

create function garage_journal.bank_change(p_action text,p_payload jsonb,p_id uuid) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare
  source_id uuid:=(p_payload->>'id')::uuid;
  before_data jsonb;
  after_data jsonb;
  current_act jsonb;
  submitted jsonb:=p_payload->'lines';
  entries jsonb:='[]';
  prior_acts jsonb:='{}';
  act_changes jsonb:='[]';
  order_key uuid;
  line jsonb;
  selected_ids uuid[];
  new_id uuid;
begin
  if p_action<>'bank_add' then
    perform 1 from garage_act.alfort_receipts where id=source_id for update;
    before_data:=garage_journal.bank_snapshot(source_id);
    perform garage_journal.require_live(before_data,source_id);
  elsif source_id is not null then
    raise exception using errcode='22023',message='A new receipt does not have a source ID.';
  end if;

  if p_action<>'bank_void' and jsonb_typeof(submitted) is distinct from 'array' then
    raise exception using errcode='22023',message='Choose the acts for the full receipt.';
  end if;

  select array_agg(distinct id order by id) into selected_ids from (
    select (x->>'order_id')::uuid id from jsonb_array_elements(coalesce(submitted,'[]')) x
    union all
    select l.order_id from garage_act.alfort_receipt_lines l where l.receipt_id=source_id
  ) ids;
  perform o.id from public.garage_orders o where o.id=any(selected_ids) order by o.id for update;
  perform d.order_id from garage_act.documents d where d.order_id=any(selected_ids) order by d.order_id for update;

  foreach order_key in array coalesce(selected_ids,'{}') loop
    prior_acts:=prior_acts || jsonb_build_object(order_key,garage_journal.act_snapshot(order_key));
  end loop;

  for line in select value from jsonb_array_elements(coalesce(submitted,'[]')) loop
    order_key:=(line->>'order_id')::uuid;
    current_act:=prior_acts->order_key::text;
    if current_act is null or current_act='null'::jsonb then
      raise exception using errcode='40001',message='A selected act is no longer available.';
    end if;
    perform garage_journal.assert_version(current_act,(line->>'expected_version')::integer,line);
    if source_id is not null and (current_act->>'receipt_id')::uuid=source_id then
      -- The client compares against the live paid mark. Cancellation appends
      -- one revision restoring the previous mark before posting the new batch.
      line:=line || jsonb_build_object('expected_version',(current_act->>'version')::integer+1);
    end if;
    entries:=entries || jsonb_build_array(line);
  end loop;

  if p_action<>'bank_add' then
    perform garage_act.archive_alfort_receipt(source_id);
  end if;
  if p_action<>'bank_void' then
    new_id:=garage_act.write_alfort_receipt(p_id,(p_payload->>'received_on')::date,
      (p_payload->>'amount_kopeks')::bigint,entries,(p_payload->>'confirm_alfort')::boolean);
    after_data:=garage_journal.bank_snapshot(p_id)-'recorded_at' || '{"id":null}'::jsonb;
  end if;

  foreach order_key in array coalesce(selected_ids,'{}') loop
    current_act:=garage_journal.act_snapshot(order_key);
    if (current_act->>'receipt_id')::uuid=new_id then
      current_act:=current_act || '{"receipt_id":null,"in_new_receipt":true}'::jsonb;
    end if;
    act_changes:=act_changes || jsonb_build_array(jsonb_build_object('before',prior_acts->order_key::text,'after',current_act));
  end loop;

  return jsonb_build_object('id',coalesce(new_id,source_id),'source_id',coalesce(source_id,new_id),
    'replacement_id',case when p_action='bank_replace' then new_id end,'before',before_data,'after',after_data,
    'reason_required',p_action<>'bank_add','act_changes',act_changes);
end $$;

create function garage_journal.expense_change(p_action text,p_payload jsonb,p_id uuid) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare
  actor uuid:=auth.uid();
  source_id uuid:=(p_payload->>'id')::uuid;
  before_data jsonb;
  after_data jsonb;
  draft record;
begin
  if source_id is not null then
    perform 1 from garage_journal.expenses where id=source_id and owner_id=actor for update;
    before_data:=garage_journal.expense_snapshot(source_id);
    perform garage_journal.require_live(before_data,source_id);
  end if;
  perform garage_journal.assert_version(before_data,(p_payload->>'expected_version')::integer,p_payload);

  if p_action='expense_void' then
    perform garage_journal.require_live(before_data,source_id);
    if (before_data->>'paid_kopeks')::numeric>0 then
      raise exception using errcode='55000',message='Correct or cancel the linked payments before archiving this expense.';
    end if;
    update garage_journal.expenses set voided_at=clock_timestamp(),version=version+1 where id=source_id;
  else
    select * into draft from jsonb_to_record(p_payload) as x(
      period_start date,category text,title text,source text,amount_kopeks bigint,payments_complete boolean);
    if draft.period_start is null or draft.period_start not between date '0001-01-01' and date '9999-12-01'
      or extract(day from draft.period_start)<>1 or draft.category is null or draft.category not in ('tax','rent','other')
      or coalesce(draft.title !~ '[^[:space:]]',true) or length(btrim(draft.title))>120
      or coalesce(draft.source !~ '[^[:space:]]',true) or length(btrim(draft.source))>500
      or draft.amount_kopeks not between 0 and 999999999999 then
      raise exception using errcode='22023',message='Provide a valid expense period, category, title, source and amount.';
    end if;
    if source_id is null then
      insert into garage_journal.expenses(id,owner_id,period_start,category,title,source,amount_kopeks,payments_complete,version)
        values(p_id,actor,draft.period_start,draft.category,btrim(draft.title),btrim(draft.source),draft.amount_kopeks,
          coalesce(draft.payments_complete,false),1);
    else
      if (before_data->>'paid_kopeks')::numeric>0 and
        (draft.category='rent')<>((before_data->>'category')='rent') then
        raise exception using errcode='55000',message='The linked payments do not match the new expense category.';
      end if;
      update garage_journal.expenses set period_start=draft.period_start,category=draft.category,title=btrim(draft.title),
        source=btrim(draft.source),amount_kopeks=draft.amount_kopeks,
        payments_complete=coalesce(draft.payments_complete,
          (before_data->>'payments_complete')::boolean and period_start=draft.period_start and category=draft.category),
        version=version+1
      where id=source_id;
    end if;
    after_data:=garage_journal.expense_snapshot(coalesce(source_id,p_id));
    if source_id is null then after_data:=after_data || '{"id":null}'::jsonb; end if;
  end if;
  return jsonb_build_object('id',coalesce(source_id,p_id),'source_id',coalesce(source_id,p_id),
    'replacement_id',null,'before',before_data,'after',after_data,'reason_required',source_id is not null);
end $$;

create function garage_journal.act_change(p_payload jsonb) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare
  target_id uuid:=(p_payload->>'order_id')::uuid;
  before_data jsonb;
  after_data jsonb;
  changed boolean;
begin
  perform 1 from public.garage_orders where id=target_id for update;
  perform 1 from garage_act.documents where order_id=target_id for update;
  before_data:=garage_journal.act_snapshot(target_id);
  if before_data is null then
    raise exception using errcode='22023',message='Choose an issued act.';
  end if;
  perform garage_journal.assert_version(before_data,(p_payload->>'expected_version')::integer,p_payload);
  perform garage_act.write_payment(target_id,(p_payload->>'expected_version')::integer,
    p_payload->>'channel',p_payload->>'status');
  after_data:=garage_journal.act_snapshot(target_id);
  changed:=before_data is distinct from after_data;
  return jsonb_build_object('id',target_id,'source_id',target_id,'replacement_id',null,
    'before',before_data,'after',after_data,'reason_required',changed and (before_data->>'version')::integer>0);
end $$;

create function garage_journal.validate_draft(p_action text,p_payload jsonb) returns void
language plpgsql set search_path=pg_catalog as $$
declare
  allowed text[];
  line jsonb;
  key_name text;
begin
  allowed:=case p_action
    when 'cash_add' then array['kind','moved_on','amount_kopeks','method','order_id','custom','mechanic_id',
      'contractor','note','confirmed_from_source','expense_id']
    when 'cash_replace' then array['id','kind','moved_on','amount_kopeks','method','order_id','custom','mechanic_id',
      'contractor','note','confirmed_from_source','expense_id']
    when 'cash_void' then array['id']
    when 'bank_add' then array['received_on','amount_kopeks','lines','confirm_alfort']
    when 'bank_replace' then array['id','received_on','amount_kopeks','lines','confirm_alfort']
    when 'bank_void' then array['id']
    when 'expense_save' then array['id','expected_version','period_start','category','title','source','amount_kopeks','payments_complete']
    when 'expense_void' then array['id','expected_version']
    when 'act_mark' then array['order_id','expected_version','channel','status']
  end;
  if allowed is null or jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception using errcode='22023',message='Invalid financial action or draft.';
  end if;
  for key_name in select jsonb_object_keys(p_payload) loop
    if not key_name=any(allowed) then
      raise exception using errcode='22023',message='Unexpected financial draft field.';
    end if;
    if p_payload->key_name='null'::jsonb then continue; end if;
    if key_name in ('expected_version','amount_kopeks') then
      if jsonb_typeof(p_payload->key_name)<>'number' or (p_payload->>key_name)!~'^[0-9]+$' then
        raise exception using errcode='22023',message='Use an integer version and amounts in whole kopeks.';
      end if;
    elsif key_name in ('moved_on','received_on','period_start') then
      if jsonb_typeof(p_payload->key_name)<>'string' or (p_payload->>key_name)!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        raise exception using errcode='22023',message='Use an ISO business date.';
      end if;
    elsif key_name in ('custom','confirmed_from_source','confirm_alfort','payments_complete') then
      if jsonb_typeof(p_payload->key_name)<>'boolean' then
        raise exception using errcode='22023',message='Use a boolean confirmation.';
      end if;
    elsif key_name<>'lines' and jsonb_typeof(p_payload->key_name)<>'string' then
      raise exception using errcode='22023',message='Invalid financial draft field type.';
    end if;
  end loop;

  if p_action in ('bank_add','bank_replace') then
    if jsonb_typeof(p_payload->'lines') is distinct from 'array' then
      raise exception using errcode='22023',message='Choose the acts for the full receipt.';
    end if;
    for line in select value from jsonb_array_elements(p_payload->'lines') loop
      if jsonb_typeof(line)<>'object' or jsonb_typeof(line->'order_id') is distinct from 'string'
        or jsonb_typeof(line->'expected_version') is distinct from 'number'
        or jsonb_typeof(line->'amount_kopeks') is distinct from 'number'
        or (line->>'expected_version')!~'^[0-9]+$' or (line->>'amount_kopeks')!~'^[0-9]+$' then
        raise exception using errcode='22023',message='Invalid act allocation.';
      end if;
      if exists(select from jsonb_object_keys(line) key
        where key not in ('order_id','expected_version','amount_kopeks')) then
        raise exception using errcode='22023',message='Unexpected act allocation field.';
      end if;
    end loop;
  end if;
end $$;

create function garage_journal.impact(p_action text,p_change jsonb) returns jsonb
language sql stable set search_path=pg_catalog as $$
  with cash_changes as (
    select entry,sign,date_trunc('month',(entry->>'moved_on')::date::timestamp)::date period_start,
      (entry->>'amount_kopeks')::bigint*sign as amount
    from (values (p_change->'before',-1),(p_change->'after',1)) v(entry,sign)
    where p_action in ('cash_add','cash_replace','cash_void') and jsonb_typeof(entry)='object'
  ), bank_changes as (
    select date_trunc('month',(entry->>'received_on')::date::timestamp)::date period_start,
      (entry->>'amount_kopeks')::bigint*sign as amount
    from (values (p_change->'before',-1),(p_change->'after',1)) v(entry,sign)
    where p_action in ('bank_add','bank_replace','bank_void') and jsonb_typeof(entry)='object'
  ), monthly_delta as (
    select period_start,sum(receipt) receipt,sum(outflow) outflow from (
      select period_start,case when entry->>'kind'='customer_cash' then amount else 0 end receipt,
        case when entry->>'kind'='customer_cash' then 0 else amount end outflow from cash_changes
      union all select period_start,amount,0 from bank_changes
    ) values_by_month group by period_start
  ), monthly_actual as (
    select d.*,
      coalesce((select sum(amount_kopeks) from garage_journal.visible_cash m
        where m.kind='customer_cash' and m.voided_at is null
          and m.moved_on>=d.period_start and m.moved_on<d.period_start+interval '1 month'),0)
      + coalesce((select sum(amount_kopeks) from garage_act.alfort_receipts r
        where r.received_on>=d.period_start and r.received_on<d.period_start+interval '1 month' and not exists(
          select from garage_act.alfort_receipt_cancellations c where c.receipt_id=r.id)),0) received_after,
      coalesce((select sum(amount_kopeks) from garage_journal.visible_cash m
        where m.kind<>'customer_cash' and m.voided_at is null
          and m.moved_on>=d.period_start and m.moved_on<d.period_start+interval '1 month'),0) outflow_after
    from monthly_delta d
  )
  select jsonb_build_object(
    'money_by_period',coalesce((select jsonb_agg(jsonb_build_object('period_start',period_start,
      'received_delta_kopeks',receipt::text,'outflow_delta_kopeks',outflow::text,'net_delta_kopeks',(receipt-outflow)::text,
      'received_before_kopeks',(received_after-receipt)::text,'received_after_kopeks',received_after::text,
      'outflow_before_kopeks',(outflow_after-outflow)::text,'outflow_after_kopeks',outflow_after::text,
      'net_before_kopeks',(received_after-receipt-outflow_after+outflow)::text,
      'net_after_kopeks',(received_after-outflow_after)::text) order by period_start) from monthly_actual),'[]'),
    'recipients',coalesce((select jsonb_agg(jsonb_build_object('period_start',period_start,
      'mechanic_id',entry->'mechanic_id','order_id',entry->'order_id','custom',entry->'custom',
      'kind',entry->'kind','payee',entry->'payee','delta_kopeks',amount,'sign',sign) order by sign)
      from cash_changes where entry->>'kind' in ('mechanic','mechanic_unpaid','contractor')),'[]'),
    'act_changes',coalesce(p_change->'act_changes','[]'),
    'expenses',coalesce(p_change->'expenses','[]'))
$$;

create function garage_journal.run(p_action text,p_payload jsonb,p_reason text,p_id uuid) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare change jsonb;
begin
  perform garage_journal.validate_draft(p_action,p_payload);
  case p_action
    when 'cash_add','cash_replace','cash_void' then change:=garage_journal.cash_change(p_action,p_payload,p_reason,p_id);
    when 'bank_add','bank_replace','bank_void' then change:=garage_journal.bank_change(p_action,p_payload,p_id);
    when 'expense_save','expense_void' then change:=garage_journal.expense_change(p_action,p_payload,p_id);
    when 'act_mark' then change:=garage_journal.act_change(p_payload);
  end case;
  return (change-'act_changes'-'expenses') || jsonb_build_object('impact',garage_journal.impact(p_action,change));
end $$;

create function garage_journal.token(p_action text,p_payload jsonb,p_change jsonb) returns text
language sql stable set search_path=pg_catalog as $$
  select encode(sha256(convert_to(jsonb_build_array(auth.uid(),p_action,p_payload,
    p_change-'id'-'source_id'-'replacement_id')::text,'UTF8')),'hex')
$$;

create function public.garage_journal_preview(p_action text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare change jsonb;
begin
  perform garage_journal.lock_owner();
  -- Evaluate the actual constraints in a savepoint. There is no committed
  -- movement, notification, mark, expense, or audit from a preview.
  begin
    change:=garage_journal.run(p_action,p_payload,'Предпросмотр',gen_random_uuid());
    raise sqlstate 'GJ001';
  exception when sqlstate 'GJ001' then
    if change is null then raise; end if;
  end;
  return (change-'id'-'source_id'-'replacement_id') ||
    jsonb_build_object('token',garage_journal.token(p_action,p_payload,change));
end $$;

create function public.garage_journal_apply(
  p_action text,p_payload jsonb,p_token text,p_reason text,p_request_id uuid
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor uuid:=garage_journal.lock_owner();
  prior garage_journal.commands%rowtype;
  why text:=nullif(regexp_replace(p_reason,'^[[:space:]]+|[[:space:]]+$','','g'),'');
  change jsonb;
  expense_change jsonb;
  target uuid;
  audit_after jsonb;
begin
  if p_request_id is null or p_token is null or p_token!~'^[0-9a-f]{64}$' or length(why)>240 then
    raise exception using errcode='22023',message='Provide a request ID, preview and valid reason.';
  end if;
  select * into prior from garage_journal.commands where request_id=p_request_id;
  if found then
    if prior.actor_id=actor and prior.action=p_action and prior.payload=p_payload
      and prior.preview_token=p_token and prior.reason is not distinct from p_reason then
      return prior.response;
    end if;
    raise exception using errcode='22023',message='Financial request ID already used.';
  end if;
  if exists(select from garage_cash.movements where id=p_request_id)
    or exists(select from garage_act.alfort_receipts where id=p_request_id)
    or exists(select from garage_journal.expenses where id=p_request_id) then
    raise exception using errcode='22023',message='Financial request ID already used.';
  end if;

  change:=garage_journal.run(p_action,p_payload,coalesce(why,'Подтверждение'),p_request_id);
  if p_token<>garage_journal.token(p_action,p_payload,change) then
    raise exception using errcode='40001',message='Financial preview has changed.',
      detail=jsonb_build_object('current',change->'before','draft',p_payload,'impact',change->'impact')::text;
  end if;
  if (change->>'reason_required')::boolean and why is null then
    raise exception using errcode='22023',message='Provide a reason for the financial correction.';
  end if;

  target:=(change->>'id')::uuid;
  audit_after:=case
    when p_action='cash_void' then garage_journal.cash_snapshot(target)
    when p_action='bank_void' then garage_journal.bank_snapshot(target)
    when p_action='expense_void' then garage_journal.expense_snapshot(target)
    else (change->'after') || jsonb_build_object('id',target)
  end;
  if p_action='act_mark' then
    audit_after:=change->'after';
  end if;
  perform garage_journal.record_audit(p_action,(change->>'source_id')::uuid,(change->>'replacement_id')::uuid,
    why,nullif(change->'before','null'),audit_after,p_request_id);
  for expense_change in select value from jsonb_array_elements(change->'impact'->'expenses') loop
    perform garage_journal.record_audit('expense_payment_change',(expense_change->'after'->>'id')::uuid,
      null,why,expense_change->'before',expense_change->'after',p_request_id);
  end loop;
  change:=change || jsonb_build_object('request_id',p_request_id,'after',audit_after,'version',audit_after->'version');
  insert into garage_journal.commands(request_id,actor_id,action,payload,preview_token,reason,response)
    values(p_request_id,actor,p_action,p_payload,p_token,p_reason,change);
  return change;
end $$;

-- Existing clients can still replay historic requests. Active journal records
-- require the journal protocol when they are corrected or cancelled.
create function garage_journal.managed(p_actions text[],p_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(
    select from garage_journal.audit a join garage_journal.commands c using(request_id)
    where a.action=any(p_actions) and (a.source_id=p_id or a.replacement_id=p_id)
  )
$$;

create or replace function public.garage_add_cash_movement(
  p_request_id uuid,p_kind text,p_moved_on date,p_amount_kopeks bigint,p_method text,
  p_order_id uuid,p_custom boolean,p_mechanic_id uuid,p_contractor text,p_note text,p_confirmed_from_source boolean
) returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare previous boolean; movement_id uuid;
begin
  perform garage_journal.lock_owner();
  previous:=exists(select from garage_cash.movements where id=p_request_id);
  if not previous and exists(select from garage_journal.commands where request_id=p_request_id) then
    raise exception using errcode='22023',message='Financial request ID already used.';
  end if;
  movement_id:=garage_cash.write_movement(p_request_id,p_kind,p_moved_on,p_amount_kopeks,p_method,
    p_order_id,p_custom,p_mechanic_id,p_contractor,p_note,p_confirmed_from_source);
  if not previous then
    perform garage_journal.record_audit('cash_add',movement_id,null,null,null,
      garage_journal.cash_snapshot(movement_id),p_request_id);
  end if;
  return movement_id;
end $$;

create or replace function public.garage_void_cash_movement(p_id uuid,p_reason text) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare before_data jsonb; movement_id uuid;
begin
  perform garage_journal.lock_owner();
  before_data:=garage_journal.cash_snapshot(p_id);
  if before_data is null then
    raise exception using errcode='22023',message='Movement unavailable.';
  end if;
  if before_data->>'voided_at' is null and garage_journal.managed(array['cash_add','cash_replace'],p_id) then
    raise exception using errcode='55000',message='Use the journal to confirm this correction.';
  end if;
  perform garage_journal.lock_cash_order((before_data->>'order_id')::uuid,(before_data->>'custom')::boolean);
  perform 1 from public.profiles where id=(before_data->>'mechanic_id')::uuid for share;
  movement_id:=garage_cash.archive_movement(p_id,p_reason);
  if before_data->>'voided_at' is null then
    perform garage_journal.record_audit('cash_void',movement_id,null,btrim(p_reason),before_data,
      garage_journal.cash_snapshot(movement_id),gen_random_uuid());
  end if;
  return movement_id;
end $$;

create or replace function public.garage_save_act_payment(p_order_id uuid,p_expected_version integer,p_channel text,p_status text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare before_data jsonb; mark jsonb;
begin
  perform garage_journal.lock_owner();
  perform 1 from public.garage_orders where id=p_order_id for update;
  perform 1 from garage_act.documents where order_id=p_order_id for update;
  before_data:=garage_journal.act_snapshot(p_order_id);
  if ((before_data->>'status') is distinct from p_status or (before_data->>'channel') is distinct from p_channel)
    and garage_journal.managed(array['act_mark'],p_order_id) then
    raise exception using errcode='55000',message='Use the journal to confirm this correction.';
  end if;
  mark:=garage_act.write_payment(p_order_id,p_expected_version,p_channel,p_status);
  if (before_data->>'version')::integer<>(mark->>'version')::integer then
    perform garage_journal.record_audit('act_mark',p_order_id,null,null,before_data,
      garage_journal.act_snapshot(p_order_id),gen_random_uuid());
  end if;
  return mark;
end $$;

create or replace function public.garage_save_alfort_receipt(
  p_request_id uuid,p_received_on date,p_amount_kopeks bigint,p_lines jsonb,p_confirm_alfort boolean
) returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare previous boolean; receipt_id uuid;
begin
  perform garage_journal.lock_owner();
  previous:=exists(select from garage_act.alfort_receipts where id=p_request_id);
  if not previous and exists(select from garage_journal.commands where request_id=p_request_id) then
    raise exception using errcode='22023',message='Financial request ID already used.';
  end if;
  receipt_id:=garage_act.write_alfort_receipt(p_request_id,p_received_on,p_amount_kopeks,p_lines,p_confirm_alfort);
  if not previous then
    perform garage_journal.record_audit('bank_add',receipt_id,null,null,null,
      garage_journal.bank_snapshot(receipt_id),p_request_id);
  end if;
  return receipt_id;
end $$;

create or replace function public.garage_cancel_alfort_receipt(p_receipt_id uuid) returns uuid
language plpgsql security definer set search_path=pg_catalog as $$
declare before_data jsonb; receipt_id uuid;
begin
  perform garage_journal.lock_owner();
  perform 1 from garage_act.alfort_receipts where id=p_receipt_id for update;
  before_data:=garage_journal.bank_snapshot(p_receipt_id);
  if (before_data->>'cancelled')::boolean is false
    and garage_journal.managed(array['bank_add','bank_replace'],p_receipt_id) then
    raise exception using errcode='55000',message='Use the journal to confirm this correction.';
  end if;
  perform o.id from public.garage_orders o join garage_act.alfort_receipt_lines l on l.order_id=o.id
    where l.receipt_id=p_receipt_id order by o.id for update of o;
  receipt_id:=garage_act.archive_alfort_receipt(p_receipt_id);
  if (before_data->>'cancelled')::boolean is false then
    perform garage_journal.record_audit('bank_void',receipt_id,null,'Отмена через прежний интерфейс',
      before_data,garage_journal.bank_snapshot(receipt_id),gen_random_uuid());
  end if;
  return receipt_id;
end $$;

revoke all on all functions in schema garage_journal from public,anon,authenticated,service_role;
revoke all on function public.garage_journal_preview(text,jsonb),public.garage_journal_apply(text,jsonb,text,text,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.garage_journal_preview(text,jsonb),public.garage_journal_apply(text,jsonb,text,text,uuid)
  to authenticated;

insert into public.garage_schema_migrations(version) values('20261222050001');
notify pgrst,'reload schema';
commit;
