import assert from 'node:assert/strict';
import test from 'node:test';
import { syncSheet } from '../supabase/functions/alfort-direct/sheet.ts';

const primary = '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U';
const job = {
  book: 'synthetic-only-alfort-sheet', gid: '1349432906', owner_email: 'owner@example.test',
  service_email: 'writer@alfort-test.iam.gserviceaccount.com', kind: 'probe', journal: null,
};
const title = 'Оклейка';
const gid = Number(job.gid);
const vin = 'TEST0000000000011';
const key = '2026-12-06|' + vin;
const header = ['Столбец 1', 'День', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет',
  'Оклейка', 'Тонировка', 'Готовность', 'Место', 'Дата выдачи авто', 'Примечание'];
const note = 'Оставить ключи';
const managerSuffix = '\n\nУточнение менеджера';
const orderNumber = 'G-000011';

function block(text) {
  return '[Garage ALFORT ' + orderNumber + ']\n' + text + '\n[/Garage ALFORT]';
}

function literal(text) {
  return { formattedValue: text, userEnteredValue: { stringValue: text }, effectiveValue: { stringValue: text } };
}

function checkbox(checked) {
  return {
    formattedValue: checked ? 'TRUE' : 'FALSE', userEnteredValue: { boolValue: checked }, effectiveValue: { boolValue: checked },
    dataValidation: { condition: { type: 'BOOLEAN' } },
  };
}

function fixtureRow({ id = vin, checked = false, notes = note, date = '2026-12-06' } = {}) {
  const serial = (Date.parse(date + 'T00:00:00Z') - Date.UTC(1899, 11, 30)) / 86400000;
  const row = [literal(date), literal('Вс'), literal('Менеджер'), literal('Тестовое авто'), literal(id.toLowerCase()), literal('белый'),
    { ...literal('Стойки'), note: 'Заметка в G' }, { ...literal('Лобач'), note: 'Заметка в H' },
    checkbox(checked), literal('Место'), literal('07.12'), notes ? literal(notes) : {}];
  if (Number.isFinite(serial)) row[0] = {
    formattedValue: String(serial === 46362 ? '06.12' : date.slice(8) + '.' + date.slice(5, 7)),
    userEnteredValue: { numberValue: serial }, effectiveValue: { numberValue: serial },
    effectiveFormat: { numberFormat: { type: 'DATE', pattern: 'dd.MM' } },
  };
  return row;
}

function command(overrides = {}) {
  return {
    row_number: 3, source_key: key, order_number: orderNumber, block: block('Фёдор - Подготовка'),
    previous_block: null, complete: false, remove_separator: false, generation: crypto.randomUUID(), ...overrides,
  };
}

