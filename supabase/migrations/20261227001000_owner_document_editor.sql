begin;

-- Keep the permanent wording separate from the variable data of each visit.
-- Revision zero is the original form shipped with Garage.
create table garage_docs.contract_templates (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('person','company')),
  version integer not null check (version>0),
  body jsonb not null,
  primary key (owner_id,kind,version)
);
create table garage_docs.drafts (
  owner_id uuid not null,
  client_id uuid not null,
  standard_id uuid references public.garage_orders(id) on delete cascade,
  custom_id uuid references garage_custom.orders(id) on delete cascade,
  order_id uuid generated always as (coalesce(standard_id,custom_id)) stored,
  custom boolean generated always as (custom_id is not null) stored,
  kind text not null check (kind in ('invoice','workOrder','contract')),
  payload jsonb not null,
  version integer not null check (version>0),
  check (num_nonnulls(standard_id,custom_id)=1),
  foreign key(owner_id,client_id) references garage_docs.clients(owner_id,id) on delete cascade,
  primary key(owner_id,order_id,custom,kind,client_id)
);
alter table garage_docs.contract_templates enable row level security;
alter table garage_docs.drafts enable row level security;
revoke all on garage_docs.contract_templates, garage_docs.drafts from public, anon, authenticated, service_role;
create index document_draft_client on garage_docs.drafts(owner_id,client_id);

-- A removed client has only a retry marker. Do not retain client overrides.
create function garage_docs.client_draft_guard() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if new.profile is null then
    delete from garage_docs.drafts where owner_id=new.owner_id and client_id=new.id;
  elsif old.profile->>'kind' is distinct from new.profile->>'kind' then
    raise exception using errcode='22023',message='Create a different client for a different client type.';
  end if;
  return new;
end $$;
create trigger client_draft_guard after update of profile on garage_docs.clients
  for each row execute function garage_docs.client_draft_guard();

create function garage_docs.template_valid(p_kind text, data jsonb) returns boolean
language plpgsql immutable set search_path=pg_catalog as $$
declare slots text[] := array['{Заказчик}','{Мастерская}','{Должность}','{Подписант}','{Основание мастерской}'];
  field text; token text; content text;
begin
  if jsonb_typeof(data) is distinct from 'object' or p_kind not in ('person','company') or p_kind is null
    or data-array['title','opening','terms']<>'{}'::jsonb then return false; end if;
  if p_kind='company' then slots:=slots||array['{Представитель}','{Основание клиента}']; end if;
  foreach field in array array['title','opening','terms'] loop
    content:=data->>field;
    if jsonb_typeof(data->field) is distinct from 'string' or
      length(content) not between 1 and (case field when 'title' then 160 when 'opening' then 4000 else 40000 end)
      or replace(content,E'\n','') ~ '[[:cntrl:]]' or (field<>'terms' and position(E'\n' in content)>0)
      or garage_docs.private_text(regexp_replace(content,'расчетный счет Исполнителя','','gi')) then return false; end if;
    foreach token in array (case field when 'title' then array['{Номер}'] when 'terms' then array['{Срок}'] else slots end) loop
      if length(content)-length(replace(content,token,''))<>length(token) then return false; end if;
      content:=replace(content,token,'');
    end loop;
    if content ~ '[{}]' then return false; end if;
  end loop;
  return true;
end $$;

create function garage_docs.valid_text_map(data jsonb, allowed text[], bank boolean default false) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select case when jsonb_typeof(data)='object' then data-allowed='{}'::jsonb
    and not exists(select from jsonb_each(data) e where jsonb_typeof(e.value)<>'string')
    and not exists(select from jsonb_each_text(data) e where length(e.value)>400 or e.value ~ '[[:cntrl:]]'
      or garage_docs.private_text(e.value, bank and e.key in ('account','bic','bank','bankAddress')))
    else false end
$$;

create function garage_docs.valid_rows(rows_json jsonb, group_name text) returns boolean
language plpgsql immutable set search_path=pg_catalog as $$
declare item jsonb; keys text[]:=case group_name
    when 'parts' then array['name','count','unit','condition']
    when 'supplies' then array['name','count','unit','kopeks'] else array['name','count','kopeks'] end;
