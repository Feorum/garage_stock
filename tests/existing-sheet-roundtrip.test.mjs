import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createPullHandler } from '../supabase/functions/pull-manager-sheets/handler.ts';

const source = ['Code.gs', 'Feedback.gs'].map(file => fs.readFileSync(new URL(`../integrations/existing-google-sheet/${file}`, import.meta.url), 'utf8')).join('\n');
const GID = 1349432906;
const SHEET = 'SyntheticRoundtripWorkbook00000001';
const WINDOW_MODE = { ALFORT_WRITE_MODE: 'I_AND_L_WINDOW_V1', ALFORT_WINDOW_BOOK_ID: SHEET };
const PROGRESS_MODE = { ...WINDOW_MODE, ALFORT_WRITE_MODE: 'PROGRESS_WINDOW_V1' };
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
const progressCommand = (overrides = {}) => ({ ...command, complete: false,
  generation: '88888888-8888-4888-8888-888888888888', ...overrides });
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
  const automatic = ['I_AND_L_WINDOW_V1', 'PROGRESS_WINDOW_V1'].includes(properties.ALFORT_WRITE_MODE);
  const uploads = [], dispatches = [], writes = [], protectionChanges = [];
  const temporary = [];
  let counts = 0, uploadReadCount = 0, milliseconds = Date.now(), nonce = 0;
  class CopyClock extends Date {
    constructor(...args) { super(...(args.length ? args : [milliseconds])); }
    static now() { return milliseconds; }
  }
  const answer = (value, status = 200) => ({ getResponseCode: () => status, getContentText: () => JSON.stringify(value) });
  function applyWrites(requests = writes.at(-1)) {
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
  }
  const context = vm.createContext({ Date: CopyClock,
    PropertiesService: { getScriptProperties: () => ({
      getProperty: name => properties[name], setProperty: (name, value) => { properties[name] = value; },
      deleteProperty: name => { delete properties[name]; }
    }) },
    Utilities: { DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      getUuid: () => `${(++nonce).toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`,
      computeDigest: (_, value) => Array.from(createHash('sha256').update(value, 'utf8').digest()) },
    SpreadsheetApp: { openById: id => {
      assert.equal(id, SHEET);
      return { getOwner: () => options.sheetOwner === null ? null : ({ getEmail: () => options.sheetOwner ?? OWNER }) };
    } },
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
        assert.equal(body.sheet_gid, String(GID));
        if (body.protocol === 'alfort_progress_dispatch_v1') {
          assert.deepEqual(Object.keys(body), ['spreadsheet_id', 'sheet_gid', 'protocol', 'commands']);
          assert.equal(counts, uploadReadCount + 2);
          assert.equal(temporary.length, 1);
          dispatches.push(body.commands);
          return answer({ valid: options.dispatch?.(body.commands, dispatches.length) ?? true });
        }
        uploads.push(body);
        uploadReadCount = counts;
        options.afterUpload?.(rows, uploads.length);
        return answer(['alfort_roundtrip_v1', 'alfort_progress_v1'].includes(body.protocol) || options.badReply
          ? { status: 'checked', protocol: options.badReply ? 'alfort_roundtrip_v1' : body.protocol, mode: 'read_write',
            diagnostic: 'ALFORT_WRITE_WINDOW', alfort_commands: options.commands?.(body, uploads.length)
              ?? [body.protocol === 'alfort_progress_v1' ? progressCommand() : command] }
          : { status: 'checked', protocol: body.protocol, mode: 'read_only', diagnostic: 'ALFORT_READ_ONLY' });
      }
      assert.equal(request.headers.Authorization, 'Bearer synthetic-google-token');
      assert.equal(request.followRedirects, false);
      assert.ok(target.pathname.includes(SHEET));
      if (target.hostname === 'www.googleapis.com') {
        assert.equal(automatic, false);
        assert.equal(request.method, 'get');
        assert.ok(target.pathname.startsWith('/drive/v3/files/'));
        return answer(options.drive ?? { id: SHEET, ownedByMe: true, owners: [{ emailAddress: OWNER }] });
      }
      assert.equal(target.hostname, 'sheets.googleapis.com');
      if (request.method === 'get') {
        if (!target.searchParams.has('ranges')) return answer({ sheets: [{ properties: bookProperties, protectedRanges: temporary }] });
        counts++;
        options.beforeRead?.(rows, temporary, counts);
        assert.equal(target.searchParams.get('ranges'), "'Оклейка'!A1:Z1000");
        return answer({ sheets: [{ properties: bookProperties, data: [{ rowData: rows }], merges: options.merges ?? [],
          protectedRanges: options.protections?.(counts, temporary) ?? (automatic ? temporary : [protection]) }] });
      }
      assert.ok(target.pathname.endsWith(':batchUpdate'));
      const { requests } = JSON.parse(request.payload);
      if (requests[0].addProtectedRange) {
        assert.equal(requests.length, 1);
        const { protectedRange: guard } = requests[0].addProtectedRange;
        const journal = JSON.parse(properties.ALFORT_WINDOW_JOURNAL_V1);
        assert.equal(journal.active.id, guard.protectedRangeId);
        assert.ok(guard.description.endsWith(journal.active.nonce));
        assert.deepEqual(guard.range, { sheetId: GID });
        assert.equal(guard.warningOnly, false);
        assert.deepEqual(guard.editors, { users: [OWNER], domainUsersCanEdit: false });
        options.beforeAdd?.(rows, temporary);
        temporary.push({ ...guard, requestingUserCanEdit: true });
        protectionChanges.push('add');
        options.afterAdd?.(rows, temporary);
        return answer({ replies: [{}] }, options.loseAddResponse ? 502 : 200);
      }
      if (requests[0].deleteProtectedRange) {
        assert.equal(requests.length, 1);
        assert.ok(temporary.some(item => item.protectedRangeId === requests[0].deleteProtectedRange.protectedRangeId));
        protectionChanges.push('delete');
        if (options.refuseDelete?.(protectionChanges)) return answer({}, 503);
        temporary.splice(temporary.findIndex(item => item.protectedRangeId === requests[0].deleteProtectedRange.protectedRangeId), 1);
        return answer({ replies: [{}] }, options.loseDeleteResponse ? 502 : 200);
      }
      writes.push(requests);
      if (automatic) {
        const journal = JSON.parse(properties.ALFORT_WINDOW_JOURNAL_V1);
        assert.equal(temporary[0]?.protectedRangeId, journal.active.id);
        assert.ok(journal.active.writeAt);
        assert.ok(journal.pending.length <= 20);
        assert.equal(JSON.stringify(journal).includes('Оставить ключи'), false);
        assert.equal(JSON.stringify(journal).includes(VIN), false);
      }
      const reject = options.rejectWrite?.(writes.length);
      if (reject) return answer({ error: { code: reject, message: 'Synthetic rejection' } }, reject);
      if (options.noWriteResponse?.(writes.length)) return answer({}, 502);
      applyWrites(requests);
      return answer({ replies: requests.map(() => ({})) }, options.loseResponse && writes.length === 1 ? 502 : 200);
    } }
  });
  vm.runInContext(source, context);
  return { rows, writes, uploads, dispatches, properties, protectionChanges, temporary, applyWrites,
    advance: delta => { milliseconds += delta; }, sync: () => JSON.parse(JSON.stringify(context.syncManagerOrders())) };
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