function harness(options = {}) {
  const ownerGuard = options.ownerGuard && {
    url: 'https://script.google.com/macros/s/AKfycbx_fixture_deployment_00000/exec', key: '72'.repeat(32),
  };
  const target = ownerGuard ? { ...job, book: primary, kind: 'sync', ownerGuard } : job;
  const fixture = {
    journal: options.journal ?? null,
    rows: [
      Array.from({ length: 12 }, (_, index) => literal('Столбец ' + (index + 1))),
      header.map(literal), ...(options.rows ?? [fixtureRow()]),
    ],
    protections: options.protections ?? [],
    direct: [], google: [], mutations: [], guardOperations: [], gridReads: 0,
    commands: options.commands ?? [command()],
    merges: options.merges ?? [],
  };
  const phases = new Set([null, 'adding', 'protected', 'dispatched', 'settled', 'releasing']);
  const result = (value, status = 200) => Response.json(value, { status });
  const definitive = () => result({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Test fixture scalar' } }, 400);
  const properties = { sheetId: gid, title, sheetType: 'GRID', gridProperties: { rowCount: 250, columnCount: 26 } };
  const fetchImpl = async (target, request) => {
    const url = new URL(target);
    fixture.google.push(url.pathname);
    if (ownerGuard && url.href === ownerGuard.url) {
      assert.equal(request.headers.Authorization, undefined);
      assert.equal(request.method, 'POST');
      const { action, book, id, nonce, signature } = JSON.parse(request.body);
      fixture.guardOperations.push({ action, id, nonce });
      assert.equal(book, primary);
      assert.equal(id, fixture.journal.id);
      assert.equal(nonce, fixture.journal.nonce);
      assert.match(signature, /^[a-f0-9]{64}$/);
      if (action === 'protect') {
        assert.equal(fixture.journal.phase, 'adding');
        if (options.dropFirstProtect && fixture.guardOperations.length === 1) throw new Error('test delivery failed');
        fixture.protections = [{
          protectedRangeId: id, range: { sheetId: gid }, description: 'Garage ALFORT direct temporary write ' + nonce,
          requestingUserCanEdit: true, warningOnly: false, editors: { users: [job.owner_email, job.service_email] },
        }];
      } else {
        assert.equal(action, 'release');
        assert.equal(fixture.journal.phase, 'releasing');
        fixture.protections = [];
        if (options.dropFirstRelease && fixture.guardOperations.filter(o => o.action === 'release').length === 1) {
          throw new Error('test reply failed after release');
        }
      }
      return result({ status: 'ok', action, id, nonce });
    }
    assert.equal(request.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(request.redirect, 'error');
    if (url.pathname === '/drive/v3/about') {
      return result({ user: { emailAddress: options.principal ?? job.service_email } });
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      return result({ id: ownerGuard ? primary : job.book, mimeType: 'application/vnd.google-apps.spreadsheet', trashed: false, ownedByMe: false,
        owners: [{ emailAddress: options.owner ?? job.owner_email }], capabilities: { canEdit: !options.readOnly } });
    }
    const sheet = { properties, protectedRanges: fixture.protections, merges: fixture.merges };
    if (request.method === 'GET') {
      if (url.searchParams.has('ranges')) {
        assert.equal(url.searchParams.get('ranges'), "'Оклейка'!A1:Z250");
        fixture.gridReads++;
        options.onSnapshot?.(fixture);
        sheet.protectedRanges = fixture.protections;
        sheet.data = [{ rowData: fixture.rows.map(values => ({ values })) }];
      }
      return result({ spreadsheetId: ownerGuard ? primary : job.book, sheets: [sheet] });
    }
    assert.ok(url.pathname.endsWith(':batchUpdate'));
    const requests = JSON.parse(request.body).requests;
    fixture.mutations.push(requests);
    const replies = [];
    for (const change of requests) {
      if (change.addProtectedRange) {
        assert.equal(fixture.journal.phase, 'adding');
        const protection = structuredClone(change.addProtectedRange.protectedRange);
        assert.equal(protection.protectedRangeId, fixture.journal.id);
        assert.ok(protection.description.endsWith(fixture.journal.nonce));
        assert.deepEqual(protection.editors.users, [job.service_email, job.owner_email]);
        if (options.addOutcome === 'rejected') return definitive();
        if (options.addOutcome === 'unknown') throw new Error('test transport threw private fixture');
        protection.requestingUserCanEdit = true;
        protection.editors.users = options.editors ?? [job.owner_email, job.service_email];
        fixture.protections.push(protection);
        replies.push({ addProtectedRange: { protectedRange: protection } });
        if (options.addOutcome === 'committed') throw new Error('test transport threw private fixture');
      } else if (change.deleteProtectedRange) {
        assert.equal(fixture.journal.phase, 'releasing');
        assert.equal(fixture.journal.id, change.deleteProtectedRange.protectedRangeId);
        if (options.removeOutcome === 'rejected') return definitive();
        if (options.removeOutcome === 'unknown') throw new Error('test transport threw private fixture');
        fixture.protections = fixture.protections.filter(p => p.protectedRangeId !== fixture.journal.id);
        if (options.removeOutcome === 'committed') throw new Error('test transport threw private fixture');
        replies.push({});
      } else {
        assert.equal(fixture.journal.phase, 'dispatched');
        const { start, fields, rows } = change.updateCells;
        assert.equal(fields, 'userEnteredValue');
        assert.equal(start.sheetId, gid);
        assert.ok(start.columnIndex === 8 || start.columnIndex === 11);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].values.length, 1);
        if (options.writeOutcome === 'unknown') throw new Error('test transport threw private fixture');
        if (options.writeOutcome === 'rejected') return definitive();
        const value = rows[0].values[0].userEnteredValue;
        const cells = fixture.rows[start.rowIndex];
        if (start.columnIndex === 8) {
          assert.deepEqual(value, { boolValue: true });
          cells[8] = checkbox(true);
        } else cells[11] = value ? literal(value.stringValue) : {};
        replies.push({});
      }
    }
    if (options.writeOutcome === 'committed' && requests.some(change => change.updateCells)) {
      throw new Error('test transport threw private fixture');
    }
    return result({ spreadsheetId: ownerGuard ? primary : job.book, replies });
  };
  const rpc = async (action, data) => {
    fixture.direct.push([action, structuredClone(data)]);
    if (action === 'prepare') return { commands: fixture.commands };
    const previous = fixture.journal?.phase ?? null;
    const next = data.journal?.phase ?? null;
    assert.ok(phases.has(next));
    const valid = {
      journal: { null: ['adding'], adding: ['protected', null], protected: ['releasing'], settled: ['releasing'], releasing: [null] },
      dispatch: { protected: ['dispatched'] }, ack: { dispatched: ['settled'] }, reject: { dispatched: ['settled'] },
    };
    assert.ok(valid[action]?.[previous]?.includes(next), previous + ' -> ' + next + ' via ' + action);
    if (action === 'dispatch' && options.cancelDispatch) return false;
    if (action === 'dispatch' && options.unknownDispatch) {
      fixture.journal = structuredClone(data.journal);
      throw new Error('test rpc lost response');
    }
    if (data.journal) {
      const encoded = JSON.stringify(data.journal);
      assert.ok(!encoded.includes(vin) && !encoded.includes(note) && !encoded.includes(job.owner_email));
    }
    fixture.journal = structuredClone(data.journal);
    return true;
  };
  fixture.run = () => syncSheet({ ...target, journal: fixture.journal }, 'synthetic-token', rpc, fetchImpl);
  fixture.actions = () => fixture.direct.map(([action, data]) => action === 'journal' ? data.journal?.phase ?? 'cleared' : action);
  fixture.writes = () => fixture.mutations.flat().filter(change => change.updateCells);
  return fixture;
}

test('converting a closed order to one line writes only L and repeating it writes nothing', async () => {
  const legacy = block('Фёдор - Подготовка\nМиша - Загрев\nАндрей - Капот полностью, Лобач, Стойки, Зона маникюра');
  const inline = 'Фёдор - Подготовка, Миша - Загрев, Андрей - Капот полностью, Лобач, Стойки, Зона маникюра';
  const fixture = harness({ ownerGuard: true,
    rows: [fixtureRow({ checked: true, notes: legacy })],
    commands: [command({ previous_block: legacy, block: inline, complete: true })],
  });
  assert.equal(await fixture.run(), 1);
  assert.equal(fixture.rows[2][11].formattedValue, inline);
  assert.equal(fixture.rows[2][8].effectiveValue.boolValue, true);
  assert.deepEqual(fixture.writes().map(write => write.updateCells.start.columnIndex), [11]);
  fixture.commands = [command({ previous_block: inline, block: inline, complete: true })];
  assert.equal(await fixture.run(), 0);
  assert.equal(fixture.writes().length, 1);
});

test('inline reports append after manager text and undo removes only the owned delimiter', async () => {
  const inline = 'Фёдор - Подготовка, Миша - Загрев';
  const fixture = harness({ commands: [command({ block: inline })] });
  assert.equal(await fixture.run(), 1);
  assert.equal(fixture.rows[2][11].formattedValue, note + ', ' + inline);
  fixture.commands = [command({ previous_block: inline, block: '', remove_separator: true })];
  assert.equal(await fixture.run(), 1);
  assert.equal(fixture.rows[2][11].formattedValue, note);

  const ambiguous = harness({ rows: [fixtureRow({ notes: inline + ', ' + inline })],
    commands: [command({ previous_block: inline, block: 'Миша - Загрев' })] });
  assert.equal(await ambiguous.run(), 0);
  assert.equal(ambiguous.writes().length, 0);
});

test('the owner changes only protection, while the service account updates L directly', async () => {
  const fixture = harness({ ownerGuard: true });
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.guardOperations.map(item => item.action), ['protect', 'release']);
  assert.equal(fixture.mutations.flat().length, 1);
  assert.equal(fixture.writes()[0].updateCells.start.columnIndex, 11);
  assert.equal(fixture.rows[2][8].effectiveValue.boolValue, false);
  assert.equal(fixture.journal, null);
});

