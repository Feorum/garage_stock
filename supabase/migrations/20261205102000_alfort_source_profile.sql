-- The verified ALFORT tab uses A:L. Its source evidence is independent of
-- application work and the ten-column Manager feedback channel.
begin;

alter table public.garage_sheet_pull_feeds add column alfort_capture_lease uuid;
alter table public.garage_manager_intake
  add column alfort_history boolean not null default false,
  add column alfort_history_keys text[] not null default array[]::text[],
  add column alfort_order_snapshot jsonb,
  add constraint garage_alfort_history_unlinked check (not alfort_history or order_id is null);
create index garage_alfort_history_source on public.garage_manager_intake(source_id) where alfort_history;

create function garage_board.is_alfort_feed(p_source_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from public.garage_sheet_pull_feeds where source_id=p_source_id and sheet_gid ~ '^0*1349432906$')
$$;

create function garage_board.alfort_day_key(p_value text) returns text
language sql immutable set search_path=pg_catalog as $$
  select case when btrim(p_value) ~ '^\d{4}-\d{2}-\d{2}$' then btrim(p_value)
    else (parts)[3]||'-'||lpad((parts)[2],2,'0')||'-'||lpad((parts)[1],2,'0') end
  from (select regexp_match(btrim(p_value),'^(\d{1,2})[./](\d{1,2})[./](\d{4})$') as parts) value
$$;

