begin;

-- Customer and workshop data have different lifetimes and different allowed fields.
-- Files, one-use identification and customer bank details never reach an RPC.
create schema garage_docs;
revoke all on schema garage_docs from public, anon, authenticated, service_role;
grant usage on schema garage_docs to authenticated;

create function garage_docs.valid_fields(data jsonb, keys text[]) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select case when jsonb_typeof(data)='object' then
    data ?& keys and data - keys = '{}'::jsonb
    and not exists (select from jsonb_each(data) e where jsonb_typeof(e.value)<>'string')
    and not exists (select from jsonb_each_text(data) e
      where length(e.value)>400 or e.value<>btrim(e.value) or e.value ~ '[[:cntrl:]]')
    else false end
$$;

-- Shared guard for reusable fields, including pasted blocks in workshop
-- addresses. Only the workshop's designated bank fields can contain accounts.
create function garage_docs.private_text(value text, workshop_bank boolean default false) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select value ~* '(паспорт|личный\s+номер|идентификационный\s+номер|инд\.\s*номер)'
    or regexp_replace(value,'[[:space:]-]','','g') ~* '[0-9]{7}[А-ЯA-Z][0-9]{3}[А-ЯA-Z]{2}[0-9]'
    or value ~* '(^|[^[:alnum:]])[А-ЯA-Z]{2}[ -]?[0-9]{7}([^0-9]|$)'
    or (not workshop_bank and (value ~* '(р\s*/\s*с|расч[её]тный\s+сч[её]т|\m(swift|iban|бик)\M)'
      or regexp_replace(value,'[[:space:]-]','','g') ~* 'BY[0-9]{2}[a-z0-9]{24}'))
$$;

create function garage_docs.valid_client(data jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select case when garage_docs.valid_fields(data,
    array['kind','name','address','signature','unp','postal','representative','basis']) then
    length(data->>'name') between 1 and 240
    and (case data->>'kind'
      when 'person' then (data->>'unp')||(data->>'postal')||(data->>'representative')||(data->>'basis')=''
      when 'company' then data->>'unp'='' or data->>'unp' ~ '^[0-9A-Za-zА-Яа-я]{9}$'
      else false end)
    and not exists (select from jsonb_each_text(data) e where e.key not in ('kind','unp') and garage_docs.private_text(e.value))
    else false end
$$;

create function garage_docs.valid_workshop(data jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select case when garage_docs.valid_fields(data, array['name','fullName','city','address','site','taxId',
    'account','bic','bank','bankAddress','phone','email','title','representative','basis','signature']) then
    data->>'name'<>'' and data->>'fullName'<>'' and data->>'address'<>'' and data->>'site'<>''
    and data->>'city'<>'' and data->>'taxId' ~ '^[0-9A-Za-zА-Яа-я]{9}$'
    and data->>'account'<>'' and data->>'bic'<>'' and data->>'bank'<>''
    and data->>'representative'<>'' and data->>'title'<>'' and data->>'basis'<>'' and data->>'signature'<>''
    and not exists (select from jsonb_each_text(data) e
      where garage_docs.private_text(e.value, e.key in ('account','bic','bank','bankAddress')))
    else false end
$$;

create table garage_docs.clients (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  id uuid not null,
  version integer not null check (version>0),
  -- Keep only the key and version after deletion so a late create retry
  -- cannot restore the removed profile. No historical fields are retained.
  profile jsonb check (profile is null or garage_docs.valid_client(profile)),
  primary key (owner_id,id)
);
create table garage_docs.workshops (
  owner_id uuid primary key references public.profiles(id) on delete cascade,
  version integer not null check (version>0),
  details jsonb not null check (garage_docs.valid_workshop(details))
);
alter table garage_docs.clients enable row level security;
alter table garage_docs.workshops enable row level security;
revoke all on all tables in schema garage_docs from public, anon, authenticated, service_role;

create function garage_docs.directory() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare actor uuid:=auth.uid();
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner required.'; end if;
  return jsonb_build_object(
    'workshop',(select jsonb_build_object('version',version,'details',details) from garage_docs.workshops where owner_id=actor),
    'clients',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'version',version,'profile',profile)
      order by lower(profile->>'name'),id),'[]'::jsonb) from garage_docs.clients where owner_id=actor and profile is not null));