test('loss of the owner guard call or reply is reconciled for the same protection', async () => {
  const before = harness({ ownerGuard: true, dropFirstProtect: true });
  await assert.rejects(before.run(), { message: 'alfort_add_uncertain' });
  assert.equal(before.journal.phase, 'adding');
  assert.equal(await before.run(), 0);
  assert.equal(before.guardOperations[0].nonce, before.guardOperations[1].nonce);
  assert.equal(before.journal, null);
  assert.equal(before.writes().length, 0);
  const after = harness({ ownerGuard: true, dropFirstRelease: true });
  await assert.rejects(after.run(), { message: 'alfort_owner_guard_uncertain' });
  assert.equal(after.journal.phase, 'releasing');
  assert.equal(await after.run(), 0);
  assert.equal(after.guardOperations[1].nonce, after.guardOperations[2].nonce);
  assert.equal(after.writes().length, 1);
  assert.equal(after.journal, null);
});

test('progress, participant shares, terminal checkbox, and idempotent retry touch only I/L', async () => {
  const fixture = harness();
  const original = structuredClone(fixture.rows[2]);
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.actions(), ['prepare', 'adding', 'protected', 'dispatch', 'ack', 'releasing', 'cleared']);
  assert.equal(fixture.gridReads, 4);
  assert.equal(fixture.journal, null);
  assert.equal(fixture.protections.length, 0);
  assert.equal(fixture.rows[2][8].effectiveValue.boolValue, false);
  assert.equal(fixture.rows[2][11].formattedValue, note + '\n\n' + fixture.commands[0].block);
  assert.equal(fixture.writes().length, 1);
  const prepared = fixture.direct[0][1].rows[0];
  assert.deepEqual(prepared, { row_number: 3, vin, source_key: key, notes: note, checked: false, blocked: false });

  const previous = fixture.commands[0].block;
  fixture.rows[2][11] = literal(fixture.rows[2][11].formattedValue + managerSuffix);
  const two = block('Миша - Загрев, Зона маникюра 50%\nАндрей - Лобач, Стойки, Зона маникюра 50%');
  fixture.commands = [command({ previous_block: previous, block: two })];
  assert.equal(await fixture.run(), 1);
  assert.equal(fixture.rows[2][11].formattedValue, note + '\n\n' + two + managerSuffix);
  const three = block('Фёдор - Зона маникюра 33%\nМиша - Зона маникюра 33%\nАндрей - Зона маникюра 33%');
  fixture.commands = [command({ previous_block: two, block: three, complete: true })];
  assert.equal(await fixture.run(), 1);
  const writeBatch = fixture.mutations.findLast(batch => batch.some(change => change.updateCells));
  assert.deepEqual(writeBatch.map(change => change.updateCells.start.columnIndex), [8, 11]);
  assert.equal(fixture.rows[2][8].effectiveValue.boolValue, true);
  assert.equal(fixture.rows[2][11].formattedValue, note + '\n\n' + three + managerSuffix);
  assert.deepEqual(fixture.rows[2].filter((_, col) => col !== 8 && col !== 11), original.filter((_, col) => col !== 8 && col !== 11));

  fixture.commands = [command({ previous_block: three, block: three, complete: true })];
  const count = fixture.mutations.length;
  assert.equal(await fixture.run(), 0);
  assert.equal(fixture.mutations.length, count);
});