test('automatic opt-in uses owner identity and exact workbook, and idle polls keep the tab open', () => {
  const idle = syntheticCopy({ properties: WINDOW_MODE, commands: () => [] });
  assert.deepEqual(idle.sync(), { status: 'checked', mode: 'read_write', updated: 0, deferred: 0 });
  assert.equal(idle.uploads[0].protocol, 'alfort_roundtrip_v1');
  assert.deepEqual(idle.protectionChanges, []);
  assert.equal(idle.properties.ALFORT_WINDOW_JOURNAL_V1, undefined);
  for (const options of [{ properties: { ...WINDOW_MODE, ALFORT_WINDOW_BOOK_ID: 'OtherWorkbook0000001' } },
    { properties: WINDOW_MODE, sheetOwner: 'other@example.invalid' }, { properties: WINDOW_MODE, sheetOwner: null },
    { properties: WINDOW_MODE, effectiveOwner: 'other@example.invalid' },
    { properties: { ...WINDOW_MODE, ALFORT_OWNER_EMAIL: '' } }, { properties: { ALFORT_WRITE_MODE: '' } }]) {
    const copy = syntheticCopy(options);
    assert.equal(copy.sync().mode, 'read_only');
    assert.equal(copy.uploads[0].protocol, 'alfort_complete_v1');
    assert.deepEqual(copy.protectionChanges, []);
    assert.equal(copy.writes.length, 0);
  }
  const manual = syntheticCopy();
  assert.equal(manual.sync().updated, 1);
  assert.deepEqual(manual.protectionChanges, []);
});