-- An unknown row position is never an identity. Compare source data when one
-- observation lacks a full date/VIN pair. False positives stay in Owner review.
create function garage_board.alfort_history_matches(p_previous jsonb,p_current jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select (upper(btrim(p_previous->>'vin')) ~ '^[A-HJ-NPR-Z0-9]{17}$'
    and upper(btrim(p_previous->>'vin'))=upper(btrim(p_current->>'vin')))
    or (garage_board.alfort_day_key(p_previous->>'date')=garage_board.alfort_day_key(p_current->>'date')
      and lower(nullif(btrim(p_previous->>'vehicle'),''))=lower(btrim(p_current->>'vehicle')))
$$;

create or replace function garage_board.garage_capture_manager_rows(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
<<capture>>
declare
  source public.garage_sheet_sources%rowtype; feed public.garage_sheet_pull_feeds%rowtype;
  item jsonb; raw jsonb; grouped record; selected public.garage_manager_intake%rowtype;
  source_key text; rows integer[]; observations jsonb; issues jsonb;
  first_item jsonb; suggested jsonb; safe_tasks jsonb; completed boolean; history boolean; confirmed_snapshot jsonb; linked uuid; seen uuid[]:=array[]::uuid[];
  bound_orders jsonb; missing_history_vins jsonb;
  alfort boolean:=garage_board.is_alfort_feed(p_source_id);
  managed_rows integer[]:=array[]::integer[]; managed_keys text[]; managed_hashes text[];
  history_rows integer[]:=array[]::integer[]; history_keys text[]:=array[]::text[]; matched_history_keys text[];
begin
  select * into source from public.garage_sheet_sources where id=p_source_id for update;
  if not found then raise exception using errcode='42501',message='Source unavailable.'; end if;
  select * into feed from public.garage_sheet_pull_feeds where source_id=p_source_id for update;
  if not found or p_lease_token is null or feed.lease_token is null or feed.lease_expires_at is null
    or feed.lease_token is distinct from p_lease_token or feed.state_version is distinct from p_expected_version
    or feed.lease_expires_at<=clock_timestamp() then
    raise exception using errcode='40001',message='The importer lease changed.';
  end if;
  if p_rows is null or jsonb_typeof(p_rows)<>'array' or jsonb_array_length(p_rows)>5000
    or octet_length(p_rows::text)>12582912 then raise exception 'Invalid source observations.'; end if;
  for item in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(item)<>'object' or exists(select 1 from jsonb_object_keys(item) k where k not in
      ('row_number','source_key','raw','suggested_order','suggested_tasks','issues'))
      or (item->>'row_number') is null or (item->>'row_number') !~ '^[0-9]{1,7}$'
      or (item->>'row_number')::integer not between 1 and 5000
      or (item->'source_key' is not null and item->'source_key'<>'null'::jsonb and
        (jsonb_typeof(item->'source_key')<>'string' or item->>'source_key' !~ '^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$'))
      or jsonb_typeof(item->'raw') is distinct from 'object'
      or jsonb_typeof(item->'suggested_tasks') is distinct from 'array'
      or jsonb_array_length(item->'suggested_tasks')>50
      or jsonb_typeof(item->'issues') is distinct from 'array' then raise exception 'Invalid source observation.'; end if;
    raw:=item->'raw';
    if (alfort and (raw->>'profile' is distinct from 'alfort_v1' or not raw ?& array[
        'date','day','manager_label','vehicle','vin','colour','wrapping','tint','completion','location','handover','notes']))
      or exists(select 1 from jsonb_object_keys(raw) k where k not in
        ('date','manager_label','vehicle','vin','colour','wrapping','tint','completion','notes')
        and (not alfort or k not in ('profile','day','location','handover')))
      or exists(select 1 from jsonb_each(raw) f where jsonb_typeof(f.value)<>'string')
      or octet_length(raw::text)>2097152 then raise exception 'Invalid private source fields.'; end if;
  end loop;
  -- Resolve bindings once under the source lock. A vanished historical VIN
  -- makes a replacement date uncertain until both visits can be distinguished.
  if alfort then
    select coalesce(jsonb_object_agg(k.source_key,k.order_id),'{}') into bound_orders
      from public.garage_sheet_order_keys(p_source_id) k;
    with present as (select value->>'source_key' as key from jsonb_array_elements(p_rows)),
    historical as (
      select unnest(i.alfort_history_keys) as key from public.garage_manager_intake i
        where i.source_id=p_source_id and i.alfort_history
      union select e.key from jsonb_each(feed.state->'entries') e where e.value->>'origin'='completed'
    )
    select coalesce(jsonb_object_agg(split_part(h.key,'|',2),true),'{}') into missing_history_vins
    from historical h where not exists(select from present r where r.key=h.key);
  end if;
  for grouped in
    with observed as materialized (
      select value as item,case when nullif(value->>'source_key','') is not null then 'identity:'||(value->>'source_key')
        else 'observation:'||public.garage_sheet_hash((case when alfort
          then (value->'raw')-array['day','wrapping','tint','completion','location','handover','notes'] else value->'raw' end)::text)
      end as key from jsonb_array_elements(p_rows)
    )
    select coalesce('owner:'||owned.id::text,exact.intake_key,historical.intake_key,observed.key) as key,
      jsonb_agg(observed.item order by (observed.item->>'row_number')::integer) as items
    from observed
    left join lateral (select i.id from public.garage_manager_intake i where i.source_id=p_source_id and i.owner_managed
      and (i.intake_key=observed.key or i.owner_source_keys @> array[observed.item->>'source_key'])
      order by i.created_at,i.id limit 1) owned on true
    left join public.garage_manager_intake exact on exact.source_id=p_source_id and exact.intake_key=observed.key
    -- Try incomplete history only for an unbound observation. When the old
    -- observation is still present, a different row remains its own visit.
    left join lateral (
      select i.intake_key from public.garage_manager_intake i
      where alfort and owned.id is null and exact.id is null and i.source_id=p_source_id and i.alfort_history
        and not coalesce(bound_orders ? (observed.item->>'source_key'),false)
        and ((observed.item->>'source_key')=any(i.alfort_history_keys)
          or ((cardinality(i.alfort_history_keys)=0 or observed.item->>'source_key' is null)
            and not exists(select from observed current_rows where current_rows.key=i.intake_key)
            and garage_board.alfort_history_matches(i.latest_snapshot,observed.item->'raw')))
      order by i.created_at,i.id limit 1
    ) historical on true
    group by 1
  loop
    first_item:=grouped.items->0; raw:=first_item->'raw'; source_key:=nullif(first_item->>'source_key','');
    suggested:=first_item->'suggested_order';
    if jsonb_typeof(suggested)='object' and public.garage_private_note(suggested->>'instructions') then
      suggested:=jsonb_set(suggested,'{instructions}','""'::jsonb);
    end if;
    select coalesce(jsonb_agg(case when public.garage_private_note(t->>'instructions') then jsonb_set(t,'{instructions}','""'::jsonb) else t end),'[]'::jsonb)
      into safe_tasks from jsonb_array_elements(first_item->'suggested_tasks') t;
    select array_agg((v->>'row_number')::integer order by (v->>'row_number')::integer),
      jsonb_agg(jsonb_build_object('row_number',(v->>'row_number')::integer,'raw',v->'raw') order by (v->>'row_number')::integer),
      bool_and(lower(btrim(v->'raw'->>'completion'))='true'),
      bool_or(lower(btrim(v->'raw'->>'completion'))='true')
      into rows,observations,completed,history from jsonb_array_elements(grouped.items) v;
    completed:=coalesce(completed,false);
    select coalesce(jsonb_agg(code order by code),'[]'::jsonb) into issues from (
      select distinct code from jsonb_array_elements(grouped.items) v
      cross join lateral jsonb_array_elements_text(v->'issues') code
      union select 'DUPLICATE_SOURCE_OBSERVATION' where cardinality(rows)>1
    ) all_codes;
    select i.* into selected from public.garage_manager_intake i where i.source_id=p_source_id and
      (i.intake_key=grouped.key or 'owner:'||i.id::text=grouped.key
        or (i.owner_managed and source_key is not null and i.owner_source_keys @> array[source_key]))
      order by i.owner_managed desc,i.created_at,i.id limit 1 for update;
    if not found and completed and not alfort then continue; end if;
    linked:=selected.order_id;
    if linked is null and source_key is not null and selected.alfort_history is not true then
      if alfort then
        linked:=(bound_orders->>source_key)::uuid;
      else
        select so.order_id into linked from public.garage_sheet_orders so
        where so.source_id=p_source_id and so.external_order_id::text=feed.state->'entries'->source_key->>'external_order_id';
      end if;
    end if;
    history:=alfort and (selected.alfort_history is true or (linked is null and
      (history is true or selected.source_completed is true or feed.state->'entries'->source_key->>'origin'='completed') is true));
    matched_history_keys:=case when history then array(
      select distinct k from (
        select unnest(selected.alfort_history_keys) k union
        select v->>'source_key' from jsonb_array_elements(grouped.items) v
      ) matches where k is not null order by k
    ) else array[]::text[] end;
    if alfort and not history and linked is null and missing_history_vins ? upper(btrim(raw->>'vin')) then
      issues:=issues||'["ALFORT_HISTORY_CONFLICT"]'::jsonb;
    end if;
    confirmed_snapshot:=case when alfort and cardinality(rows)=1 then raw else selected.alfort_order_snapshot end;
    if selected.id is null then
      insert into public.garage_manager_intake(source_id,intake_key,original_source_key,original_snapshot,original_observations,latest_snapshot,
        observations,row_numbers,suggested_order,suggested_tasks,issues,source_completed,order_id,alfort_history,alfort_order_snapshot,alfort_history_keys)
      values(p_source_id,grouped.key,source_key,raw,observations,raw,observations,rows,suggested,safe_tasks,issues,completed,linked,history,confirmed_snapshot,matched_history_keys)
      returning * into selected;
    elsif not alfort or selected.source_missing or
      row(selected.observations,selected.suggested_order,selected.suggested_tasks,selected.issues,
          selected.order_id,selected.alfort_history,selected.alfort_history_keys,selected.alfort_order_snapshot)
      is distinct from row(observations,suggested,safe_tasks,issues,linked,history,matched_history_keys,confirmed_snapshot) then
      update public.garage_manager_intake i set latest_snapshot=raw,observations=capture.observations,row_numbers=rows,
        suggested_order=suggested,suggested_tasks=safe_tasks,issues=capture.issues,
        source_completed=completed,source_missing=false,order_id=coalesce(i.order_id,linked),
        alfort_history=history,alfort_order_snapshot=confirmed_snapshot,alfort_history_keys=matched_history_keys,
        version=i.version+case when i.latest_snapshot is distinct from raw or i.suggested_order is distinct from suggested
          or i.suggested_tasks is distinct from safe_tasks or i.issues is distinct from capture.issues
          or i.source_completed is distinct from completed or i.alfort_history is distinct from history or i.source_missing or i.order_id is distinct from coalesce(i.order_id,linked)
          or public.garage_intake_content(i.observations) is distinct from public.garage_intake_content(capture.observations)
          or cardinality(i.row_numbers)<>cardinality(rows) then 1 else 0 end,
        updated_at=clock_timestamp()
      where i.id=selected.id returning * into selected;
    end if;
    seen:=array_append(seen,selected.id);
    if selected.owner_managed then managed_rows:=managed_rows||rows; end if;
    if history then
      history_rows:=history_rows||rows;
      history_keys:=history_keys||matched_history_keys;
    end if;
  end loop;
  update public.garage_manager_intake set source_missing=true,version=version+1,updated_at=clock_timestamp()
    where source_id=p_source_id and not(id=any(seen)) and not source_missing;
  select coalesce(array_agg(distinct k) filter(where k is not null),array[]::text[]) into managed_keys
    from public.garage_manager_intake i cross join lateral unnest(i.owner_source_keys) k
    where i.source_id=p_source_id and i.owner_managed;
  select coalesce(array_agg(distinct public.garage_sheet_hash(i.original_snapshot::text)),array[]::text[]) into managed_hashes
    from public.garage_manager_intake i where i.source_id=p_source_id and i.owner_managed;
  if alfort then
    update public.garage_sheet_pull_feeds set alfort_capture_lease=p_lease_token where source_id=p_source_id;
  end if;
  return jsonb_build_object('version',feed.state_version,'owner_managed_rows',to_jsonb(managed_rows),
    'owner_managed_keys',to_jsonb(managed_keys),'owner_managed_observations',to_jsonb(managed_hashes),
    'intakes_count',cardinality(seen))||case when alfort then jsonb_build_object(
      'alfort_historical_rows',history_rows,'alfort_historical_keys',history_keys) else '{}'::jsonb end;
end $$;

-- A physical row alone cannot authorize an ALFORT webhook. Require the exact
-- durable reader delivery and its still-current, unambiguous source observation.
alter function public.garage_ingest_sheet(uuid,text,jsonb) rename to ingest_sheet_before_alfort;
alter function public.ingest_sheet_before_alfort(uuid,text,jsonb) set schema garage_board;
revoke all on function garage_board.ingest_sheet_before_alfort(uuid,text,jsonb) from public,anon,authenticated,service_role;

create function public.garage_ingest_sheet(p_source_id uuid,p_secret text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  feed public.garage_sheet_pull_feeds%rowtype;
  intake public.garage_manager_intake%rowtype;
  visit_key text;
  captured_tasks jsonb;
  delivered_tasks jsonb;
  submission uuid;
begin
  if not garage_board.is_alfort_feed(p_source_id) then
    return garage_board.ingest_sheet_before_alfort(p_source_id,p_secret,p_payload);
  end if;
  perform 1 from public.garage_sheet_sources where id=p_source_id for update;
  perform public.garage_sheet_authenticate(p_source_id,p_secret);
  if p_payload->>'submission_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    submission:=(p_payload->>'submission_id')::uuid;
  end if;
  if exists(select from public.garage_sheet_submissions where source_id=p_source_id and submission_id=submission) then
    return garage_board.ingest_sheet_before_alfort(p_source_id,p_secret,p_payload);
  end if;
  select * into feed from public.garage_sheet_pull_feeds where source_id=p_source_id for update;
  visit_key:=(p_payload->'order'->>'planned_date')||'|'||upper(btrim(p_payload->'order'->>'vin'));
  if visit_key ~ '^\d{4}-\d{2}-\d{2}\|[A-HJ-NPR-Z0-9]{17}$'
    and feed.lease_expires_at>clock_timestamp() and feed.lease_token=feed.alfort_capture_lease
    and (feed.state->'entries'->visit_key#>'{pending,payload}')=p_payload
    and (feed.state->'entries'->visit_key#>>'{pending,profile}')='alfort_v1'
    and p_payload->>'action'='submit' and p_payload->'revision'='1'::jsonb
    and jsonb_typeof(p_payload->'tasks')='array' then
    select i.* into intake from public.garage_manager_intake i
      where i.source_id=p_source_id and i.intake_key='identity:'||visit_key
        and not i.alfort_history and not i.owner_managed and not i.source_missing
        and lower(btrim(i.latest_snapshot->>'completion'))='false'
        and cardinality(i.row_numbers)=1 and i.issues <@ '["INVALID_SOURCE_LOCATION"]'::jsonb
        and i.latest_snapshot->>'profile'='alfort_v1' and i.suggested_order=p_payload->'order'
        and i.order_id is null
      for update;
    if found then
      select jsonb_agg(t-'task_key' order by (t-'task_key')::text) into captured_tasks
        from jsonb_array_elements(intake.suggested_tasks) t;
      select jsonb_agg(t-'external_task_id' order by (t-'external_task_id')::text) into delivered_tasks
        from jsonb_array_elements(p_payload->'tasks') t;
      if captured_tasks=delivered_tasks then
        return garage_board.ingest_sheet_before_alfort(p_source_id,p_secret,p_payload);
      end if;
    end if;
  end if;
  return jsonb_build_object('status','conflict','submission_id',p_payload->'submission_id',
    'external_order_id',p_payload->'external_order_id','revision',p_payload->'revision',
    'error',jsonb_build_object('code','ORDER_CHANGED','message','ALFORT delivery requires the current confirmed reader observation.'));
end $$;

-- Existing text feedback and comment RPCs stay available on other feeds. An
-- outdated ALFORT reader cannot obtain feedback text or use J as a comment.
alter function public.garage_sheet_feedback(uuid,uuid,integer) set schema garage_board;
alter function public.garage_sync_manager_comments(uuid,uuid,integer,jsonb) set schema garage_board;
revoke all on function garage_board.garage_sheet_feedback(uuid,uuid,integer),
  garage_board.garage_sync_manager_comments(uuid,uuid,integer,jsonb) from public,anon,authenticated,service_role;

create function public.garage_sheet_feedback(p_source_id uuid,p_lease_token uuid,p_expected_version integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if garage_board.is_alfort_feed(p_source_id) then
    perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
    raise exception using errcode='22023',message='ALFORT spreadsheet feedback is read-only.';
  end if;
  return garage_board.garage_sheet_feedback(p_source_id,p_lease_token,p_expected_version);
end $$;

create function public.garage_sync_manager_comments(p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_comments jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if garage_board.is_alfort_feed(p_source_id) then
    perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
    raise exception using errcode='22023',message='ALFORT notes belong to the private A:L observation.';
  end if;
  return garage_board.garage_sync_manager_comments(p_source_id,p_lease_token,p_expected_version,p_comments);
end $$;

alter function public.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid) set schema garage_board;
revoke all on function garage_board.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid)
  from public,anon,authenticated,service_role;
create function public.garage_publish_manager_intake(p_intake_id uuid,p_expected_version integer,p_order jsonb,p_tasks jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare target_source uuid; visit_key text;
begin
  select i.source_id into target_source from public.garage_manager_intake i
    join public.garage_sheet_sources s on s.id=i.source_id
    where i.id=p_intake_id and i.order_id is null and s.owner_id=auth.uid();
  if target_source is not null and public.garage_is_owner() and garage_board.is_alfort_feed(target_source) then
    perform 1 from public.garage_sheet_sources where id=target_source for update;
    visit_key:=(p_order->>'planned_date')||'|'||upper(btrim(p_order->>'vin'));
    if exists(select from public.garage_sheet_pull_feeds f where f.source_id=target_source
      and f.state->'entries'->visit_key->>'origin'='completed')
      or exists(select from public.garage_manager_intake i where i.source_id=target_source and i.alfort_history
      and (i.id=p_intake_id or visit_key=any(i.alfort_history_keys)
        or (i.source_missing and upper(btrim(i.latest_snapshot->>'vin'))=upper(btrim(p_order->>'vin')))
        or (cardinality(i.alfort_history_keys)=0 and garage_board.alfort_history_matches(
          i.latest_snapshot,jsonb_build_object('vin',p_order->>'vin','date',p_order->>'planned_date','vehicle',p_order->>'vehicle'))))) then
      raise exception using errcode='40001',message='An ALFORT historical row cannot be published as work.';
    end if;
    if exists(select from public.garage_manager_intake i where i.id=p_intake_id and i.order_id is null
      and (i.issues ? 'ALFORT_HISTORY_CONFLICT' or i.latest_snapshot->>'profile' is distinct from 'alfort_v1'
        or lower(btrim(i.latest_snapshot->>'completion')) is distinct from 'false')) then
      raise exception using errcode='40001',message='Verify the ALFORT observation and its readiness checkbox before publication.';
    end if;
  end if;
  return garage_board.garage_publish_manager_intake(p_intake_id,p_expected_version,p_order,p_tasks,p_request_id);
end $$;

alter function public.garage_manager_intakes() set schema garage_board;
revoke all on function garage_board.garage_manager_intakes() from public,anon,authenticated,service_role;
create function public.garage_manager_intakes() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(
    case when i.alfort_history then jsonb_set(item,'{status}','"history"')
      when i.order_id is null and i.issues ? 'ALFORT_HISTORY_CONFLICT'
        then jsonb_set(item,'{status}','"identity_review"')
      else item end order by ordinal),'[]'::jsonb)
  from jsonb_array_elements(garage_board.garage_manager_intakes()) with ordinality as listed(item,ordinal)
  join public.garage_manager_intake i on i.id=(item->>'id')::uuid
$$;

-- Preserve ordinary clauses, measurements, dates, times and work fractions.
-- Withhold a whole clause if its financial meaning or an unlabelled amount
-- cannot be separated safely from the operational text.
create function garage_board.alfort_scrub(p_value text,p_field text default '') returns text
language plpgsql immutable set search_path=pg_catalog as $$
declare
  clause text;
  normalized_value text;
  without_operational_numbers text;
  pieces text[]:=array[]::text[];
  hidden boolean:=false;
  additional_letters constant text:='а-яёіўąćęłńóśźżàâæçéèêëîïôœùûüÿäöüß';
  letter constant text:='[[:alpha:]'||additional_letters||']';
  word_start constant text:='(^|[^[:alpha:]'||additional_letters||'])';
  word_end constant text:='([^[:alpha:]'||additional_letters||']|$)';
  number_start constant text:='(^|[^[:alnum:]'||additional_letters||'])';
  number_end constant text:='([^[:alnum:]'||additional_letters||']|$)';
  finance constant text:=word_start||'('||replace(
    'BYN|EUR|USD|VAT|GBP|RUB|PLN|UAH|CNY|JPY|CHF|CAD|BR|zł|zl|грн|руб@|копе@|[ўу][.]?[[:space:]]*е[.]?'||
    '|prices?|costs?|rates?|amounts?|discounts?|payments?|paid|payroll|payouts?|bonuses?|wages?|salar@|fees?|cash|invoice@|deposit@|commission@'||
    '|цен[аыуеой]@|стоимост@|скидк@|оплат@|доплат@|сумм@|ценник@|тариф@|ставк@|прайс@|зарплат@|заработ@|плат[её]ж@|деньг@|чаев@|ндс|налог@|долг@|зп|з/п|выплат@|бонус@|преми@'||
    '|гонорар@|предоплат@|аванс@|наличн@|касс@|безнал@|расч[её]т@|комисси@|аплат@|кошт@|зніжк@'||
    '|cena|cen[ęayą]|koszt@|płat@|platn@|gotówk@|kwot@|wycen@|wyplat@|wypłat@|wypłac@|premi@|rab[aą]t@'||
    '|preise?|kosten|zahlung@|lohn|rabatt|prix|coût|paiement|salaire|precio|pago|sueldo','@',letter||'*')||')'||word_end;
  operational_number constant text:='[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}[./][0-9]{1,2}[./][0-9]{2,4}'||
    '|[0-9]{1,2}:[0-9]{2}|[0-9]{1,2}[[:space:]]*/[[:space:]]*[0-9]{1,2}'||
    '|(этап|пост|бокс|слой|стадия)[[:space:]]+№?[[:space:]]*[0-9]{1,2}'||word_end||
    '|[0-9]{1,2}[[:space:]]+(числа|дня|дней|часа|часов|минут|этап)'||word_end||
    '|[0-9]+([.,][0-9]+)?[[:space:]]*(%|см|мм|cm|mm|шт|pcs|ml|мл)'||word_end;
  unlabelled_amount constant text:=number_start||
    '([0-9]{1,3}([[:space:].,]+[0-9]{3})+|[0-9]+[.,][0-9]{2}|'||
    case when p_field='vehicle' then '[0-9]{4,}' else '[0-9]+' end ||')'||number_end;
begin
  if p_value is null or p_value='' then return p_value; end if;
  if p_field='vin' and upper(btrim(p_value)) ~ '^[A-HJ-NPR-Z0-9]{17}$' then return p_value; end if;
  for clause in select regexp_split_to_table(p_value,E'[;\n\r]+|,(?=[[:space:]]+[^[:digit:][:space:]])') loop
    normalized_value:=translate(normalize(clause,NFKC),
      'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯІЎĄĆĘŁŃÓŚŹŻÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸÄÖÜ',
      'абвгдеёжзийклмнопрстуфхцчшщъыьэюяіўąćęłńóśźżàâæçéèêëîïôœùûüÿäöü');
    without_operational_numbers:=regexp_replace(normalized_value,operational_number,' ','gi');
    if p_field in ('date','handover') then
      without_operational_numbers:=regexp_replace(without_operational_numbers,
        number_start||'(0?[1-9]|[12][0-9]|3[01])[.](0?[1-9]|1[0-2])'||number_end,' ','g');
    end if;
    if public.garage_private_note(normalized_value)
      or normalized_value ~ '[\$€£₽¥₴₿₸₹¢₪₩₺₾₫₼₡₱₦]'
      or normalized_value ~* finance
      or normalized_value ~* ('[0-9][[:space:]]*(р[.]?|тыс[.]?|тысяч[аи]?|коп[.]?)'||word_end)
      or without_operational_numbers ~ '^[[:space:]+-]*[0-9][0-9[:space:].,+-]*$'
      or without_operational_numbers ~ unlabelled_amount then
      pieces:=array_append(pieces,'Скрыто');
      hidden:=true;
    else
      pieces:=array_append(pieces,clause);
    end if;
  end loop;
  if not hidden then return p_value; end if;
  return array_to_string(pieces,E'\n');
end $$;

create function garage_board.alfort_scrub_fields(p_data jsonb,p_fields text[]) returns jsonb
language sql immutable set search_path=pg_catalog as $$
  select p_data||coalesce(jsonb_object_agg(k,garage_board.alfort_scrub(v#>>'{}',k)), '{}'::jsonb)
  from jsonb_each(p_data) f(k,v) where k=any(p_fields) and jsonb_typeof(v)='string'
$$;

-- Explicit A:L allowlist. The mechanic never receives raw snapshots, row
-- observations, or an unrestricted JSON object through the orders endpoint.
create function garage_board.alfort_operational_source(p_raw jsonb) returns jsonb
language sql immutable strict set search_path=pg_catalog as $$
  select jsonb_build_object('profile','alfort_v1')||jsonb_object_agg(k,garage_board.alfort_scrub(p_raw->>k,k))
  from unnest(array['date','day','manager_label','vehicle','vin','colour','wrapping','tint','completion','location','handover','notes']) k
$$;

create function garage_board.alfort_operational_order(p_order jsonb) returns jsonb
language sql immutable strict set search_path=pg_catalog as $$
  select garage_board.alfort_scrub_fields(p_order,array['vehicle','vin','colour','manager_label','instructions','manager_comment'])
    ||jsonb_build_object('tasks',coalesce((
      select jsonb_agg(garage_board.alfort_scrub_fields(t,array['instructions','blocker_reason'])
        || case when t ? 'participants' then jsonb_build_object('participants',coalesce((
          select jsonb_agg(garage_board.alfort_scrub_fields(m,array['blocker_reason']) order by member_pos)
          from jsonb_array_elements(t->'participants') with ordinality members(m,member_pos)
        ),'[]'::jsonb)) else '{}'::jsonb end
        || case when t ? 'notes' then jsonb_build_object('notes',coalesce((
          select jsonb_agg(garage_board.alfort_scrub_fields(n,array['note']) order by note_pos)
          from jsonb_array_elements(t->'notes') with ordinality notes(n,note_pos)
        ),'[]'::jsonb)) else '{}'::jsonb end order by task_pos)
      from jsonb_array_elements(p_order->'tasks') with ordinality tasks(t,task_pos)
    ),'[]'::jsonb), 'vehicle_workflow',
      garage_board.alfort_scrub_fields(p_order->'vehicle_workflow',array['handoff_note','return_note']))
$$;

create function garage_board.is_alfort_order(p_order_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
  select exists(select from public.garage_sheet_orders so join public.garage_sheet_pull_feeds f on f.source_id=so.source_id
    where so.order_id=p_order_id and f.sheet_gid ~ '^0*1349432906$')
$$;
create function garage_board.alfort_raw_order_visible(p_order_id uuid) returns boolean
language sql security definer stable set search_path=pg_catalog as $$
  select public.garage_is_owner() or not (public.garage_can_view_order(p_order_id) and garage_board.is_alfort_order(p_order_id))
$$;
-- The browser uses garage_list_orders. These policies close the alternate raw
-- table paths for source-derived legacy instructions and application notes.
create policy garage_alfort_orders_projection on public.garage_orders as restrictive for select to authenticated
  using (garage_board.alfort_raw_order_visible(id));
create policy garage_alfort_tasks_projection on public.garage_order_tasks as restrictive for select to authenticated
  using (garage_board.alfort_raw_order_visible(order_id));
create policy garage_alfort_events_projection on public.garage_task_events as restrictive for select to authenticated
  using (note='' or garage_board.alfort_raw_order_visible(order_id));

alter function public.garage_list_orders() set schema garage_board;
revoke all on function garage_board.garage_list_orders() from public,anon,authenticated,service_role;
create function public.garage_list_orders() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(case when alfort.is_alfort then
    (case when role.is_owner then o else garage_board.alfort_operational_order(o) end)
      ||jsonb_build_object('alfort_source',case when public.garage_sheet_can_view(evidence.source_id) then evidence.alfort_order_snapshot
        else garage_board.alfort_operational_source(evidence.alfort_order_snapshot) end,
        'alfort_source_ambiguous',coalesce(cardinality(evidence.row_numbers)>1,false))
    else o end order by ordinal),'[]'::jsonb)
  from jsonb_array_elements(garage_board.garage_list_orders()) with ordinality listed(o,ordinal)
  cross join lateral (select public.garage_is_owner() as is_owner) role
  cross join lateral (select garage_board.is_alfort_order((o->>'id')::uuid) as is_alfort) alfort
  left join lateral (select i.source_id,i.alfort_order_snapshot,i.row_numbers from public.garage_manager_intake i
    where alfort.is_alfort and i.order_id=(o->>'id')::uuid and i.latest_snapshot->>'profile'='alfort_v1'
    order by i.alfort_order_snapshot is not null desc,i.updated_at desc,i.id limit 1) evidence on true
$$;

revoke all on function garage_board.is_alfort_feed(uuid),garage_board.alfort_day_key(text),garage_board.alfort_history_matches(jsonb,jsonb),
  garage_board.alfort_scrub(text,text),garage_board.alfort_scrub_fields(jsonb,text[]),
  garage_board.alfort_operational_source(jsonb),garage_board.alfort_operational_order(jsonb),
  garage_board.is_alfort_order(uuid),garage_board.alfort_raw_order_visible(uuid),
  public.garage_ingest_sheet(uuid,text,jsonb),public.garage_sheet_feedback(uuid,uuid,integer),
  public.garage_sync_manager_comments(uuid,uuid,integer,jsonb),public.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid),
  public.garage_manager_intakes(),public.garage_list_orders() from public,anon,authenticated,service_role;
grant execute on function public.garage_ingest_sheet(uuid,text,jsonb),public.garage_sheet_feedback(uuid,uuid,integer),
  public.garage_sync_manager_comments(uuid,uuid,integer,jsonb) to service_role;
grant execute on function garage_board.alfort_raw_order_visible(uuid),
  public.garage_publish_manager_intake(uuid,integer,jsonb,jsonb,uuid),public.garage_manager_intakes(),public.garage_list_orders()
  to authenticated;

insert into public.garage_schema_migrations(version) values('20261205102000');
notify pgrst,'reload schema';
commit;
