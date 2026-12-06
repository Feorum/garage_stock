import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createPullHandler } from '../supabase/functions/pull-manager-sheets/handler.ts';

const source = ['Code.gs', 'Feedback.gs'].map(file => fs.readFileSync(new URL(`../integrations/existing-google-sheet/${file}`, import.meta.url), 'utf8')).join('\n');
const GID = 1349432906;
const SHEET = 'SyntheticRoundtripWorkbook00000001';
const OWNER = 'synthetic-owner@example.invalid';
const VIN = 'TEST0000000000001';
const VISIT = `2040-02-21|${VIN}`;
const INTEGRATION_ID = '11111111-1111-4111-8111-111111111111';
const INTEGRATION_SECRET = 'synthetic_reader_secret_01234567890123456789';
const bookProperties = { sheetId: GID, title: 'Оклейка', gridProperties: { rowCount: 1000, columnCount: 26 } };
const headers = ['Столбец 1', 'День', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет', 'Оклейка', 'Тонировка', 'Готовность', 'Место', 'Дата выдачи авто', 'Примечание'];
const labels = headers.map((_, index) => `Столбец ${index + 1}`);
const protection = { protectedRangeId: 55, range: { sheetId: GID }, requestingUserCanEdit: true, editors: { users: [OWNER] } };
const prior = '[Garage ALFORT G-000001]\nМиша - Загрев\n[/Garage ALFORT]';
const block = '[Garage ALFORT G-000001]\nФёдор - Подготовка\nМиша - Загрев, Зона маникюра 50%\nАндрей - Лобач, Стойки, Зона маникюра 50%\n[/Garage ALFORT]';
const command = { order_number: 'G-000001', row_number: 3, source_key: VISIT, previous_block: null, block };
const literal = value => ({ formattedValue: value, userEnteredValue: { stringValue: value }, effectiveValue: { stringValue: value } });
const flag = value => ({ formattedValue: value ? 'ИСТИНА' : 'ЛОЖЬ', userEnteredValue: { boolValue: value },
  effectiveValue: { boolValue: value }, dataValidation: { condition: { type: 'BOOLEAN' } } });
function row(vin = VIN) {
  const cells = ['', '#REF!', 'Тест', 'S50', vin, 'Синий', 'W11', '', '', 'Виталик', '24.02.2040', ' Оставить ключи\n'].map(literal);
  const serial = (Date.UTC(2040, 1, 21) - Date.UTC(1899, 11, 30)) / 86400000;
  cells[0] = { formattedValue: '21.02', userEnteredValue: { numberValue: serial }, effectiveValue: { numberValue: serial },
    effectiveFormat: { numberFormat: { type: 'DATE', pattern: 'dd.MM' } } };
  cells[6].note = 'Подарок в G';
  cells[7].note = 'Заметка в H';
  cells[8] = flag(false);
  return { values: cells };
}
function syntheticCopy(options = {}) {
  const rows = [{ values: labels.map(literal) }, { values: headers.map(literal) }, ...(options.rows ?? [row()])];
  const properties = { SPREADSHEET_ID: SHEET, SHEET_GID: String(GID), INTEGRATION_ID, INTEGRATION_SECRET,
    API_URL: 'https://test.supabase.co/functions/v1/pull-manager-sheets/source',
    ALFORT_WRITE_MODE: 'I_AND_L_V1', ALFORT_OWNER_EMAIL: OWNER, ...options.properties };
  const uploads = [], writes = [];
  let counts = 0;
  const answer = (value, status = 200) => ({ getResponseCode: () => status, getContentText: () => JSON.stringify(value) });
  const context = vm.createContext({ Date,
    PropertiesService: { getScriptProperties: () => ({ getProperty: name => properties[name] }) },
    ScriptApp: { getOAuthToken: () => 'synthetic-google-token' },
    Session: { getEffectiveUser: () => ({ getEmail: () => options.effectiveOwner ?? OWNER }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    UrlFetchApp: { fetch(url, request) {
      const target = new URL(url);
      if (target.hostname === 'test.supabase.co') {
        assert.equal(request.headers.Authorization, `Bearer ${INTEGRATION_ID}.${INTEGRATION_SECRET}`);
        assert.equal(request.followRedirects, false);
        const body = JSON.parse(request.payload);
        assert.equal(body.spreadsheet_id, SHEET);
        uploads.push(body);
        options.afterUpload?.(rows, uploads.length);
        return answer(body.protocol === 'alfort_roundtrip_v1' || options.badReply
          ? { status: 'checked', protocol: 'alfort_roundtrip_v1', mode: 'read_write', diagnostic: 'ALFORT_WRITE_WINDOW',
            alfort_commands: options.commands?.(body, uploads.length) ?? [command] }
          : { status: 'checked', protocol: body.protocol, mode: 'read_only', diagnostic: 'ALFORT_READ_ONLY' });
      }
      assert.equal(request.headers.Authorization, 'Bearer synthetic-google-token');
      assert.equal(request.followRedirects, false);
      assert.ok(target.pathname.includes(SHEET));
      if (target.hostname === 'www.googleapis.com') {
        assert.equal(request.method, 'get');
        assert.ok(target.pathname.startsWith('/drive/v3/files/'));
        return answer(options.drive ?? { id: SHEET, ownedByMe: true, owners: [{ emailAddress: OWNER }] });
      }
      assert.equal(target.hostname, 'sheets.googleapis.com');
      if (request.method === 'get') {
        if (!target.searchParams.has('ranges')) return answer({ sheets: [{ properties: bookProperties }] });
        counts++;
        assert.equal(target.searchParams.get('ranges'), "'Оклейка'!A1:Z1000");
        return answer({ sheets: [{ properties: bookProperties, data: [{ rowData: rows }], merges: options.merges ?? [],
          protectedRanges: options.protections?.(counts) ?? [protection] }] });
      }
      assert.ok(target.pathname.endsWith(':batchUpdate'));
      const { requests } = JSON.parse(request.payload);
      writes.push(requests);
      assert.ok(requests.every(entry => Object.keys(entry).join() === 'updateCells'));
      for (const { updateCells: change } of requests) {
        const { sheetId, rowIndex, columnIndex } = change.start;
        const value = change.rows[0].values[0].userEnteredValue;
        assert.equal(sheetId, GID);
        assert.equal(change.fields, 'userEnteredValue');
        assert.ok([8, 11].includes(columnIndex));
        const cell = rows[rowIndex].values[columnIndex];
        Object.assign(cell, columnIndex === 8 ? flag(value.boolValue) : literal(value.stringValue));
      }
      return answer({ replies: requests.map(() => ({})) }, options.loseResponse && writes.length === 1 ? 502 : 200);
    } }
  });
  vm.runInContext(source, context);
  return { rows, writes, uploads, sync: () => JSON.parse(JSON.stringify(context.syncManagerOrders())) };
}

test('native DATE and G/H notes round-trip, only I/L are written on the synthetic copy', () => {
  const copy = syntheticCopy();
  const original = structuredClone(copy.rows[2].values);
  assert.deepEqual(copy.sync(), { status: 'checked', mode: 'read_write', updated: 1, deferred: 0 });
  assert.equal(copy.uploads[0].grid_rows, 1000);
  assert.equal(copy.uploads[0].csv_rows, 3);
  assert.ok(copy.uploads[0].csv.includes('2040-02-21,#REF!'));
  assert.deepEqual(copy.uploads[0].date_displays, [[3, '21.02']]);
  assert.deepEqual(copy.uploads[0].cell_notes, [[3, 'Подарок в G', 'Заметка в H']]);
  assert.equal(copy.rows[2].values[8].effectiveValue.boolValue, true);
  assert.equal(copy.rows[2].values[11].userEnteredValue.stringValue, ' Оставить ключи\n\n\n' + block);
  for (const index of [0,1,2,3,4,5,6,7,9,10]) assert.deepEqual(copy.rows[2].values[index], original[index]);
});

test('replace only an exact prior block; preserve both Manager text ranges', () => {
  const target = row(), oldNote = 'До\n\n' + prior + '\nПосле';
  target.values[11] = { ...literal(oldNote), note: 'Существующая заметка Google' };
  target.values[8] = flag(true);
  const copy = syntheticCopy({ rows: [target], commands: () => [{ ...command, previous_block: prior }] });
  assert.equal(copy.sync().updated, 1);
  assert.equal(target.values[11].userEnteredValue.stringValue, 'До\n\n' + block + '\nПосле');
  assert.equal(target.values[11].note, 'Существующая заметка Google');
  for (const note of [oldNote.replace('Миша','Фёдор'), oldNote + '\n' + prior]) {
    target.values[11] = literal(note);
    assert.equal(copy.sync().updated, 0);
  }
  assert.equal(copy.writes.length, 1);
});

test('retry after an unconfirmed Google response never appends a duplicate or touches an existing human check', () => {
  const copy = syntheticCopy({ loseResponse: true });
  assert.throws(() => copy.sync(), /could not be confirmed/);
  assert.equal(copy.sync().updated, 0);
  assert.equal(copy.writes.length, 1);
  assert.equal(copy.rows[2].values[11].userEnteredValue.stringValue.split('[Garage ALFORT').length, 2);
  const checked = row(); checked.values[8] = flag(true);
  assert.equal(syntheticCopy({ rows: [checked] }).sync().updated, 0);
});

test('formulas, non-native checks, rich text and merged targets go to review', () => {
  for (const modify of [r => { r.values[11].userEnteredValue = { formulaValue: '=A3' }; },
    r => { delete r.values[8].dataValidation; }, r => { r.values[11].hyperlink = 'https://example.invalid'; },
    r => { delete r.values[4].userEnteredValue; },
    r => { delete r.values[0].userEnteredValue; },
    r => { r.values[4].userEnteredValue = { formulaValue: '=A4' }; }]) {
    const target = row(); modify(target);
    const copy = syntheticCopy({ rows: [target] });
    assert.equal(copy.sync().updated, 0);
    assert.deepEqual(copy.uploads[0].blocked_rows, [3]);
    assert.equal(copy.writes.length, 0);
  }
  const merged = syntheticCopy({ merges: [{ startRowIndex: 2, endRowIndex: 3, startColumnIndex: 10, endColumnIndex: 12 }] });
  assert.equal(merged.sync().updated, 0);
  assert.deepEqual(merged.uploads[0].blocked_rows, [3]);
});

test('concurrent row moves, duplicates and changes cannot write via a stale physical locator', () => {
  for (const edit of [rows => { [rows[2],rows[3]] = [rows[3],rows[2]]; },
    rows => { rows[2].values[4] = literal('TEST0000000009000'); },
    rows => { rows[2].values[11] = literal('Новый комментарий'); },
    rows => { rows[3] = structuredClone(rows[2]); },
    rows => { rows[3] = structuredClone(rows[2]); rows[3].values[0] = literal('21.02'); },
    rows => { rows[3].values[4] = literal(VIN.replace('TEST', 'test‑ ')); }]) {
    const copy = syntheticCopy({ rows: [row(),row('TEST0000000000002')], afterUpload: edit });
    assert.equal(copy.sync().updated, 0);
    assert.equal(copy.writes.length, 0);
    assert.ok(copy.rows.slice(2).every(r => r.values[8].effectiveValue.boolValue === false));
  }
  const other = row(); other.values[0] = literal('22.02.2040');
  const distinct = syntheticCopy({ rows: [row(), other] });
  assert.equal(distinct.sync().updated, 1);
  assert.equal(other.values[8].effectiveValue.boolValue, false);
});

test('the Google owner and exact whole-tab exclusive window are required throughout', () => {
  for (const options of [{ protections: () => [] }, { protections: () => [{ ...protection, warningOnly: true }] },
    { protections: () => [{ ...protection, editors: { users: [OWNER,'other@example.invalid'] } }] },
    { protections: () => [{ ...protection, unprotectedRanges: [{ sheetId: GID }] }] },
    { protections: () => [{ ...protection, range: { sheetId: GID, startRowIndex: 0 } }] },
    { drive: { id: SHEET, ownedByMe: false, owners: [{ emailAddress: OWNER }] } },
    { effectiveOwner: 'different@example.invalid' }, { properties: { ALFORT_WRITE_MODE: '' } }]) {
    const copy = syntheticCopy(options);
    assert.equal(copy.sync().mode, 'read_only');
    assert.equal(copy.uploads[0].protocol, 'alfort_complete_v1');
    assert.equal(copy.writes.length, 0);
  }
  const removed = syntheticCopy({ protections: reads => reads < 2 ? [protection] : [] });
  assert.equal(removed.sync().updated, 0);
  assert.equal(removed.writes.length, 0);
  const unsafeReply = syntheticCopy({ badReply: true, properties: { ALFORT_WRITE_MODE: '' } });
  assert.throws(() => unsafeReply.sync(), /read-only acknowledgement/);
  assert.equal(unsafeReply.writes.length, 0);
});

test('A/E errors and ambiguous text dates cannot certify a complete feedback observation', () => {
  const reference = row(); reference.values[4] = { formattedValue: '#REF!', effectiveValue: { errorValue: { type: 'REF' } } };
  const copy = syntheticCopy({ rows: [reference] });
  assert.equal(copy.sync().mode, 'read_only');
  assert.equal(copy.uploads[0].protocol, 'alfort_v1');
  assert.equal(copy.writes.length, 0);
  const textDate = row(); textDate.values[0] = literal('21.02');
  const unreadable = syntheticCopy({ rows: [textDate] });
  assert.equal(unreadable.sync().updated, 0);
  assert.deepEqual(unreadable.uploads[0].date_displays, []);
});

function edge(payload) {
  const calls = [];
  const handler = createPullHandler({ supabaseUrl: 'https://database.example.invalid', serviceRoleKey: 'synthetic-db-key',
    schedulerSecret: 'synthetic_scheduler_01234567890123456789', fetchImpl: async (url, init) => {
      const rpc = new URL(url).pathname.split('/').pop(), args = JSON.parse(init.body);
      calls.push({ rpc, args });
      if (rpc === 'garage_acquire_sheet_reader') return Response.json({ source_id: INTEGRATION_ID, version: 1,
        lease_token: '22222222-2222-4222-8222-222222222222', credential: INTEGRATION_SECRET,
        spreadsheet_id: SHEET, sheet_gid: String(GID), adapter: 'alfort_v1', state: {} });
      if (rpc === 'garage_capture_alfort_complete') return Response.json({ version: args.p_expected_version, owner_managed_rows: [], owner_managed_keys: [] });
      if (rpc === 'garage_alfort_completion_commands') return Response.json({ version: args.p_expected_version,
        commands: [command], review: [], confirmed: 0, confirmed_rows: [], waiting: 1 });
      assert.ok(['garage_checkpoint_sheet_pull','garage_commit_sheet_pull'].includes(rpc), rpc);
      return Response.json({ version: args.p_expected_version + 1 });
    } });
  return { calls, response: handler(new Request('https://test.supabase.co/functions/v1/pull-manager-sheets/source', {
    method: 'POST', headers: { Authorization: `Bearer ${INTEGRATION_ID}.${INTEGRATION_SECRET}` }, body: JSON.stringify(payload) })) };
}

test('Edge requires a complete extent and opt-in, passes native date evidence and preserves note-only rows', async () => {
  const target = row(), onlyNote = { values: Array.from({ length: 7 }, () => ({})) };
  onlyNote.values[6].note = 'Проверить';
  const copy = syntheticCopy({ rows: [target, onlyNote] }); copy.sync();
  const payload = copy.uploads[0];
  const good = edge(payload), response = await good.response;
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).alfort_commands, [command]);
  const { args } = good.calls.find(call => call.rpc === 'garage_capture_alfort_complete');
  assert.deepEqual(args.p_rows.map(row => [row.row_number, row.raw.date, row.raw.date_display, row.raw.wrapping_note]),
    [[3,'2040-02-21','21.02','Подарок в G'],[4,'',undefined,'Проверить']]);
  for (const broken of [{ ...payload, csv: payload.csv.split('\r\n').slice(0, -1).join('\r\n') },
    { ...payload, blocked_rows: undefined }, { ...payload, grid_rows: 2 }, { ...payload, sheet_gid: '12345' },
    { ...payload, csv: payload.csv.replace(VIN, '#REF!') }]) {
    const bad = edge(broken);
    assert.equal((await bad.response).status, 400);
    assert.equal(bad.calls.length, 0);
  }
  const readOnly = edge({ ...payload, protocol: 'alfort_complete_v1', blocked_rows: undefined });
  const result = await readOnly.response;
  assert.equal(result.status, 200);
  assert.equal((await result.json()).alfort_commands, undefined);
  assert.ok(!readOnly.calls.some(call => call.rpc === 'garage_alfort_completion_commands'));
});