test('automatic window excludes managers for both guarded reads and the exact I/L batch', () => {
  const denied = [];
  const copy = syntheticCopy({ properties: WINDOW_MODE,
    beforeRead(rows, protections, reads) {
      if (reads === 1) return assert.equal(protections.length, 0);
      if (protections.length === 1 && !protections[0].editors.users.includes('manager@example.invalid')) denied.push(reads);
      else rows[2].values[11] = literal('Новый комментарий');
    } });
  const original = structuredClone(copy.rows[2].values);
  const result = copy.sync();
  assert.deepEqual(denied, [2, 3]);
  assert.equal(result.updated, 1);
  assert.deepEqual(copy.protectionChanges, ['add', 'delete']);
  assert.deepEqual(copy.temporary, []);
  assert.equal(copy.properties.ALFORT_WINDOW_JOURNAL_V1, undefined);
  assert.equal(copy.rows[2].values[11].userEnteredValue.stringValue, ' Оставить ключи\n\n\n' + block);
  for (const index of [0,1,2,3,4,5,6,7,9,10]) assert.deepEqual(copy.rows[2].values[index], original[index]);
});

test('automatic window defers a sort, duplicate, remote identity formula or manager note edit', () => {
  for (const edit of [rows => { [rows[2], rows[3]] = [rows[3], rows[2]]; },
    rows => { rows[2].values[11] = literal('Правка менеджера'); },
    rows => { rows[3] = structuredClone(rows[2]); },
    rows => { rows[3].values[4].userEnteredValue = { formulaValue: '=AnotherTab!A1' }; }]) {
    const copy = syntheticCopy({ properties: WINDOW_MODE, rows: [row(), row('TEST0000000000002')], beforeAdd: edit });
    assert.equal(copy.sync().updated, 0);
    assert.equal(copy.writes.length, 0);
    assert.deepEqual(copy.protectionChanges, ['add', 'delete']);
  }
  const weakness = syntheticCopy({ properties: WINDOW_MODE,
    protections: (reads, temporary) => reads === 3
      ? temporary.map(item => ({ ...item, unprotectedRanges: [{ sheetId: GID, startRowIndex: 2, endRowIndex: 3 }] })) : temporary });
  assert.equal(weakness.sync().updated, 0);
  assert.deepEqual(weakness.protectionChanges, ['add', 'delete']);
});

test('uncertain add or delete is settled by reading exact marker and authority', () => {
  const lostAdd = syntheticCopy({ properties: WINDOW_MODE, loseAddResponse: true, loseDeleteResponse: true });
  assert.throws(() => lostAdd.sync(), /could not be confirmed/);
  assert.deepEqual(lostAdd.protectionChanges, ['add', 'delete']);
  assert.equal(lostAdd.properties.ALFORT_WINDOW_JOURNAL_V1, undefined);
  assert.equal(lostAdd.writes.length, 0);
  const recover = syntheticCopy({ properties: WINDOW_MODE, refuseDelete: changes => changes.length === 2,
    commands: (_, count) => count === 1 ? [command] : [] });
  assert.throws(() => recover.sync(), /protection recovery is pending/);
  assert.equal(recover.temporary.length, 1);
  assert.equal(recover.sync().updated, 0);
  assert.deepEqual(recover.protectionChanges, ['add', 'delete', 'delete']);
  assert.equal(recover.temporary.length, 0);
  const differentMarker = syntheticCopy({ properties: WINDOW_MODE, afterAdd: (_, temporary) => {
    temporary[0].description = 'Manager protection';
  } });
  assert.throws(() => differentMarker.sync(), /protection recovery is pending/);
  assert.deepEqual(differentMarker.protectionChanges, ['add']);
  assert.equal(differentMarker.writes.length, 0);
});

