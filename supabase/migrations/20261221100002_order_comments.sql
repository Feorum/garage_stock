begin;

create table garage_board.order_comments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.garage_orders(id) on delete cascade,
  actor_id uuid not null,
  author text not null,
  created_at timestamptz not null default clock_timestamp(),
  note text not null check (length(btrim(note)) between 1 and 2000)
);
create index order_comments_visit on garage_board.order_comments(order_id,created_at,id);
alter table garage_board.order_comments enable row level security;
revoke all on garage_board.order_comments from public,anon,authenticated,service_role;

-- A message predating the first check is already part of a live visit.
-- Reconcile a conflicting sheet checkbox against that visit instead of
-- replacing it with a synthetic history row. A message isn't a work mark.
alter function garage_board.alfort_order_impact(uuid) rename to impact_before_comments;
create function garage_board.alfort_order_impact(p_order uuid) returns jsonb
language sql stable strict set search_path=pg_catalog as $$
  select garage_board.impact_before_comments(p_order) ||
    case when exists(select from garage_board.order_comments where order_id=p_order)
      then '{"mechanic_comment":true}'::jsonb else '{}'::jsonb end
$$;
revoke all on function garage_board.alfort_order_impact(uuid),
  garage_board.impact_before_comments(uuid) from public,anon,authenticated,service_role;

create or replace function garage_board.alfort_checkbox_conflict(p_checked boolean,p_status text,p_impact jsonb)
returns boolean language sql immutable set search_path=pg_catalog as $$
  select coalesce((p_checked and p_status not in ('closed','published'))
    or (p_checked and p_status='published' and
      (p_impact @> '{"work":true}' or p_impact @> '{"calculation":true}' or p_impact @> '{"act":true}'
        or p_impact @> '{"pay":true}' or p_impact @> '{"ledger":true}' or p_impact @> '{"mechanic_comment":true}'))
    or (not p_checked and p_status='closed'),false)
$$;

-- Visibility in the conflict queue does not authorize stale tab writes.
-- Partial stage changes may never touch an OPS row, so check the same
-- working-list boundary on both of the new entry points explicitly.
create function garage_board.require_current_visit(p_order_id uuid) returns void
language plpgsql stable set search_path=pg_catalog as $$
declare active_id uuid; source_book uuid;
begin
  select id,source_id into active_id,source_book from garage_board.alfort_cutovers where reverted_at is null;
  if not found then return; end if;
  if (exists(select from garage_board.alfort_cutover_manifest where cutover_id=active_id and not custom and order_id=p_order_id)
      or exists(select from public.garage_sheet_orders where source_id=source_book and order_id=p_order_id)
      or exists(select from public.garage_manager_intake where source_id=source_book and order_id=p_order_id))
    and not exists(select from garage_board.alfort_mirror_bindings(source_book) b
      join garage_board.alfort_mirror_rows m on m.source_id=source_book and m.visit_key=b.visit_key
      join public.garage_orders o on o.id=b.order_id
      where b.order_id=p_order_id and lower(btrim(m.raw->>'completion'))='false'
        and garage_board.same_visit(o.vin,o.planned_date,b.visit_key)) then
    raise exception using errcode='40001',message='Refresh the ALFORT visit.';
  end if;
end $$;
revoke all on function garage_board.require_current_visit(uuid) from public,anon,authenticated,service_role;

create function garage_board.hide_order_reference(p_text text) returns text
language sql immutable strict set search_path=pg_catalog as $$
  select regexp_replace(p_text,'\mG-[0-9]{6,}\M','','gi')
$$;

