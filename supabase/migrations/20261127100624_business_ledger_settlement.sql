-- Preserve optional ledger annotations and calculate new settlement rows in the same audited save.
begin;

alter function garage_ledger.validate_cells(jsonb) rename to validate_typed_cells;
create function garage_ledger.validate_cells(p_cells jsonb) returns void
language plpgsql immutable set search_path=pg_catalog as $$
declare item record; core jsonb;
begin
  if jsonb_typeof(p_cells) is distinct from 'object' or octet_length(p_cells::text)>131072 then
    raise exception using errcode='22023',message='Invalid ledger cells.';
  end if;
  for item in select * from jsonb_each(p_cells) loop
    if item.value ? 'note' and (jsonb_typeof(item.value->'note') <> 'string' or length(item.value->>'note')>8000) then
      raise exception using errcode='22023',message='Invalid ledger note.';
    end if;
    if item.value ? 'origin_order' and (item.key <> 'C' or jsonb_typeof(item.value->'origin_order') <> 'string'
      or item.value->>'origin_order' !~ '^(standard|custom):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
      raise exception using errcode='22023',message='Invalid ledger order reference.';
    end if;
    if item.value ? 'expression' and (item.key !~ '^[BF-RY]$' or item.value->>'type' <> 'number'
      or jsonb_typeof(item.value->'expression') <> 'string' or length(item.value->>'expression')>300
      or item.value->>'formula' is not null
      or item.value->>'expression' !~ '^\s*=?\s*[+-]?\s*([0-9]+([.,][0-9]+)?|[.,][0-9]+)(\s*[+-]\s*([0-9]+([.,][0-9]+)?|[.,][0-9]+))*\s*$') then
      raise exception using errcode='22023',message='Invalid ledger amount expression.';
    end if;
  end loop;
  select coalesce(jsonb_object_agg(key,value-'note'-'expression'-'origin_order'),'{}'::jsonb) into core from jsonb_each(p_cells);
  perform garage_ledger.validate_typed_cells(core);
end $$;
revoke all on function garage_ledger.validate_cells(jsonb) from public,anon,authenticated,service_role;

create function garage_ledger.calculate_settlement(p_cells jsonb) returns jsonb
language plpgsql immutable set search_path=pg_catalog as $$
declare cells jsonb:=p_cells; item record; amount numeric; price numeric; expenses numeric; charge numeric;
begin
  for item in select key,value->>'expression' as expression from jsonb_each(cells) where value ? 'expression' loop
    -- Input grammar was checked by validate_cells. Do not execute spreadsheet text as SQL.
    select sum(term[1]::numeric) into amount
      from regexp_matches(replace(regexp_replace(item.expression,'[=[:space:]]','','g'),',','.'),
        '([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+))','g') as term;
    cells:=jsonb_set(cells,array[item.key,'value'],to_jsonb(amount));
  end loop;
  if exists(select 1 from jsonb_each(cells) where key ~ '^[BF-R]$'
      and jsonb_typeof(value->'value') not in ('number','null')) then
    raise exception using errcode='22023',message='Expected a numeric settlement input.';
  end if;
  price:=coalesce((cells->'B'->>'value')::numeric,0);
  select coalesce(sum((value->>'value')::numeric),0) into expenses from jsonb_each(cells) where key ~ '^[F-R]$';
  charge:=price*0.05;
  cells:=cells || jsonb_build_object(
    'S',jsonb_build_object('type','number','value',charge),
    'T',jsonb_build_object('type','number','value',charge),
    'U',jsonb_build_object('type','number','value',price-expenses-charge-charge));
  perform garage_ledger.validate_cells(cells);
  return cells;
end $$;
revoke all on function garage_ledger.calculate_settlement(jsonb) from public,anon,authenticated,service_role;

create or replace function garage_ledger.save_row(
  p_sheet_id uuid,p_row_id uuid,p_expected_version integer,p_cells jsonb,p_section text,
  p_archived boolean,p_reason text,p_request_id uuid
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  actor uuid:=garage_ledger.require_owner(); selected garage_ledger.rows%rowtype;
  sheet garage_ledger.sheets%rowtype; batch garage_ledger.imports%rowtype;
  receipt garage_ledger.requests%rowtype; payload jsonb; result jsonb; before_state jsonb;
  field record; original jsonb; previous jsonb; working jsonb:=p_cells;
  settlement_client boolean:=coalesce(p_cells->>'format'='garage-settlement-v1',false);
  adding boolean:=p_row_id is null; action_name text; reason text:=btrim(coalesce(p_reason,''));
begin
  if p_request_id is null or p_expected_version is null or p_archived is null or length(reason)>2000 then
    raise exception 'Invalid ledger save request.';
  end if;
  if settlement_client then
    if jsonb_typeof(p_cells->'cells') is distinct from 'object' or p_cells-array['format','cells']<>'{}'::jsonb then
      raise exception using errcode='22023',message='Invalid settlement payload.';
    end if;
    working:=p_cells->'cells';
  end if;
  -- Keep the receipt's cells.C.origin_order path intact for detach_removed_order.
  payload:=jsonb_build_object('action','save','sheet_id',p_sheet_id,'row_id',p_row_id,'expected_version',p_expected_version,
    'cells',working,'section',p_section,'archived',p_archived,'reason',p_reason);
  if settlement_client then payload:=payload||jsonb_build_object('format',p_cells->>'format'); end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request_id::text,0));
  select * into receipt from garage_ledger.requests where actor_id=actor and request_id=p_request_id;
  if found then
    if receipt.payload is distinct from payload then raise exception using errcode='22023',message='This request ID was already used for another change.'; end if;
    return receipt.response;
  end if;
  select * into sheet from garage_ledger.sheets where id=p_sheet_id;
  if not found then raise exception using errcode='42501',message='Ledger sheet unavailable.'; end if;
  -- Old tabs can change a number but retain its previous expression. Reject the
  -- entire edit before recalculation can silently discard that part of it.
  if sheet.metadata->>'profile'='settlement' and not settlement_client then
    raise exception using errcode='0A000',message='Open the current editor before saving a settlement.';
  elsif settlement_client and sheet.metadata->>'profile' is distinct from 'settlement' then
    raise exception using errcode='22023',message='This sheet does not accept a settlement payload.';
  end if;
  perform garage_ledger.validate_cells(working);
  select * into batch from garage_ledger.imports where id=sheet.import_id for update;
  if batch.status<>'ready' then raise exception using errcode='42501',message='Ledger import unavailable.'; end if;
  if p_section is null or not exists(select 1 from jsonb_array_elements(coalesce(sheet.metadata->'sections','[]')) s where s->>'id'=p_section) then
    raise exception 'Choose a section from this ledger sheet.';
  end if;
  if adding then
    if p_expected_version<>0 or p_archived then raise exception 'A new ledger row starts at version zero and is active.'; end if;
    if working='{}'::jsonb then raise exception 'Enter at least one ledger value.'; end if;
    selected.original_cells:='{}'::jsonb; selected.cells:='{}'::jsonb;
  else
    select * into selected from garage_ledger.rows where id=p_row_id and sheet_id=p_sheet_id for update;
    if not found then raise exception using errcode='42501',message='Ledger row unavailable.'; end if;
    if selected.version<>p_expected_version then
      raise exception using errcode='40001',message='This row changed in another session. Reload its latest version before saving.';
    end if;
    before_state:=jsonb_build_object('cells',selected.cells,'section',selected.section,'archived',selected.archived);
  end if;
  -- A save can edit inputs or override results, never replace source formulas.
  for field in select * from jsonb_each(working) loop
    original:=selected.original_cells->field.key; previous:=selected.cells->field.key;
    if field.value->>'formula' is distinct from original->>'formula' then
      raise exception 'Source formulas cannot be changed or added.';
    end if;
    if field.value->>'formula' is not null then
      if coalesce(field.value->'cached','null'::jsonb) is distinct from coalesce(original->'cached','null'::jsonb) then
        raise exception 'The source cached result cannot be changed.';
      end if;
      if coalesce((field.value->>'override')::boolean,false) then
        if (coalesce((previous->>'override')::boolean,false)=false
          or previous->'value' is distinct from field.value->'value'
          or previous->>'type' is distinct from field.value->>'type') and reason='' then
          raise exception 'Explain the manual calculation override.';
        end if;
      else
        working:=jsonb_set(working,array[field.key],original || case when field.value ? 'note' then jsonb_build_object('note',field.value->'note') else '{}'::jsonb end);
      end if;
    elsif coalesce((field.value->>'override')::boolean,false) then
      raise exception 'Only a calculated cell can have a manual override.';
    end if;
  end loop;
  if sheet.metadata->>'profile' in ('orders','settlement') and
    (p_section <> sheet.metadata->>'profile' or (not adding and p_section <> selected.section)) then
    raise exception using errcode='22023',message='Use the business section of the selected profile.';
  end if;
  if sheet.metadata->>'profile' = 'settlement' and selected.source_row is null then
    if not exists(select 1 from jsonb_each(working) where key not in ('S','T','U')
      and (value->>'value' is not null or length(value->>'note')>0)) then
      raise exception using errcode='22023',message='Enter a settlement input.';
    end if;
    working:=garage_ledger.calculate_settlement(working);
  elsif exists(select 1 from jsonb_each(working) where value ? 'expression' or value ? 'origin_order') then
    raise exception using errcode='22023',message='Order references and amount expressions belong to manual settlements.';
  end if;
  if exists(select 1 from jsonb_each(selected.original_cells) f
    where f.value->>'formula' is not null and not (working ? f.key)) then
    raise exception 'Calculated source cells must remain in the row.';
  end if;
  if adding then
    insert into garage_ledger.rows(sheet_id,source_row,section,position,original_cells,original_section,cells,created_by)
      values (p_sheet_id,null,p_section,(select coalesce(max(position),0)+1 from garage_ledger.rows where sheet_id=p_sheet_id),
        '{}',p_section,working,actor) returning * into selected;
    action_name:='add';
  else
    action_name:=case when p_archived and not selected.archived then 'archive' else 'edit' end;
    if working=selected.cells and p_section=selected.section and p_archived=selected.archived then
      raise exception 'There are no changes to save.';
    end if;
    update garage_ledger.rows set cells=working,section=p_section,archived=p_archived,
      version=version+1,updated_at=clock_timestamp() where id=selected.id returning * into selected;
  end if;
  insert into garage_ledger.revisions(row_id,version,actor_id,action,before_state,after_state,reason,request_id)
    values(selected.id,selected.version,actor,action_name,before_state,
      jsonb_build_object('cells',selected.cells,'section',selected.section,'archived',selected.archived),
      coalesce(nullif(reason,''),case when action_name='add' then 'Added a ledger row' when action_name='archive' then 'Archived a ledger row' else 'Edited ledger inputs' end),p_request_id);
  update garage_ledger.imports set revision=revision+1 where id=batch.id returning * into batch;
  result:=jsonb_build_object('row',to_jsonb(selected),'revision',batch.revision);
  insert into garage_ledger.requests(actor_id,request_id,payload,response) values(actor,p_request_id,payload,result);
  return result;
end $$;
insert into public.garage_schema_migrations(version) values ('20261127100624');
commit;