begin
  if jsonb_typeof(rows_json) is distinct from 'array' or jsonb_array_length(rows_json)>200 then return false; end if;
  for item in select value from jsonb_array_elements(rows_json) loop
    if jsonb_typeof(item)<>'object' or not (item ?& keys) or item-keys<>'{}'::jsonb
      or length(item->>'name')>24000 or length(item->>'unit')>30 or length(item->>'condition')>240
      or length(item->>'count')>13 or (item->>'count') !~ '^[0-9.,]*$'
      or exists(select from jsonb_each(item) e where e.key<>'kopeks' and jsonb_typeof(e.value)<>'string')
      or exists(select from jsonb_each_text(item) e where replace(e.value,E'\n','') ~ '[[:cntrl:]]'
        or garage_docs.private_text(e.value))
      or (item ? 'kopeks' and item->'kopeks'<>'null'::jsonb and
          (jsonb_typeof(item->'kopeks')<>'number' or item->>'kopeks' !~ '^(0|[1-9][0-9]{0,11})$'))
    then return false; end if;
  end loop;
  return true;
end $$;

create function garage_docs.draft_valid(p_kind text, party text, data jsonb) returns boolean
language plpgsql immutable set search_path=pg_catalog as $$
declare keys text[]:=array['source','clientVersion','shopVersion','templateVersion','fields',
    'customer','shop','works','supplies','parts','includePlanned','combineInvoice'];
  doc text[]:=array['number','date']; customer text[]:=array['name'];
  shop text[]:=array['name','taxId']; k text;
begin
  if jsonb_typeof(data) is distinct from 'object' or octet_length(data::text)>262144
      or not(data ?& keys) or data-keys<>'{}'::jsonb
      or jsonb_typeof(data->'source')<>'string' or data->>'source' !~ '^[a-f0-9]{64}$'
      or jsonb_typeof(data->'includePlanned')<>'boolean' or jsonb_typeof(data->'combineInvoice')<>'boolean'
      or (p_kind<>'invoice' and (data->'includePlanned'<>'false'::jsonb or data->'combineInvoice'<>'false'::jsonb))
      or (p_kind<>'contract' and data->'templateVersion'<>'0'::jsonb)
      or (p_kind='contract' and data->'works'<>'[]'::jsonb)
      or (p_kind<>'workOrder' and (data->'supplies'<>'[]'::jsonb or data->'parts'<>'[]'::jsonb)) then return false; end if;
  foreach k in array array['clientVersion','shopVersion','templateVersion'] loop
    if jsonb_typeof(data->k)<>'number' or data->>k !~ '^(0|[1-9][0-9]{0,8})$' then return false; end if;
  end loop;
  if p_kind<>'workOrder' then
    shop:=shop||array['address','account','bic','bank','bankAddress','phone','email'];
  end if;
  case p_kind
    when 'contract' then
      doc:=doc||array['endDate'];
      customer:=customer||array['address','signature'];
      if party='company' then customer:=customer||array['unp','postal','representative','basis']; end if;
      shop:=shop||array['fullName','city','title','representative','basis','signature'];
    when 'invoice' then doc:=doc||array['vehicle','plate'];
    when 'workOrder' then
      doc:=doc||array['endDate','plate','brand','model','vin','year','mileage','carOwner','preparedBy'];
      customer:=customer||array['address'];
      shop:=shop||array['site'];
    else return false;
  end case;
  return garage_docs.valid_text_map(data->'fields',doc) and (data->'fields') ?& doc
    and garage_docs.valid_text_map(data->'customer',customer) and garage_docs.valid_text_map(data->'shop',shop,true)
    and garage_docs.valid_rows(data->'works','works') and garage_docs.valid_rows(data->'supplies','supplies')
    and garage_docs.valid_rows(data->'parts','parts');
end $$;

create function garage_docs.require_visit(p_order_id uuid,p_custom boolean) returns void
language plpgsql stable set search_path=pg_catalog as $$
begin
  if not public.garage_is_owner() or p_custom is null or p_order_id is null or
     (p_custom and not exists(select from garage_custom.orders where id=p_order_id and deleted_at is null and owner_id=auth.uid())) or
     (not p_custom and not exists(select from public.garage_orders where id=p_order_id and deleted_at is null and status<>'cancelled'))
  then raise exception using errcode='42501',message='Owner visit required.'; end if;
end $$;

