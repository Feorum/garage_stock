begin;

-- Keep previously issued documents on their original layout.
alter table garage_act.documents drop constraint documents_act_format_check,
  add constraint documents_act_format_check check(act_format in ('weighted','discount','names','grouped'));

create or replace function garage_act.save_document(p_order_id uuid,p_number text,p_contract_number text,p_contract_date date,
    p_act_date date,p_expected_version integer,p_expected_order_version integer,p_expected_amounts jsonb,p_vin text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare
  current_doc garage_act.documents%rowtype;
  previous_number text;
  expected_chunks integer;
  order_vin text;
  order_version integer;
  amounts jsonb;
  quote jsonb;
  requested_format text:='weighted';
  use_snapshot boolean:=p_expected_amounts ? 'quote';
  agreed bigint;
  listed_sum bigint;
  number_input text:=btrim(p_number);
  contract_input text:=btrim(p_contract_number);
  vin_input text;
begin
  perform public.garage_lock_actor();
  if not public.garage_is_owner() then raise exception using errcode='42501',message='Owner access required.'; end if;
  select o.vin,o.version into order_vin,order_version from public.garage_orders o where o.id=p_order_id and o.status='closed' for update;
  if not found then raise exception using errcode='22023',message='Choose a closed order.'; end if;
  select * into current_doc from garage_act.documents where order_id=p_order_id;
  vin_input:=btrim(coalesce(p_vin,current_doc.vin,order_vin));
  if p_expected_version is null or p_expected_version<0 or number_input is null
    or number_input !~ '^[1-9][0-9]{0,14}/(0[1-9]|1[0-2])$' or split_part(number_input,'/',2)<>to_char(p_act_date,'MM')
    or coalesce(length(contract_input),0) not between 1 and 120
    or contract_input ~ '[[:cntrl:]]' or coalesce(length(vin_input),0) not between 1 and 40 or vin_input ~ '[[:cntrl:]]'
    or p_contract_date is null or p_act_date is null or p_act_date not between date '0001-01-01' and date '9999-12-31'
    or p_contract_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception using errcode='22023',message='Check the act number, VIN and contract fields.';
  end if;
  -- A price writer locks its task. Keep the order and its completed tasks stable
  -- while comparing the customer amounts used to generate this exact download.
  perform t.id from public.garage_order_tasks t where t.order_id=p_order_id and t.status='completed' order by t.id for share;
  if use_snapshot then
    requested_format:=p_expected_amounts->>'mode';
    quote:=coalesce(current_doc.pricing_snapshot,garage_act.price_quote(p_order_id));
    if quote is null then raise exception using errcode='22023',message='Completed work required.'; end if;
    if p_expected_amounts->'quote' is distinct from quote then raise exception using errcode='40001',message='Act prices changed.'; end if;
    agreed:=(quote->>'agreed_total_kopeks')::bigint;
    if requested_format is null or requested_format not in ('weighted','discount','names','grouped')
      or (agreed is null and requested_format not in ('weighted','grouped')) then
      raise exception using errcode='22023',message='Choose an available act format.'; end if;
    if current_doc.order_id is not null and
       (requested_format='grouped') is distinct from (current_doc.act_format='grouped') then
      raise exception using errcode='22023',message='Issued acts keep their original work format.';
    end if;
    if requested_format in ('weighted','grouped') then
      select case when count(*)=count(value) then sum(value::bigint) end into listed_sum from jsonb_each_text(quote->'allocated');
      if listed_sum is null or (agreed is not null and agreed<>listed_sum) then
        raise exception using errcode='22023',message='Weighted work must add up to the agreed total.'; end if;
    end if;
    if requested_format='discount' then
      select case when count(*)=count(value) then sum(value::bigint) end into listed_sum from jsonb_each_text(quote->'listed');
      if listed_sum is null or listed_sum<agreed then
        raise exception using errcode='22023',message='A discount requires a complete listed total at least as large as the agreed price.'; end if;
    end if;
  else
    -- Cached applications know only an itemised act. Never let them issue a different agreed amount.
    quote:=garage_act.price_quote(p_order_id);
    if current_doc.pricing_snapshot is not null or quote->>'agreed_total_kopeks' is not null then
      raise exception using errcode='40001',message='Reload the application to issue this act.'; end if;
    amounts:=quote->'allocated';
    if amounts is null or exists(select from jsonb_each(amounts) e where e.value='null'::jsonb) then
      raise exception using errcode='22023',message='Completed work and its prices are required.'; end if;
    if p_expected_amounts is distinct from amounts then
      raise exception using errcode='40001',message='The order prices changed.'; end if;
  end if;
  if order_version is distinct from p_expected_order_version then
    raise exception using errcode='40001',message='The order changed.'; end if;
  -- Order lock serializes edits to one document. An identical replay after a
  -- lost response returns its current metadata without consuming another number.
  if current_doc.number=number_input and current_doc.contract_number=contract_input and current_doc.vin=vin_input
    and current_doc.contract_date=p_contract_date and current_doc.act_date=p_act_date
    and current_doc.act_format=requested_format and (not use_snapshot or current_doc.pricing_snapshot=quote) then
    return garage_act.get_document(p_order_id);
  end if;
  if coalesce(current_doc.version,0)<>p_expected_version then
    raise exception using errcode='40001',message='The act changed. Reload its current details.';
  end if;
  if current_doc.order_id is null then
    select last_issued_number,template_chunks into previous_number,expected_chunks from garage_act.config where singleton for update;
    if not found then raise exception using errcode='55000',message='The act template has not been configured.'; end if;
    if not exists(select 1 from garage_act.template_parts having count(*)=expected_chunks
        and min(part_index)=0 and max(part_index)=expected_chunks-1) then
      raise exception using errcode='55000',message='The act template is unavailable.';
    end if;
    if split_part(number_input,'/',1)::bigint<=garage_act.last_serial(previous_number) then
      raise exception using errcode='23505',message='Choose a serial above the last issued act.';
    end if;
    insert into garage_act.reserved_numbers(number) values(number_input) on conflict do nothing;
    if not found then raise exception using errcode='23505',message='This act number has already been issued.'; end if;
    insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,act_format,pricing_snapshot)
      values(p_order_id,number_input,contract_input,p_contract_date,p_act_date,vin_input,requested_format,case when use_snapshot then quote end);
    update garage_act.config set last_issued_number=number_input where singleton;
  else
    if current_doc.number<>number_input then raise exception using errcode='22023',message='Issued act numbers cannot be changed.'; end if;
    update garage_act.documents set contract_number=contract_input,contract_date=p_contract_date,act_date=p_act_date,
      vin=vin_input,act_format=requested_format,pricing_snapshot=case when use_snapshot then quote end,version=version+1 where order_id=p_order_id;
  end if;
  return garage_act.get_document(p_order_id);
end $$;

insert into public.garage_schema_migrations(version) values('20261206072500');
notify pgrst,'reload schema';
commit;