test('unknown write is reconciled from Google and only the exact pending baseline and attribution can retry', () => {
  const applied = syntheticCopy({ properties: WINDOW_MODE, loseResponse: true });
  assert.throws(() => applied.sync(), /could not be confirmed/);
  assert.deepEqual(applied.protectionChanges, ['add', 'delete']);
  assert.equal(applied.sync().updated, 0);
  assert.equal(applied.writes.length, 1);
  for (const change of ['same', 'command', 'baseline']) {
    const copy = syntheticCopy({ properties: WINDOW_MODE, noWriteResponse: count => count === 1,
      commands: (_, count) => change === 'command' && count > 1 ? [{ ...command, block: prior }] : [command] });
    assert.throws(() => copy.sync(), /protection recovery is pending/);
    assert.deepEqual(copy.protectionChanges, ['add']);
    assert.throws(() => copy.sync(), /protection recovery is pending/);
    assert.equal(copy.writes.length, 1);
    if (change === 'baseline') copy.rows[2].values[11] = literal('Новая правка');
    copy.advance(185001);
    assert.equal(copy.sync().updated, change === 'same' ? 1 : 0);
    assert.equal(copy.writes.length, change === 'same' ? 2 : 1);
    if (change === 'baseline') assert.deepEqual(copy.uploads[1].blocked_rows, [3]);
    assert.equal(copy.temporary.length, 0);
  }
});

test('progress writes and undo touch only L; owner close writes I when L is already current', () => {
  const first = progressCommand({ block: prior });
  const expanded = progressCommand({ previous_block: prior });
  const undo = progressCommand({ previous_block: block, block: '', remove_separator: true });
  const close = progressCommand({ previous_block: block, complete: true });
  const noOp = progressCommand({ previous_block: block });
  const copy = syntheticCopy({ properties: PROGRESS_MODE, commands: (_, count) => [[first], [expanded], [undo],
    [progressCommand()], [noOp], [close], [close]][count - 1] });
  const original = ' Оставить ключи\n';
  for (const [updated, checked, note] of [[1, false, original + '\n\n' + prior],
    [1, false, original + '\n\n' + block], [1, false, original], [1, false, original + '\n\n' + block],
    [0, false, original + '\n\n' + block], [1, true, original + '\n\n' + block], [0, true, original + '\n\n' + block]]) {
    assert.deepEqual(copy.sync(), { status: 'checked', mode: 'read_write', updated, deferred: 0 });
    assert.equal(copy.rows[2].values[8].effectiveValue.boolValue, checked);
    assert.equal(copy.rows[2].values[11].userEnteredValue.stringValue, note);
  }
  assert.deepEqual(copy.dispatches, [[first], [expanded], [undo], [progressCommand()], [close]]);
  assert.deepEqual(copy.writes.map(batch => batch.map(item => item.updateCells.start.columnIndex)), [[11], [11], [11], [11], [8]]);
  assert.equal(copy.protectionChanges.length, 10);
  assert.ok(copy.uploads.every(upload => upload.protocol === 'alfort_progress_v1'));
});