-- A private read token binds the draft to its visit and current customer
-- prices. An order lock alone cannot detect an intervening task price change.
create function garage_docs.visit_token(p_order_id uuid,p_custom boolean,p_kind text) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare stamp jsonb:=jsonb_build_array(p_order_id,p_custom,p_kind);
begin
  if p_kind<>'contract' then
    if p_custom then
      select stamp||jsonb_build_array(o.version,o.status,o.customer_kopeks,o.customer_price_mode)
        into stamp from garage_custom.orders o where id=p_order_id and owner_id=auth.uid();
    else
      select stamp||jsonb_build_array(o.version,o.status,o.vehicle,o.vehicle_group_code,o.vin,c.agreed_total_kopeks,
        (select jsonb_agg(jsonb_build_array(t.id,t.status,t.work_code,t.work_name,t.options,l.customer_kopeks)
          order by t.id) from public.garage_order_tasks t
          left join garage_pay.commercial_lines(p_order_id) l on l.task_id=t.id
          where t.order_id=o.id and t.status<>'cancelled' and t.work_code not in ('OPS_PREP','OPS_HEAT')))
        into stamp from public.garage_orders o left join garage_pay.commercial_terms c on c.order_id=o.id
        where o.id=p_order_id;
    end if;
  end if;
  return encode(sha256(convert_to(stamp::text,'UTF8')),'hex');
end $$;

create function garage_docs.editor(p_order_id uuid,p_custom boolean,p_id uuid,p_kind text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare actor uuid:=auth.uid(); party text; saved garage_docs.drafts%rowtype; latest jsonb; pinned jsonb;
begin
  perform garage_docs.require_visit(p_order_id,p_custom);
  if p_kind is null or p_kind not in ('contract','invoice','workOrder') then
    raise exception using errcode='22023',message='Invalid document type.'; end if;
  if p_id is null then
    return (select coalesce(jsonb_agg(client_id),'[]') from garage_docs.drafts
      where owner_id=actor and order_id=p_order_id and custom=p_custom and kind=p_kind);
  end if;
  select profile->>'kind' into party from garage_docs.clients where owner_id=actor and id=p_id;
  if party is null then raise exception using errcode='42501',message='Client unavailable.'; end if;
  select * into saved from garage_docs.drafts
    where owner_id=actor and order_id=p_order_id and custom=p_custom and client_id=p_id and kind=p_kind;
  if p_kind='contract' then
    select jsonb_build_object('version',version,'body',body) into latest from garage_docs.contract_templates
      where owner_id=actor and kind=party order by version desc limit 1;
    select jsonb_build_object('version',version,'body',body) into pinned from garage_docs.contract_templates
      where owner_id=actor and kind=party and version=(saved.payload->>'templateVersion')::integer;
  end if;
  return jsonb_build_object('version',coalesce(saved.version,0),'payload',saved.payload,'latest',latest,'pinned',pinned,
    'source',garage_docs.visit_token(p_order_id,p_custom,p_kind));
end $$;

create function garage_docs.save_template(p_kind text,p_expected_version integer,p_payload jsonb) returns integer
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); current_version integer; previous jsonb;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner required.'; end if;
  if coalesce(p_expected_version,-1)<0 or not garage_docs.template_valid(p_kind,p_payload) then
    raise exception using errcode='22023',message='Check template fields.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('garage_docs:'||actor::text||p_kind,0));
  select version,body into current_version,previous from garage_docs.contract_templates
    where owner_id=actor and kind=p_kind order by version desc limit 1;
  if coalesce(current_version,0)<>p_expected_version then
    if current_version=p_expected_version+1 and previous=p_payload then return current_version; end if;
    raise exception using errcode='40001',message='Template changed.';
  end if;
  insert into garage_docs.contract_templates(owner_id,kind,version,body)
    values (actor,p_kind,p_expected_version+1,p_payload);
  return p_expected_version+1;
end $$;

create function garage_docs.save_draft(p_order_id uuid,p_custom boolean,p_id uuid,p_kind text,
  p_expected_version integer,p_payload jsonb) returns integer
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); party text; cv integer; sv integer; current_template integer:=0;
  saved garage_docs.drafts%rowtype; requested integer;