test('undo removes only the owned report and separator while honoring a human checkbox', async () => {
  const prior = block('Фёдор - Подготовка');
  const current = note + '\n\n' + prior + managerSuffix;
  const fixture = harness({
    rows: [fixtureRow({ checked: true, notes: current })],
    commands: [command({ block: '', previous_block: prior, remove_separator: true })],
  });
  assert.equal(await fixture.run(), 1);
  assert.equal(fixture.rows[2][11].formattedValue, note + managerSuffix);
  assert.equal(fixture.rows[2][8].effectiveValue.boolValue, true);
  assert.deepEqual(fixture.writes().map(change => change.updateCells.start.columnIndex), [11]);
  const blank = harness({
    rows: [fixtureRow({ notes: prior })],
    commands: [command({ block: '', previous_block: prior, remove_separator: false })],
  });
  assert.equal(await blank.run(), 1);
  assert.deepEqual(blank.rows[2][11], {});
});

test('formula notes, legacy checkboxes, duplicate visits, ambiguous dates, and merges defer updates', async () => {
  const formula = fixtureRow();
  formula[11].userEnteredValue = { formulaValue: '="test"' };
  const duplicate = fixtureRow();
  const unresolvedDate = fixtureRow({ date: '06.12' });
  const unrelatedFormula = fixtureRow({ id: 'TEST0000000000022' });
  unrelatedFormula[4].userEnteredValue = { formulaValue: '="TEST0000000000022"' };
  for (const options of [
    { rows: [formula] },
    { rows: [fixtureRow({ checked: true })] },
    { rows: [fixtureRow(), duplicate] },
    { rows: [fixtureRow(), unresolvedDate] },
    { rows: [fixtureRow(), unrelatedFormula] },
    { merges: [{ sheetId: gid, startRowIndex: 2, endRowIndex: 4, startColumnIndex: 11, endColumnIndex: 12 }] },
  ]) {
    const fixture = harness(options);
    assert.equal(await fixture.run(), 0);
    assert.equal(fixture.mutations.length, 0);
  }
  const differentVisit = harness({ rows: [fixtureRow(), fixtureRow({ date: '2026-12-07' })] });
  assert.equal(await differentVisit.run(), 1);
});

