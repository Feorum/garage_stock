begin;

-- Keep note evidence separate from the captured A:L values. Existing order
-- identities, deletion markers and reader fingerprints continue to use values.
alter table public.garage_sheet_pull_feeds
  add column alfort_notes_read_at timestamptz,
  add column alfort_note_positions_current boolean not null default false;
alter table public.garage_manager_intake
  add column alfort_original_note_observations jsonb,
  add column alfort_note_observations jsonb,
  add column alfort_confirmed_note_snapshot jsonb;

alter function public.garage_capture_manager_rows(uuid,uuid,integer,jsonb) rename to capture_manager_values;
alter function public.capture_manager_values(uuid,uuid,integer,jsonb) set schema garage_board;
revoke all on function garage_board.capture_manager_values(uuid,uuid,integer,jsonb) from public,anon,authenticated,service_role;

create function public.garage_capture_manager_rows(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
  result:=garage_board.capture_manager_values(p_source_id,p_lease_token,p_expected_version,p_rows);
  -- An older reader may sort identical occurrences without seeing their notes.
  update public.garage_sheet_pull_feeds set alfort_note_positions_current=false
    where source_id=p_source_id and alfort_note_positions_current;
  return result;
end $$;

create function public.garage_capture_alfort_notes(
  p_source_id uuid,p_lease_token uuid,p_expected_version integer,p_rows jsonb,p_notes_read_at timestamptz
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare previous_read timestamptz; known_intakes uuid[]; value_rows jsonb; result jsonb;
begin
  perform public.garage_sheet_require_lease(p_source_id,p_lease_token,p_expected_version);
  if not garage_board.is_alfort_feed(p_source_id) then
    raise exception using errcode='22023',message='Cell notes require an ALFORT feed.';
  end if;
  select alfort_notes_read_at into previous_read from public.garage_sheet_pull_feeds where source_id=p_source_id;
  if p_notes_read_at is null or not isfinite(p_notes_read_at) or p_notes_read_at>clock_timestamp()+interval '5 minutes' then
    raise exception using errcode='22023',message='A valid ALFORT notes read time is required.';
  end if;
  if previous_read is not null and p_notes_read_at<=previous_read then
    raise exception using errcode='40001',message='The ALFORT notes read is stale.';
  end if;
  if p_rows is null or jsonb_typeof(p_rows)<>'array' or jsonb_array_length(p_rows)>5000
    or octet_length(p_rows::text)>12582912 then raise exception 'Invalid source observations.'; end if;
  if exists(select from jsonb_array_elements(p_rows) r where jsonb_typeof(r->'raw') is distinct from 'object'
    or jsonb_typeof(r#>'{raw,wrapping_note}') is distinct from 'string'
    or jsonb_typeof(r#>'{raw,tint_note}') is distinct from 'string'
    or octet_length((r->'raw')::text)>2097152
    or case when r->>'row_number' ~ '^[0-9]{1,7}$' then (r->>'row_number')::integer not between 3 and 5000 else true end) then
    raise exception 'Invalid ALFORT note observations.';
  end if;
  if exists(select from jsonb_array_elements(p_rows) r group by (r->>'row_number')::integer having count(*)>1) then
    raise exception 'Duplicate ALFORT row position.';
  end if;
  select coalesce(array_agg(id),array[]::uuid[]) into known_intakes
    from public.garage_manager_intake where source_id=p_source_id;
  select coalesce(jsonb_agg(jsonb_set(r,'{raw}',(r->'raw')-array['wrapping_note','tint_note']) order by pos),'[]'::jsonb)
    into value_rows from jsonb_array_elements(p_rows) with ordinality as rows(r,pos);

  -- Reuse the normal lease, validation, removal and binding path before adding
  -- evidence. A removed row is absent from the active captured observations.
  result:=garage_board.capture_manager_values(p_source_id,p_lease_token,p_expected_version,value_rows);
  with supplied as materialized (
    select (r->>'row_number')::integer as row_number,r->'raw' as raw
    from jsonb_array_elements(p_rows) r
  ), captured as (
    select i.id,jsonb_agg(jsonb_build_object('row_number',s.row_number,'raw',s.raw) order by s.row_number) as notes
    from public.garage_manager_intake i
    cross join lateral jsonb_array_elements(i.observations) ob
    join supplied s on s.row_number=(ob->>'row_number')::integer
      and (s.raw-array['wrapping_note','tint_note'])=ob->'raw'
    where i.source_id=p_source_id and not i.source_missing group by i.id
  )
  update public.garage_manager_intake i set
    alfort_original_note_observations=case when not(i.id=any(known_intakes)) then c.notes else i.alfort_original_note_observations end,
    alfort_note_observations=c.notes,
    alfort_confirmed_note_snapshot=case when cardinality(i.row_numbers)=1 then c.notes->0->'raw' else i.alfort_confirmed_note_snapshot end
    from captured c where i.id=c.id and i.alfort_note_observations is distinct from c.notes;

  update public.garage_sheet_pull_feeds set alfort_notes_read_at=p_notes_read_at,alfort_note_positions_current=true
    where source_id=p_source_id;
  return result;
end $$;

create function garage_board.alfort_note_fields(p_raw jsonb) returns jsonb
language sql immutable set search_path=pg_catalog as $$
  select case when p_raw ?& array['wrapping_note','tint_note']
    then jsonb_build_object('wrapping_note',p_raw->'wrapping_note','tint_note',p_raw->'tint_note') else '{}'::jsonb end
$$;

create function garage_board.alfort_same_noted_row(p_value jsonb,p_note_snapshot jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
  select p_value=(p_note_snapshot-array['wrapping_note','tint_note'])
    or (upper(btrim(p_value->>'vin')) ~ '^[A-HJ-NPR-Z0-9]{17}$'
      and upper(btrim(p_value->>'vin'))=upper(btrim(p_note_snapshot->>'vin'))
      and p_value->'wrapping'=p_note_snapshot->'wrapping'
      and p_value->'tint'=p_note_snapshot->'tint'
      and garage_board.alfort_day_key(p_value->>'date')=garage_board.alfort_day_key(p_note_snapshot->>'date'))
$$;

create function garage_board.alfort_note_content(p_observations jsonb) returns jsonb
language sql immutable strict set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(raw order by raw::text),'[]'::jsonb)
  from (
    select (o->'raw')-array(select k from unnest(array['wrapping_note','tint_note']) k where o->'raw'->>k='') as raw
    from jsonb_array_elements(p_observations) o
  ) normalized
$$;

-- After a value-only refresh, physical row numbers are no longer evidence.
-- Keep unambiguous exact matches, or the same confirmed singleton identity.
create function garage_board.alfort_noted_observations(
  p_observations jsonb,p_notes jsonb,p_positions_current boolean
) returns jsonb language sql immutable strict set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(
    jsonb_set(o,'{raw}',(o->'raw')||coalesce(c.notes,'{}'::jsonb)) order by seq),'[]'::jsonb)
  from jsonb_array_elements(p_observations) with ordinality as observed(o,seq)
  left join lateral (
    select case when count(distinct note_fields)=1 then min(note_fields::text)::jsonb end as notes
    from (
      select garage_board.alfort_note_fields(n->'raw') as note_fields
      from jsonb_array_elements(p_notes) n
      where (p_positions_current and n->'row_number'=o->'row_number'
        and ((n->'raw')-array['wrapping_note','tint_note'])=o->'raw')
        or (not p_positions_current and (((n->'raw')-array['wrapping_note','tint_note'])=o->'raw'
          or (jsonb_array_length(p_observations)=1 and jsonb_array_length(p_notes)=1
            and garage_board.alfort_same_noted_row(o->'raw',n->'raw'))))
    ) matches
  ) c on true
$$;

-- Cell notes are unrestricted prose at source. Project only clauses made of
-- operational vocabulary, after the existing financial-content check.
create function garage_board.alfort_operational_cell_note(p_value text) returns text
language plpgsql immutable strict set search_path=pg_catalog as $$
declare
  clause text;
  normalized_value text;
  words text;
  size_only boolean;
  pieces text[]:=array[]::text[];
  hidden boolean:=false;
  suffix constant text:='[а-яё]*';
  allowed constant text:='^(и|или|а|с|со|в|во|к|ко|на|над|под|за|до|после|без|из|для|по|при|не|оба|обе|все|весь|цел|целиком|перед|зад|сер|серый|серая|серое|серые|серого|серой|серую|серых|серым|серому|серыми'
    ||'|ант|маник|зм|птф|дхо|кр|дв|лоб|крыт|см|мм|шт|проц|ппф|ppf|vin|llumar|stek|xpel|lumar'
    ||'|('
    ||'подар|антиманик|маникюр|окле|закле|покле|накле|тонир|затонир|растонир|затяг|снят|сним|установ|подгот|вырез|подрез|выровн'
    ||'|подверн|заверн|прогре|провер|перекле|передела|уточн|додела|дела|сдела|согласова|пом[ыо]|дополни|укреп|очист|обезжир'
    ||'|шлиф|закреп|отреза|нан[ео]|убра|поменя|замен|пл[её]н|защит|антиграв|керами|полир|капот|бампер|порог|крыл|крыш|двер'
    ||'|багаж|кром|тор[це]|руч|зеркал|ст[её]кл|окон|окн|форточ|лобов|фар|фонар|оптик|стойк|стоек|ар[ко]|ни[зж]|верх|передн|задн|бок'
    ||'|лев|прав|наруж|внутр|встав|молдинг|рейлинг|спойлер|реш[её]т|пластик|эмблем|шильд|экран|диспле|консол|угл|угол|панел'
    ||'|полос|кант|полусфер|часть|части|люк|длин|ширин|широк|ходов|огни|огней|слой|сло[яие]|комплект|рулон|кусок|куск|размер|материал|альфорт|виталик|пост|бокс|мест|выда|въезд|зон|погруз'
    ||'|этап|стади|срок|время|времени|готов|цвет|ч[её]рн|бел|красн|син|т[её]мн|светл|зел[её]н|ж[её]лт|оранжев|коричнев'
    ||'|прозрачн|матов|глян|сатин|хамелеон|карбон|комбинир|атермал|термал|теплозащит|съ[её]мн|основн|полн|частичн|разбор|сбор'
    ||'|суш|лак|обод|наклад)'||suffix||')$';
  size constant text:='[0-9]+([.,][0-9]+)?[[:space:]]*[xх×][[:space:]]*[0-9]+([.,][0-9]+)?([[:space:]]*(мм|см|м|mm|cm|m))?';
  measures constant text:='[0-9]+([.,][0-9]+)?[[:space:]]*(%|мм|см|мкм|mm|cm|шт[.]?|проц[.]?|pcs|ml|мл)|[0-9][[:space:]]*/[[:space:]]*[0-9]';
begin
  if p_value='' then return p_value; end if;
  for clause in select regexp_split_to_table(p_value,E'[;\n\r]+|(?<![0-9]),|,(?![0-9])') loop
    normalized_value:=lower(translate(normalize(btrim(clause),NFKC),
      'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯІЎ','абвгдеёжзийклмнопрстуфхцчшщъыьэюяіў'));
    if normalized_value ~ '^до сверки с каталогом[[:space:]]*·[[:space:]]*[0-9]{2}[.][0-9]{2}[.][0-9]{4}$' then
      pieces:=array_append(pieces,btrim(clause)); continue;
    end if;
    size_only:=normalized_value ~ ('^('||size||')$');
    normalized_value:=regexp_replace(normalized_value,size,' ','g');
    words:=regexp_replace(normalized_value,measures,' ','g');
    words:=regexp_replace(words,'(этап|пост|бокс|стадия|слой)[[:space:]]+№?[[:space:]]*[0-9]{1,2}','\1','g');
    if garage_board.alfort_scrub(words,'cell_note') is distinct from words
      or words ~ '[^a-zа-яёіў0-9[:space:].,+!/?()«»"×–—·-]'
      or exists(select from regexp_split_to_table(words,'[^a-zа-яёіў0-9]+') w where w<>'' and w !~ allowed)
      or (btrim(words)='' and normalized_value !~ measures and not size_only) then
      pieces:=array_append(pieces,'Скрыто');
      hidden:=true;
    else
      pieces:=array_append(pieces,btrim(clause));
    end if;
  end loop;
  if not hidden then return p_value; end if;
  return array_to_string(pieces,E'\n');
end $$;

create or replace function garage_board.alfort_operational_source(p_raw jsonb) returns jsonb
language sql immutable strict set search_path=pg_catalog as $$
  select jsonb_build_object('profile','alfort_v1')||jsonb_object_agg(k,
    case when k in ('wrapping_note','tint_note') then garage_board.alfort_operational_cell_note(p_raw->>k)
      else garage_board.alfort_scrub(p_raw->>k,k) end)
  from unnest(array['date','day','manager_label','vehicle','vin','colour','wrapping','tint','completion','location','handover','notes',
    'wrapping_note','tint_note']) k where p_raw ? k
$$;

create or replace function public.garage_list_orders() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(case when alfort.is_alfort then
    (case when role.is_owner then o else garage_board.alfort_operational_order(o) end)
      ||jsonb_build_object('alfort_source',case when public.garage_sheet_can_view(evidence.source_id) then source.raw
        else garage_board.alfort_operational_source(source.raw) end,
        'alfort_source_ambiguous',coalesce(cardinality(evidence.row_numbers)>1,false))
    else o end order by ordinal),'[]'::jsonb)
  from jsonb_array_elements(garage_board.garage_list_orders()) with ordinality listed(o,ordinal)
  cross join lateral (select public.garage_is_owner() as is_owner) role
  cross join lateral (select garage_board.is_alfort_order((o->>'id')::uuid) as is_alfort) alfort
  left join lateral (select i.source_id,i.alfort_order_snapshot,i.row_numbers,i.alfort_confirmed_note_snapshot,
      i.observations,i.alfort_note_observations
    from public.garage_manager_intake i
    where alfort.is_alfort and i.order_id=(o->>'id')::uuid and i.latest_snapshot->>'profile'='alfort_v1'
    order by i.alfort_order_snapshot is not null desc,i.updated_at desc,i.id limit 1) evidence on true
  cross join lateral (select evidence.alfort_order_snapshot||case
    -- A value-only read collapsed a duplicate. Require one matching note pair.
    when cardinality(evidence.row_numbers)=1 and jsonb_array_length(evidence.alfort_note_observations)>1
      then garage_board.alfort_note_fields(garage_board.alfort_noted_observations(
        evidence.observations,evidence.alfort_note_observations,false)->0->'raw')
    when garage_board.alfort_same_noted_row(evidence.alfort_order_snapshot,evidence.alfort_confirmed_note_snapshot)
      then garage_board.alfort_note_fields(evidence.alfort_confirmed_note_snapshot) else '{}'::jsonb end as raw) source
$$;

create or replace function public.garage_manager_intakes() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
  select coalesce(jsonb_agg(
    (case when i.alfort_history then jsonb_set(item,'{status}','"history"')
      when i.order_id is null and i.issues ? 'ALFORT_HISTORY_CONFLICT'
        then jsonb_set(item,'{status}','"identity_review"')
      else item end)||case when i.alfort_note_observations is null then '{}'::jsonb else jsonb_build_object(
        'original',coalesce(i.alfort_original_note_observations->0->'raw',i.original_snapshot),
        'original_observations',coalesce(i.alfort_original_note_observations,i.original_observations),
        'latest',latest.observations->0->'raw','observations',latest.observations,
        'last_noted_observations',case when not f.alfort_note_positions_current
          and exists(select from jsonb_array_elements(latest.observations) ob where not ((ob->'raw') ? 'wrapping_note'))
          then i.alfort_note_observations end,
        'source_changed',i.source_missing or garage_board.alfort_note_content(coalesce(i.alfort_original_note_observations,i.original_observations))
          is distinct from garage_board.alfort_note_content(latest.observations)
      ) end order by ordinal),'[]'::jsonb)
  from jsonb_array_elements(garage_board.garage_manager_intakes()) with ordinality as listed(item,ordinal)
  join public.garage_manager_intake i on i.id=(item->>'id')::uuid
  left join public.garage_sheet_pull_feeds f on f.source_id=i.source_id
  left join lateral (
    select garage_board.alfort_noted_observations(i.observations,i.alfort_note_observations,
      coalesce(f.alfort_note_positions_current,false) and not i.source_missing) as observations
  ) latest on i.alfort_note_observations is not null
$$;

revoke all on function public.garage_capture_manager_rows(uuid,uuid,integer,jsonb),
  public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz),
  garage_board.alfort_note_fields(jsonb),garage_board.alfort_same_noted_row(jsonb,jsonb),
  garage_board.alfort_noted_observations(jsonb,jsonb,boolean),garage_board.alfort_note_content(jsonb),
  garage_board.alfort_operational_cell_note(text)
  from public,anon,authenticated,service_role;
grant execute on function public.garage_capture_manager_rows(uuid,uuid,integer,jsonb),
  public.garage_capture_alfort_notes(uuid,uuid,integer,jsonb,timestamptz) to service_role;

insert into public.garage_schema_migrations(version) values('20261206072000');
notify pgrst,'reload schema';
commit;