begin
  perform garage_docs.require_visit(p_order_id,p_custom);
  if p_custom then
    perform from garage_custom.orders where id=p_order_id and deleted_at is null and owner_id=actor for share;
  else
    perform from public.garage_orders where id=p_order_id and deleted_at is null and status<>'cancelled' for share;
  end if;
  if not found then raise exception using errcode='42501',message='Visit unavailable.'; end if;
  select profile->>'kind',version into party,cv from garage_docs.clients where owner_id=actor and id=p_id for share;
  select version into sv from garage_docs.workshops where owner_id=actor for share;
  if party is null or sv is null then raise exception using errcode='42501',message='Parties unavailable.'; end if;
  if coalesce(p_expected_version,-1)<0 or garage_docs.draft_valid(p_kind,party,p_payload) is not true then
    raise exception using errcode='22023',message='Check draft fields.'; end if;
  -- Keep 55P03 retryable. Only a verified change should trigger a refresh.
  if not p_custom and p_kind<>'contract' then
    perform id from public.garage_order_tasks where order_id=p_order_id order by id for share nowait;
  end if;
  if garage_docs.visit_token(p_order_id,p_custom,p_kind) is distinct from p_payload->>'source' then
    raise exception using errcode='40001',message='Order or customer prices changed.';
  end if;
  if p_kind='contract' then
    perform pg_advisory_xact_lock(hashtextextended('garage_docs:'||actor::text||party,0));
    select coalesce(max(version),0) into current_template from garage_docs.contract_templates
      where owner_id=actor and kind=party;
  end if;
  requested:=(p_payload->>'templateVersion')::integer;
  perform pg_advisory_xact_lock(hashtextextended('garage_draft:'||actor::text||p_order_id::text||p_custom::text||p_id::text||p_kind,0));
  select * into saved from garage_docs.drafts
    where owner_id=actor and order_id=p_order_id and custom=p_custom and client_id=p_id and kind=p_kind for update;
  if coalesce(saved.version,0)<>p_expected_version then
    if saved.version=p_expected_version+1 and saved.payload=p_payload then return saved.version; end if;
    raise exception using errcode='40001',message='Draft changed.';
  end if;
  if cv<>(p_payload->>'clientVersion')::integer or sv<>(p_payload->>'shopVersion')::integer
    or (requested<>current_template and requested is distinct from (saved.payload->>'templateVersion')::integer)
  then raise exception using errcode='40001',message='Document sources changed.'; end if;
  insert into garage_docs.drafts(owner_id,client_id,standard_id,custom_id,kind,version,payload)
    values (actor,p_id,case when not p_custom then p_order_id end,case when p_custom then p_order_id end,
            p_kind,p_expected_version+1,p_payload)
    on conflict (owner_id,order_id,custom,kind,client_id) do update
      set version=excluded.version,payload=excluded.payload;
  return p_expected_version+1;
end $$;

create function public.garage_document_editor(p_order_id uuid,p_custom boolean,p_id uuid,p_kind text)
returns jsonb language sql stable security invoker set search_path=pg_catalog as $$
  select garage_docs.editor(p_order_id,p_custom,p_id,p_kind)
$$;
create function public.garage_save_document_template(p_kind text,p_expected_version integer,p_payload jsonb)
returns integer language sql security invoker set search_path=pg_catalog as $$
  select garage_docs.save_template(p_kind,p_expected_version,p_payload)
$$;
create function public.garage_save_document_draft(p_order_id uuid,p_custom boolean,p_id uuid,p_kind text,
    p_expected_version integer,p_payload jsonb)
returns integer language sql security invoker set search_path=pg_catalog as $$
  select garage_docs.save_draft(p_order_id,p_custom,p_id,p_kind,p_expected_version,p_payload)
$$;

revoke all on function garage_docs.visit_token(uuid,boolean,text), garage_docs.client_draft_guard(),
  garage_docs.template_valid(text,jsonb), garage_docs.valid_text_map(jsonb,text[],boolean),
  garage_docs.valid_rows(jsonb,text), garage_docs.draft_valid(text,text,jsonb), garage_docs.require_visit(uuid,boolean),
  garage_docs.editor(uuid,boolean,uuid,text), garage_docs.save_template(text,integer,jsonb),
  garage_docs.save_draft(uuid,boolean,uuid,text,integer,jsonb), public.garage_document_editor(uuid,boolean,uuid,text),
  public.garage_save_document_template(text,integer,jsonb), public.garage_save_document_draft(uuid,boolean,uuid,text,integer,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function garage_docs.editor(uuid,boolean,uuid,text), garage_docs.save_template(text,integer,jsonb),
  garage_docs.save_draft(uuid,boolean,uuid,text,integer,jsonb), public.garage_document_editor(uuid,boolean,uuid,text),
  public.garage_save_document_template(text,integer,jsonb), public.garage_save_document_draft(uuid,boolean,uuid,text,integer,jsonb)
  to authenticated;
insert into public.garage_schema_migrations(version) values('20261227001000');
notify pgrst,'reload schema';
commit;