test('undo preserves manager text and human checks, removing a separator only when attributed', () => {
  for (const removeSeparator of [true, false]) {
    const target = row();
    target.values[8] = flag(true);
    target.values[11] = { ...literal('До\n\n' + prior + '\nПосле'), note: 'Существующая заметка' };
    const undo = progressCommand({ previous_block: prior, block: '', remove_separator: removeSeparator });
    const copy = syntheticCopy({ properties: PROGRESS_MODE, rows: [target], commands: () => [undo] });
    assert.equal(copy.sync().updated, 1);
    assert.equal(target.values[11].userEnteredValue.stringValue, 'До' + (removeSeparator ? '' : '\n\n') + '\nПосле');
    assert.equal(target.values[11].note, 'Существующая заметка');
    assert.equal(target.values[8].effectiveValue.boolValue, true);
    assert.deepEqual(copy.writes[0].map(item => item.updateCells.start.columnIndex), [11]);
    assert.deepEqual(copy.sync(), { status: 'checked', mode: 'read_write', updated: 0, deferred: 1 });
    assert.equal(copy.dispatches.length, 1);
  }
  const human = row();
  human.values[8] = flag(true);
  const copy = syntheticCopy({ properties: PROGRESS_MODE, rows: [human] });
  assert.equal(copy.sync().updated, 0);
  assert.deepEqual(copy.dispatches, []);
});

test('only the authorized progress protocol can stage changed protected rows for dispatch', () => {
  const misbound = syntheticCopy({ properties: { ...PROGRESS_MODE, ALFORT_WINDOW_BOOK_ID: 'OtherWorkbook0000001' } });
  assert.equal(misbound.sync().mode, 'read_only');
  assert.deepEqual(misbound.dispatches, []);
  const legacy = syntheticCopy({ properties: WINDOW_MODE, commands: () => [progressCommand()] });
  assert.throws(() => legacy.sync(), /could not be confirmed/);
  const legacyCommand = syntheticCopy({ properties: PROGRESS_MODE, commands: () => [command] });
  assert.throws(() => legacyCommand.sync(), /could not be confirmed/);
  for (const rejected of [legacy, legacyCommand]) assert.deepEqual(rejected.protectionChanges, []);
  const stale = syntheticCopy({ properties: PROGRESS_MODE, dispatch: (_, attempt) => attempt > 1,
    commands: (_, attempt) => [progressCommand({ generation: `88888888-8888-4888-8888-88888888888${attempt}` })] });
  assert.deepEqual(stale.sync(), { status: 'checked', mode: 'read_write', updated: 0, deferred: 1 });
  assert.equal(stale.writes.length, 0);
  assert.equal(stale.temporary.length, 0);
  assert.equal(stale.sync().updated, 1);
  assert.equal(stale.writes.length, 1);
  assert.notEqual(stale.dispatches[0][0].generation, stale.dispatches[1][0].generation);
});

test('an unknown progress batch stays protected beyond 210 seconds until all applied values are observed under the exact protection', () => {
  const secondVin = 'TEST0000000000002';
  const first = progressCommand();
  const second = progressCommand({ row_number: 4, source_key: `2040-02-21|${secondVin}`, complete: true });
  let weak = false;
  const copy = syntheticCopy({ properties: PROGRESS_MODE, rows: [row(), row(secondVin)],
    commands: (_, count) => count === 1 ? [first, second] : [],
    protections: (_, temporary) => weak ? temporary.map(item => ({ ...item, warningOnly: true })) : temporary,
    noWriteResponse: () => true });
  assert.throws(() => copy.sync(), /protection recovery is pending/);
  assert.deepEqual(copy.dispatches, [[first, second]]);
  assert.deepEqual(copy.writes[0].map(item => item.updateCells.start.columnIndex), [11, 8, 11]);
  copy.advance(211000);
  assert.throws(() => copy.sync(), /protection recovery is pending/);
  copy.applyWrites(copy.writes[0].slice(0, 1));
  assert.throws(() => copy.sync(), /protection recovery is pending/);
  copy.applyWrites(copy.writes[0].slice(1));
  weak = true;
  assert.throws(() => copy.sync(), /protection recovery is pending/);
  assert.deepEqual(copy.protectionChanges, ['add']);
  weak = false;
  assert.equal(copy.sync().updated, 0);
  assert.deepEqual(copy.protectionChanges, ['add', 'delete']);
  assert.equal(copy.properties.ALFORT_WINDOW_JOURNAL_V1, undefined);
  assert.equal(copy.dispatches.length, 1);
  assert.equal(copy.writes.length, 1);
  assert.equal(copy.rows[2].values[8].effectiveValue.boolValue, false);
  assert.equal(copy.rows[3].values[8].effectiveValue.boolValue, true);
});