test('a concurrent VIN move or manager edit detected in the full protected reads cannot write to another row', async () => {
  const moved = harness({
    rows: [fixtureRow(), fixtureRow({ id: 'TEST0000000000022' })],
    onSnapshot(fixture) {
      if (fixture.gridReads === 3) [fixture.rows[2], fixture.rows[3]] = [fixture.rows[3], fixture.rows[2]];
    },
  });
  await assert.rejects(moved.run(), { message: 'alfort_identity_changed' });
  assert.deepEqual(moved.actions(), ['prepare', 'adding', 'protected', 'releasing', 'cleared']);
  assert.equal(moved.writes().length, 0);

  const changedNote = harness({
    onSnapshot(fixture) { if (fixture.gridReads === 3) fixture.rows[2][11] = literal('Новый текст менеджера'); },
  });
  assert.equal(await changedNote.run(), 0);
  assert.equal(changedNote.rows[2][11].formattedValue, 'Новый текст менеджера');
  assert.equal(changedNote.writes().length, 0);
});

test('invalid workbook, principal, owner, or foreign protection fails closed', async () => {
  const unused = () => assert.fail('invalid destination reached external APIs');
  await assert.rejects(syncSheet({ ...job, book: primary }, 'synthetic-token', unused, unused), { message: 'alfort_invalid_target' });
  for (const options of [{ owner: 'other@example.test' }, { readOnly: true }, { principal: 'wrong@example.test' }]) {
    const fixture = harness(options);
    await assert.rejects(fixture.run(), /google_(ownership|principal)_unconfirmed/);
    assert.equal(fixture.mutations.length, 0);
  }
  const foreign = { protectedRangeId: 300, range: { sheetId: gid }, description: 'Existing owner protection' };
  const other = harness({ protections: [foreign] });
  await assert.rejects(other.run(), { message: 'alfort_other_protection' });
  assert.equal(other.mutations.length, 0);
  assert.deepEqual(other.protections, [foreign]);
  const extraEditor = harness({ editors: [job.owner_email, job.service_email, 'other@example.test'] });
  await assert.rejects(extraEditor.run(), { message: 'alfort_protection_uncertain' });
  assert.equal(extraEditor.writes().length, 0);
  assert.equal(extraEditor.journal.phase, 'protected');
});