create function garage_board.hide_order_references(p_data jsonb) returns jsonb
language sql immutable strict set search_path=pg_catalog as $$
  select coalesce(jsonb_object_agg(key,case when jsonb_typeof(value)='string' then
    to_jsonb(garage_board.hide_order_reference(value#>>'{}')) else value end),'{}'::jsonb)
  from jsonb_each(p_data)
$$;

create function public.garage_comment_order(p_order_id uuid,p_note text,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor uuid:=public.garage_lock_actor();
  message text:=regexp_replace(coalesce(p_note,''),'^[[:space:]]+|[[:space:]]+$','','g');
  author_name text;
  parent public.garage_orders%rowtype;
  saved garage_board.order_comments%rowtype;
  payload jsonb;
  receipt jsonb;
begin
  select name into author_name from public.profiles where id=actor and role='mechanic';
  if not found then
    raise exception using errcode='42501',message='Only a mechanic can comment on a visit.';
  end if;
  payload:=jsonb_build_object('operation','comment_order','order_id',p_order_id,'note',message);
  receipt:=public.garage_begin_request(p_request_id,payload);
  if receipt is not null then return receipt; end if;
  if message='' or length(message)>2000 or public.garage_private_note(message) then
    raise exception using errcode='22023',message='Use an operational note without financial information.';
  end if;
  if not public.garage_can_view_order(p_order_id) then
    raise exception using errcode='42501',message='Visit unavailable.';
  end if;
  select * into parent from public.garage_orders where id=p_order_id for update;
  if not found or not public.garage_can_view_order(parent.id) then
    raise exception using errcode='42501',message='Visit unavailable.';
  end if;
  if not garage_board.work_open(parent.id) then
    raise exception using errcode='40001',message='The visit is no longer open for work.';
  end if;
  perform garage_board.require_current_visit(parent.id);
  insert into garage_board.order_comments(order_id,actor_id,author,note)
  values(parent.id,actor,author_name,message) returning * into saved;

  -- The comment changes only the two audiences' board data.
  perform pg_advisory_xact_lock(1734439521,1836214051);
  insert into public.garage_board_updates as board(recipient_id)
    select p.id from public.profiles p where p.active and (p.role='admin' or p.id=actor)
    order by p.id on conflict(recipient_id) do update set revision=board.revision+1;
  return public.garage_finish_request(p_request_id,payload,jsonb_build_object(
    'order_id',saved.order_id,'id',saved.id,'author',saved.author,
    'created_at',saved.created_at,'note',garage_board.hide_order_reference(saved.note)));
end $$;

create function garage_board.alfort_manager_note(p_source uuid,p_raw jsonb) returns text
language sql stable set search_path=pg_catalog as $$
  select garage_board.hide_order_reference(coalesce(
    garage_board.alfort_strip_report(p_source,p_raw)->>'notes',''))
$$;

alter function public.garage_list_orders() rename to list_orders_before_order_comments;
alter function public.list_orders_before_order_comments() set schema garage_board;
revoke all on function garage_board.list_orders_before_order_comments() from public,anon,authenticated,service_role;

create function public.garage_list_orders() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  with listed as materialized (
    select item,pos,(item->>'id')::uuid as id
    from jsonb_array_elements(garage_board.list_orders_before_order_comments()) with ordinality visits(item,pos)
  ), sources as materialized (
    select s.source_id from public.garage_sheet_orders s join listed v on v.id=s.order_id
      where garage_board.is_alfort_feed(s.source_id)
    union
    select i.source_id from public.garage_manager_intake i join listed v on v.id=i.order_id
      where garage_board.is_alfort_feed(i.source_id)
  ), live_notes as (
    select b.order_id,source.source_id,garage_board.alfort_manager_note(source.source_id,m.raw) as note,
      garage_board.same_visit(v.item->>'vin',(v.item->>'planned_date')::date,m.visit_key) as verified
    from sources source cross join lateral garage_board.alfort_mirror_bindings(source.source_id) b
    join garage_board.alfort_mirror_rows m on m.source_id=source.source_id and m.visit_key=b.visit_key
    join listed v on v.id=b.order_id
  ), legacy_notes as (
    select i.order_id,i.source_id,garage_board.alfort_manager_note(i.source_id,i.latest_snapshot) as note,
      garage_board.same_visit(v.item->>'vin',(v.item->>'planned_date')::date,k.visit_key) as verified
    from sources source join public.garage_manager_intake i on i.source_id=source.source_id
    join listed v on v.id=i.order_id
    cross join lateral (select garage_board.alfort_day_key(i.latest_snapshot->>'date')||'|'||
      upper(btrim(i.latest_snapshot->>'vin')) as visit_key) k
    where i.latest_snapshot->>'profile'='alfort_v1'
      and not i.source_missing and cardinality(i.row_numbers)=1
      and k.visit_key ~ '^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$'
      and i.intake_key='identity:'||k.visit_key
      and (not garage_board.is_gpt_alfort(i.source_id) or not exists(
        select from garage_board.alfort_mirror_reads r where r.source_id=i.source_id))
      and exists(select from public.garage_sheet_order_keys(i.source_id) known
        where known.order_id=i.order_id and known.source_key=k.visit_key)
  ), notes as (
    select order_id,min(note) as note,count(*)=1 and bool_and(verified) as verified from (
      select * from live_notes union all select * from legacy_notes
    ) candidates group by order_id
  ), audience as (
    select public.garage_is_owner() as owner,auth.uid() as actor
  )
  select coalesce(jsonb_agg((v.item-'order_number')
    -- Older owner tabs call localeCompare on this key for same-day visits.
    -- Keep an empty string until those cached clients have been replaced.
    || case when a.owner then '{"order_number":""}'::jsonb else '{}'::jsonb end
    || case when conflict.blocked then jsonb_build_object(
      'alfort_source',null,'alfort_source_ambiguous',true)
      when jsonb_typeof(v.item->'alfort_source')='object' then jsonb_build_object(
      'alfort_source',garage_board.hide_order_references(v.item->'alfort_source'))
      else '{}'::jsonb end
    || jsonb_build_object(
    'manager_comment',case
      when conflict.blocked then ''
      when n.order_id is null then garage_board.hide_order_reference(v.item->>'manager_comment')
      when a.owner then n.note
      else garage_board.alfort_scrub(n.note,'manager_comment')
    end,
    'mechanic_comments',coalesce(messages.items,'[]'::jsonb)) order by v.pos),'[]'::jsonb)
  from listed v cross join audience a
  left join notes n on n.order_id=v.id
  cross join lateral (select n.verified is false or (
    jsonb_typeof(v.item->'alfort_source')='object' and not garage_board.same_visit(
      v.item->>'vin',(v.item->>'planned_date')::date,
      garage_board.alfort_day_key(v.item#>>'{alfort_source,date}')||'|'||
        garage_board.alfort_mirror_vin(v.item#>>'{alfort_source,vin}'))
  ) as blocked) conflict
  left join lateral (
    select jsonb_agg(jsonb_build_object('id',c.id,'author',c.author,'created_at',c.created_at,
      'note',garage_board.hide_order_reference(c.note)) order by c.created_at,c.id) as items
    from garage_board.order_comments c where c.order_id=v.id and (a.owner or c.actor_id=a.actor)
  ) messages on true
$$;

revoke all on function garage_board.hide_order_reference(text),garage_board.hide_order_references(jsonb),
  garage_board.alfort_manager_note(uuid,jsonb),
  public.garage_comment_order(uuid,text,uuid),public.garage_list_orders() from public,anon,authenticated,service_role;
grant execute on function public.garage_comment_order(uuid,text,uuid),public.garage_list_orders() to authenticated;

-- Keep the generated label and its sequence number behind the API.
revoke select on public.garage_orders from authenticated;
grant select (id,vehicle,vin,colour,vehicle_group_code,source,manager_label,status,instructions,due_date,planned_date,
  priority,version,created_by,created_at,closed_at,cancellation_reason,manager_comment,manager_comment_updated_at,order_type,deleted_at)
  on public.garage_orders to authenticated;
revoke select on public.garage_sheet_submissions from authenticated;
grant select (source_id,submission_id,external_order_id,revision,payload_hash,status,scope_snapshot,created_at)
  on public.garage_sheet_submissions to authenticated;

create or replace function garage_pay.worklist() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  return (
    -- The cached owner pay search calls toLocaleLowerCase on every field.
    select coalesce(jsonb_agg(jsonb_build_object('task_id',i.task_id,'order_id',o.id,'order_number','',
      'vehicle',o.vehicle,'work_name',c.work_name,'options',t.options,'completed_at',c.completed_at)
      || garage_pay.price_fields(i.task_id,(f.net_amount*100)::bigint,f.vat_rate)
      || garage_pay.payout(i.task_id,(f.net_amount*100)::bigint)
      order by c.completed_at desc,i.task_id),'[]'::jsonb)
    from garage_pay.items i join public.garage_task_completions c on c.task_id=i.task_id
    join public.garage_orders o on o.id=c.order_id join public.garage_order_tasks t on t.id=i.task_id and t.status='completed'
    left join public.garage_task_financials f on f.task_id=i.task_id
  );
end $$;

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
      case when p_kind='customer_cash' then c.agreed_total_kopeks end as customer_kopeks
    from public.garage_orders o
    left join garage_pay.commercial_terms c on c.order_id=o.id and p_kind='customer_cash'
    where o.deleted_at is null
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

-- The export retains its private snapshot of the original order labels.
revoke execute on function garage_cash.read_month(date) from authenticated;
create or replace function public.garage_cash_movements(p_month date) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(row-'order_number' order by pos),'[]'::jsonb)
  from jsonb_array_elements(garage_cash.read_month(p_month)) with ordinality movements(row,pos)
$$;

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
        from public.garage_orders
        where term='' or strpos(lower(concat_ws(' ',vehicle,vin)),term)>0
        union all
        select id,true,vehicle,null,null,visit_date,deleted_at is not null
        from garage_custom.orders
        where owner_id=auth.uid() and (term='' or strpos(lower(vehicle),term)>0)
      ) relevant order by order_date desc,order_no,order_id limit 60
    ) choice);
end $$;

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
      and r.work_date>=p_month and r.work_date<p_month+interval '1 month');
end $$;

alter function public.garage_alfort_mirror() rename to alfort_mirror_before_public_projection;
alter function public.alfort_mirror_before_public_projection() set schema garage_board;
revoke all on function garage_board.alfort_mirror_before_public_projection() from public,anon,authenticated,service_role;

create function public.garage_alfort_mirror() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  with mirror as materialized (select garage_board.alfort_mirror_before_public_projection() as data)
  select data||jsonb_build_object('rows',coalesce((
    select jsonb_agg(item||jsonb_build_object(
      'manager_comment',garage_board.alfort_manager_note((data->>'source_id')::uuid,item->'raw'),
      'raw',garage_board.hide_order_references(item->'raw'),
      'order_snapshot',case when jsonb_typeof(item->'order_snapshot')='object' then
        (item->'order_snapshot')-'order_number' end) order by pos)
    from jsonb_array_elements(data->'rows') with ordinality rows(item,pos)
  ),'[]'::jsonb)) from mirror
$$;
revoke all on function public.garage_alfort_mirror() from public,anon,authenticated,service_role;
grant execute on function public.garage_alfort_mirror() to authenticated;

create or replace function public.garage_alfort_cutover_audit(p_source_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare report jsonb;
begin
  if not public.garage_is_owner() or not garage_board.is_gpt_alfort(p_source_id) or not exists(
    select from public.garage_sheet_sources where id=p_source_id and owner_id=auth.uid()) then
    raise exception using errcode='42501',message='GPT ALFORT is unavailable.';
  end if;
  report:=garage_board.alfort_cutover_plan(p_source_id);
  return jsonb_set(report,'{archive_standard}',(
    select coalesce(jsonb_agg(item-'order_number' order by pos),'[]'::jsonb)
    from jsonb_array_elements(report->'archive_standard') with ordinality visits(item,pos)
  ));
end $$;

create or replace function garage_xlsx.december_snapshot(p_token_hash text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare binding garage_xlsx.registrations%rowtype;
        candidate bytea;
        difference integer:=0;
        previous_claims text:=current_setting('request.jwt.claims',true);
        previous_sub text:=current_setting('request.jwt.claim.sub',true);
        previous_role text:=current_setting('request.jwt.claim.role',true);
        snapshot jsonb;
begin
  if p_token_hash is null or length(p_token_hash)<>64 or p_token_hash collate "C" !~ '^[0-9a-f]{64}$' then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;
  select * into binding from garage_xlsx.registrations where active;
  if not found or binding.month_start<>date '2026-12-01' then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;
  candidate:=decode(p_token_hash,'hex');
  -- Compare the entire fixed-length digest without indexing by the supplied value.
  for offset_byte in 0..31 loop
    difference:=difference | (get_byte(candidate,offset_byte) # get_byte(binding.token_hash,offset_byte));
  end loop;
  if difference<>0 or not exists (
    select from public.profiles p where p.id=binding.owner_uuid and p.role='admin' and p.active
      and not p.registration_pending and p.removed_at is null
  ) then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;

  perform set_config('request.jwt.claims',jsonb_build_object('sub',binding.owner_uuid,'role','authenticated')::text,true);
  perform set_config('request.jwt.claim.sub',binding.owner_uuid::text,true);
  perform set_config('request.jwt.claim.role','authenticated',true);
  if auth.uid() is distinct from binding.owner_uuid or not public.garage_is_owner() then
    raise exception using errcode='42501',message='Workbook export access denied.';
  end if;

  with bounds as (
    select date '2026-12-01' as first_day,date '2027-01-01' as next_month
  ), order_rows as (
    select o.id as order_id,o.order_number as number,((o.closed_at at time zone 'Europe/Minsk')::date) as date,
      o.vehicle,o.vin,o.source,o.status
    from jsonb_to_recordset(garage_board.list_orders_before_order_comments()) as o(
      id uuid,order_number text,closed_at timestamptz,vehicle text,vin text,source text,status text
    )
    where o.order_number<>''
  ), visits as (
    select v.order_id,v.number,v.date,v.vehicle,v.vin,v.source
    from order_rows v cross join bounds b where v.status='closed' and v.date>=b.first_day and v.date<b.next_month
  ), acts as (
    select a.order_id,a.number,a.act_date as date,a.amount_kopeks,a.status,coalesce(o.vehicle,a.vehicle) as vehicle,
      o.number as order_number
    from bounds b cross join lateral jsonb_to_recordset(public.garage_act_payments()) as a(
      order_id uuid,number text,act_date date,amount_kopeks bigint,status text,vehicle text
    )
    left join order_rows o on o.order_id=a.order_id
    where a.act_date>=b.first_day and a.act_date<b.next_month
  ), receipts as (
    select r.id,r.received_on as date,r.amount_kopeks,
      (select jsonb_agg(to_jsonb(l) order by l.number,l.order_id) from jsonb_to_recordset(r.lines) as l(
        order_id uuid,number text,vehicle text,amount_kopeks bigint
      )) as lines
    from bounds b cross join lateral jsonb_to_recordset(public.garage_alfort_receipts()) as r(
      id uuid,received_on date,amount_kopeks bigint,cancelled boolean,lines jsonb
    )
    where not r.cancelled and r.received_on>=b.first_day and r.received_on<b.next_month
  ), payouts as (
    select p.id,p.moved_on as date,p.order_id,p.vehicle,p.payee,p.amount_kopeks,p.kind,p.custom,p.order_number
    from bounds b cross join lateral jsonb_to_recordset(garage_cash.read_month(b.first_day)) as p(
      id uuid,moved_on date,order_id uuid,vehicle text,payee text,amount_kopeks bigint,kind text,custom boolean,
      order_number text,voided_at timestamptz
    )
    where p.kind in ('mechanic','contractor') and p.voided_at is null
  )
  select jsonb_build_object(
    'month',to_char(b.first_day,'YYYY-MM'),
    'visits',coalesce((select jsonb_agg(to_jsonb(v) order by v.date,v.number,v.order_id) from visits v),'[]'::jsonb),
    'acts',coalesce((select jsonb_agg(to_jsonb(a) order by a.date,a.number,a.order_id) from acts a),'[]'::jsonb),
    'receipts',coalesce((select jsonb_agg(to_jsonb(r) order by r.date,r.id) from receipts r),'[]'::jsonb),
    'payouts',coalesce((select jsonb_agg(to_jsonb(p) order by p.date,p.id) from payouts p),'[]'::jsonb)
  ) into snapshot from bounds b;

  -- A failed statement rolls back these transaction-local changes automatically.
  perform set_config('request.jwt.claims',coalesce(previous_claims,''),true);
  perform set_config('request.jwt.claim.sub',coalesce(previous_sub,''),true);
  perform set_config('request.jwt.claim.role',coalesce(previous_role,''),true);
  return jsonb_build_object('project_ref',binding.project_ref,'installation_id',binding.installation_id,
    'month','2026-12','owner_uuid',binding.owner_uuid,'snapshot',snapshot);
end $$;

insert into public.garage_schema_migrations(version) values('20261221100002');
notify pgrst,'reload schema';
commit;
