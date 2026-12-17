-- Synthetic Owner workflow, following the existing business-ledger fixtures.
begin;
update public.profiles set active=true where id='66000000-0000-4000-8000-000000000001';
insert into garage_ledger.sheets(id,import_id,sheet_key,name,sort,metadata) values
 ('66000000-0000-4000-8000-000000000051','66000000-0000-4000-8000-000000000010',
  'settlement','Synthetic settlement',2,'{"profile":"settlement","sections":[{"id":"settlement"},{"id":"source_headers"}]}');
set role authenticated;
set request.jwt.claim.sub='66000000-0000-4000-8000-000000000001';
select ledger_error($q$select garage_ledger_save_row('66000000-0000-4000-8000-000000000051',null,0,
 '{"C":{"type":"string","value":"From an older app"}}','settlement',false,'Legacy add',gen_random_uuid())$q$,
 'An old client cannot create a settlement without the new editor','0A000');
select ledger_error($q$select garage_ledger_save_row('66000000-0000-4000-8000-000000000020',null,0,
 '{"format":"garage-settlement-v1","cells":{"C":{"type":"string","value":"Wrong sheet"}}}',
 'ledger',false,'Wrong profile',gen_random_uuid())$q$,'A settlement payload cannot target another book','22023');
select ledger_error($q$select garage_ledger_save_row('66000000-0000-4000-8000-000000000051',null,0,
 '{"format":"garage-settlement-v1","cells":null}','settlement',false,'Invalid',gen_random_uuid())$q$,
 'The settlement envelope requires a cell object','22023');
select ledger_error($q$select garage_ledger_save_row('66000000-0000-4000-8000-000000000051',null,0,
 '{"format":"garage-settlement-v1","cells":{},"B":{"type":"number","value":35}}','settlement',false,'Invalid',gen_random_uuid())$q$,
 'A mixed envelope cannot discard additional edits','22023');
do $test$
declare
  sheet constant uuid:='66000000-0000-4000-8000-000000000051';
  request uuid:=gen_random_uuid(); receipt jsonb; cells jsonb; row_id uuid;
  inputs jsonb:='{"C":{"type":"string","value":"Test vehicle","note":"Two operations","origin_order":"custom:66000000-0000-4000-8000-000000000090"},
    "V":{"type":"string","value":"Customer"},"J":{"type":"number","value":999,"expression":"=20,4 + 3 - 1"},
    "S":{"type":"number","value":350}}';
begin
  inputs:=jsonb_build_object('format','garage-settlement-v1','cells',inputs);
  receipt:=public.garage_ledger_save_row(sheet,null,0,inputs,'settlement',false,'Test',request);
  row_id:=(receipt#>>'{row,id}')::uuid;
  cells:=receipt#>'{row,cells}';
  perform public.ledger_assert(not cells ? 'B' and not cells ? 'W' and not cells ? 'Y' and
    (cells#>>'{U,value}')::numeric=-22.4 and (cells#>>'{J,value}')::numeric=22.4 and
    (cells#>>'{S,value}')::numeric=0 and (cells#>>'{T,value}')::numeric=0,
    'Unnumbered work keeps blank price, bank and number with an exact negative income');
  perform public.ledger_assert(cells#>>'{C,note}'='Two operations' and cells#>>'{C,origin_order}' like 'custom:%' and
    cells#>>'{J,expression}'='=20,4 + 3 - 1', 'Manual source details survive saving');
  perform public.ledger_assert(receipt=public.garage_ledger_save_row(sheet,null,0,inputs,'settlement',false,'Test',request),
    'Replay preserves receipt and does not duplicate settlement');
  perform public.ledger_assert(not cells ?| array['format','cells'], 'Envelope fields never become workbook columns');
  -- The old editor copied an unrecognized expression alongside a new amount.
  -- Recalculating it would save the text but silently lose the number.
  begin
    perform public.garage_ledger_save_row(sheet,row_id,1,
      jsonb_set(jsonb_set(cells,'{J,value}','35'),'{C,value}','"Changed"'),
      'settlement',false,'Incompatible edit',gen_random_uuid());
    raise exception 'Accepted a mixed legacy edit';
  exception when sqlstate '0A000' then null;
  end;
  begin
    perform public.garage_ledger_save_row(sheet,row_id,1,cells,'settlement',true,'Legacy archive',gen_random_uuid());
    raise exception 'Accepted a legacy archive';
  exception when sqlstate '0A000' then null;
  end;
  perform public.ledger_assert(jsonb_array_length(public.garage_ledger_history(row_id))=1,
    'Old-client writes leave no partial revisions');
  cells:=cells||'{"B":{"type":"number","value":50.15},"W":{"type":"string","value":"7/06"},"Y":{"type":"number","value":0}}';
  receipt:=public.garage_ledger_save_row(sheet,row_id,1,jsonb_build_object('format','garage-settlement-v1','cells',cells),
    'settlement',false,'Edit',gen_random_uuid());
  cells:=receipt#>'{row,cells}';
  perform public.ledger_assert((cells#>>'{S,value}')::numeric=2.5075 and (cells#>>'{T,value}')::numeric=2.5075
    and (cells#>>'{U,value}')::numeric=22.735 and (cells#>>'{Y,value}')::numeric=0 and cells#>>'{W,value}'='7/06',
    'An edit recomputes percentages at full precision and keeps explicit zero in independent payment channel');
  receipt:=public.garage_ledger_save_row(sheet,row_id,2,jsonb_build_object('format','garage-settlement-v1','cells',cells),
    'settlement',true,'Archive',gen_random_uuid());
  perform public.ledger_assert(receipt#>>'{row,archived}'='true' and receipt#>'{row,cells}'=cells,
    'A compatible archive retains all values and expressions');
end $test$;
select ledger_error($q$select garage_ledger_save_row('66000000-0000-4000-8000-000000000051',null,0,
 '{"format":"garage-settlement-v1","cells":{"B":{"type":"number","value":0,"expression":"=1/0"}}}','settlement',false,'Test',gen_random_uuid())$q$,
 'Non-additive manual input cannot replace its amount','22023');
set request.jwt.claim.sub='66000000-0000-4000-8000-000000000002';
select ledger_error($q$select garage_ledger_save_row('66000000-0000-4000-8000-000000000051',null,0,
 '{"format":"garage-settlement-v1","cells":{"C":{"type":"string","value":"Test"}}}','settlement',false,'Test',gen_random_uuid())$q$,
 'Mechanic cannot save manual settlements','42501');
reset role;
select ledger_assert(exists(select 1 from garage_ledger.requests
  where payload#>>'{cells,C,origin_order}'='custom:66000000-0000-4000-8000-000000000090'
    and payload->>'format'='garage-settlement-v1'),
  'Order removal can find the link in the original receipt path');
-- Keep the original fixture counts for private import replay tests.
rollback;