test('add and remove ambiguity uses the exact durable marker and avoids duplicate requests', async () => {
  const uncertain = harness({ addOutcome: 'unknown' });
  await assert.rejects(uncertain.run(), { message: 'alfort_add_uncertain' });
  await assert.rejects(uncertain.run(), { message: 'alfort_add_uncertain' });
  assert.equal(uncertain.journal.phase, 'adding');
  assert.equal(uncertain.mutations.length, 1);

  const after = harness({ addOutcome: 'committed', removeOutcome: 'committed' });
  assert.equal(await after.run(), 1);
  assert.equal(after.journal, null);
  assert.equal(after.protections.length, 0);

  const removing = harness({ removeOutcome: 'unknown' });
  await assert.rejects(removing.run(), { message: 'alfort_release_uncertain' });
  await assert.rejects(removing.run(), { message: 'alfort_release_uncertain' });
  assert.equal(removing.mutations.length, 3);
  assert.equal(removing.journal.phase, 'releasing');
  removing.protections = [];
  assert.equal(await removing.run(), 0);
  assert.equal(removing.journal, null);
});

test('dispatched write ambiguity only settles when exact protected postimage is visible', async () => {
  const pending = harness({ writeOutcome: 'unknown' });
  await assert.rejects(pending.run(), { message: 'alfort_write_uncertain' });
  await assert.rejects(pending.run(), { message: 'alfort_write_uncertain' });
  assert.equal(pending.journal.phase, 'dispatched');
  assert.equal(pending.mutations.length, 2);
  assert.equal(pending.protections.length, 1);
  pending.rows[2][11] = literal(note + '\n\n' + pending.commands[0].block);
  const savedG = pending.rows[2][6];
  pending.rows[2][6] = { ...savedG, note: 'Другая заметка' };
  await assert.rejects(pending.run(), { message: 'alfort_write_uncertain' });
  pending.rows[2][6] = savedG;
  assert.equal(await pending.run(), 1);
  assert.equal(pending.journal, null);
  assert.equal(pending.protections.length, 0);

  const applied = harness({ writeOutcome: 'committed' });
  assert.equal(await applied.run(), 1);
  assert.equal(applied.writes().length, 1);
  assert.equal(applied.journal, null);
});

test('definitive rejection and cancelled authorization do not leave a false acknowledgment', async () => {
  const add = harness({ addOutcome: 'rejected' });
  await assert.rejects(add.run(), { message: 'google_sheets_rejected' });
  assert.deepEqual(add.actions(), ['prepare', 'adding', 'cleared']);
  const write = harness({ writeOutcome: 'rejected' });
  await assert.rejects(write.run(), { message: 'google_sheets_rejected' });
  assert.deepEqual(write.actions(), ['prepare', 'adding', 'protected', 'dispatch', 'reject', 'releasing', 'cleared']);
  assert.equal(write.rows[2][11].formattedValue, note);
  const declined = harness({ cancelDispatch: true });
  await assert.rejects(declined.run(), { message: 'alfort_dispatch_unconfirmed' });
  assert.equal(declined.writes().length, 0);
  assert.equal(declined.journal, null);
  const unknown = harness({ unknownDispatch: true });
  await assert.rejects(unknown.run(), { message: 'alfort_database_uncertain' });
  assert.equal(unknown.journal.phase, 'dispatched');
  assert.equal(unknown.writes().length, 0);
});