test('definitive Google rejections release the progress window and allow a fresh dispatch', () => {
  for (const status of [400, 401, 403, 404, 429]) {
    const copy = syntheticCopy({ properties: PROGRESS_MODE, rejectWrite: count => count === 1 ? status : null });
    assert.deepEqual(copy.sync(), { status: 'checked', mode: 'read_write', updated: 0, deferred: 1 });
    assert.equal(copy.temporary.length, 0);
    assert.equal(copy.properties.ALFORT_WINDOW_JOURNAL_V1, undefined);
    assert.equal(copy.sync().updated, 1);
    assert.equal(copy.dispatches.length, 2);
    assert.equal(copy.writes.length, 2);
  }
});

function edge(payload, options = {}) {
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
      if (rpc === 'garage_alfort_progress_commands') return Response.json({ version: args.p_expected_version,
        commands: [], review: [], confirmed: 0, confirmed_rows: [], waiting: 0, ...options.progress });
      if (rpc === 'garage_alfort_progress_dispatch') return Response.json(options.valid ?? true);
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

test('Edge progress polls run only the progress RPC and count an observed report while I is unchecked', async () => {
  const copy = syntheticCopy({ properties: PROGRESS_MODE, commands: () => [] });
  copy.sync();
  const payload = copy.uploads[0];
  const observation = edge(payload, { progress: { confirmed: 1, confirmed_rows: [3] } });
  const response = await observation.response;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'checked', checked: 1, failed: 0,
    protocol: 'alfort_progress_v1', mode: 'read_write', diagnostic: 'ALFORT_WRITE_WINDOW', alfort_commands: [] });
  assert.ok(!observation.calls.some(call => call.rpc === 'garage_alfort_completion_commands'));
  const progress = observation.calls.find(call => call.rpc === 'garage_alfort_progress_commands');
  assert.equal(progress.args.p_rows[0].checked, false);
  const summary = observation.calls.find(call => call.rpc === 'garage_commit_sheet_pull').args.p_summary;
  assert.equal(summary.alfort_progress, 1);
  assert.equal(summary.alfort_reports_confirmed, 1);
  assert.equal(summary.alfort_reports_waiting, 0);
  const old = edge({ ...payload, protocol: 'alfort_roundtrip_v1' });
  assert.equal((await old.response).status, 200);
  assert.ok(!old.calls.some(call => call.rpc === 'garage_alfort_progress_commands'));
  const oldCommand = edge(payload, { progress: { commands: [command] } });
  assert.equal((await oldCommand.response).status, 503);
});

test('Edge dispatch validates only authenticated, bound ALFORT progress requests against the service', async () => {
  const pending = progressCommand({ previous_block: prior, block: '', remove_separator: true });
  const body = { spreadsheet_id: SHEET, sheet_gid: String(GID), protocol: 'alfort_progress_dispatch_v1', commands: [pending] };
  for (const valid of [true, false]) {
    const dispatched = edge(body, { valid });
    const response = await dispatched.response;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { valid });
    assert.deepEqual(dispatched.calls, [{ rpc: 'garage_alfort_progress_dispatch', args: {
      p_source_id: INTEGRATION_ID, p_secret: INTEGRATION_SECRET, p_spreadsheet_id: SHEET, p_sheet_gid: String(GID), p_commands: [pending] } }]);
  }
  for (const invalid of [{ ...body, csv: 'unrelated' }, { ...body, sheet_gid: '156498' },
    { ...body, commands: [] }, { ...body, commands: [command] }, { ...body, commands: [pending, pending] },
    { ...body, commands: [{ ...pending, generation: 'not-a-generation' }] },
    { ...body, commands: [{ ...pending, complete: true }] },
    { ...body, commands: [{ ...pending, previous_block: null }] },
    { ...body, commands: [{ ...pending, remove_separator: undefined }] }]) {
    const dispatched = edge(invalid);
    assert.equal((await dispatched.response).status, 400);
    assert.deepEqual(dispatched.calls, []);
  }
});