end $$;

-- A stable client UUID and expected version make a lost reply safe to retry.
-- Avoid duplicating the directory in the general request/response history.
create function garage_docs.save_client(p_id uuid,p_expected_version integer,p_profile jsonb) returns integer
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); saved integer;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner required.'; end if;
  if p_id is null or coalesce(p_expected_version,-1)<0 or not garage_docs.valid_client(p_profile) then
    raise exception using errcode='22023',message='Check customer fields.';
  end if;
  if p_expected_version=0 then
    insert into garage_docs.clients(owner_id,id,version,profile) values(actor,p_id,1,p_profile)
      on conflict do nothing returning version into saved;
  else
    update garage_docs.clients set version=version+1,profile=p_profile
      where owner_id=actor and id=p_id and version=p_expected_version and profile is not null returning version into saved;
  end if;
  if saved is null then
    select version into saved from garage_docs.clients
      where owner_id=actor and id=p_id and version=p_expected_version+1 and profile=p_profile;
    if not found then raise exception using errcode='40001',message='Customer changed.'; end if;
  end if;
  return saved;
end $$;

create function garage_docs.delete_client(p_id uuid,p_expected_version integer) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor();
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner required.'; end if;
  if p_id is null or coalesce(p_expected_version,0)<1 then
    raise exception using errcode='22023',message='Check customer version.';
  end if;
  update garage_docs.clients set profile=null,version=version+1
    where owner_id=actor and id=p_id and version=p_expected_version and profile is not null;
  if not found and not exists(select from garage_docs.clients
      where owner_id=actor and id=p_id and version=p_expected_version+1 and profile is null) then
    raise exception using errcode='40001',message='Customer changed.';
  end if;
end $$;

create function garage_docs.save_workshop(p_expected_version integer,p_details jsonb) returns integer
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=public.garage_lock_actor(); saved integer;
begin
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner required.'; end if;
  if coalesce(p_expected_version,-1)<0 or garage_docs.valid_workshop(p_details) is not true then
    raise exception using errcode='22023',message='Check workshop fields.';
  end if;
  if p_expected_version=0 then
    insert into garage_docs.workshops(owner_id,version,details) values(actor,1,p_details)
      on conflict do nothing returning version into saved;
  else
    update garage_docs.workshops set version=version+1,details=p_details
      where owner_id=actor and version=p_expected_version returning version into saved;
  end if;
  if saved is null then
    select version into saved from garage_docs.workshops
      where owner_id=actor and version=p_expected_version+1 and details=p_details;
    if not found then raise exception using errcode='40001',message='Workshop changed.'; end if;
  end if;
  return saved;
end $$;

create function public.garage_document_directory() returns jsonb
language sql stable security invoker set search_path=pg_catalog as $$ select garage_docs.directory() $$;
create function public.garage_save_document_client(p_id uuid,p_expected_version integer,p_profile jsonb) returns integer
language sql security invoker set search_path=pg_catalog as $$
  select garage_docs.save_client(p_id,p_expected_version,p_profile)
$$;
create function public.garage_delete_document_client(p_id uuid,p_expected_version integer) returns void
language sql security invoker set search_path=pg_catalog as $$ select garage_docs.delete_client(p_id,p_expected_version) $$;
create function public.garage_save_document_workshop(p_expected_version integer,p_details jsonb) returns integer
language sql security invoker set search_path=pg_catalog as $$ select garage_docs.save_workshop(p_expected_version,p_details) $$;

revoke all on all functions in schema garage_docs from public, anon, authenticated, service_role;
revoke all on function public.garage_document_directory(), public.garage_save_document_client(uuid,integer,jsonb),
  public.garage_delete_document_client(uuid,integer), public.garage_save_document_workshop(integer,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function garage_docs.directory(), garage_docs.save_client(uuid,integer,jsonb),
  garage_docs.delete_client(uuid,integer), garage_docs.save_workshop(integer,jsonb),
  public.garage_document_directory(), public.garage_save_document_client(uuid,integer,jsonb),
  public.garage_delete_document_client(uuid,integer), public.garage_save_document_workshop(integer,jsonb) to authenticated;

insert into public.garage_schema_migrations(version) values('20261226190000');
notify pgrst,'reload schema';
commit;
