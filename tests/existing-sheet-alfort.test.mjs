import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExistingSheetRows } from '../supabase/functions/pull-manager-sheets/parser.ts';
import { intakeRows, ownerBindings } from '../supabase/functions/pull-manager-sheets/intake.ts';
import { runFeed } from '../supabase/functions/pull-manager-sheets/engine.ts';

const PROFILE = 'alfort_v1';
const GID = '1349432906';
const VIN = 'TEST0000000000001';
const HEADER = ['Столбец 1', 'День ', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет', 'Оклейка', 'Тонировка',
  'Готовность', 'Место', 'Дата выдачи авто', 'Примечание'];
const LABELS = HEADER.map((_, column) => `Столбец ${column + 1}`);
const LEGACY_HEADER = [...HEADER.slice(0, 9), 'Примечание'];
const parse = (...rows) => parseExistingSheetRows([LABELS, HEADER, ...rows], PROFILE);
const work = (changes = {}) => {
  const row = ['21.02.2040', '#REF!', 'Synthetic dispatcher', 'S50', VIN, 'Synthetic colour',
    'W01', '', false, 'Альфорт', 'Ожидается после обеда', '[W01] Synthetic note, payment 999 USD'];
  for (const [column, value] of Object.entries(changes)) row[Number(column)] = value;
  return row;
};

test('ALFORT preserves the displayed A:L fields and treats J–L as source metadata', () => {
  const parsed = parse(work({ 10: ' Ожидается после обеда ', 11: '[W01] Synthetic note, payment 999 USD\n50% done' }));
  const [row] = parsed.rows;
  assert.equal(row.row_number, 3);
  assert.deepEqual(intakeRows(parsed)[0].raw, {
    profile: PROFILE, date: '21.02.2040', day: '#REF!', manager_label: 'Synthetic dispatcher',
    vehicle: 'S50', vin: VIN, colour: 'Synthetic colour', wrapping: 'W01', tint: '', completion: 'false',
    location: 'Альфорт', handover: ' Ожидается после обеда ', notes: '[W01] Synthetic note, payment 999 USD\n50% done',
  });
  assert.equal(row.state, 'ready');
  assert.equal(row.order.planned_date, '2040-02-21');
  assert.equal(row.order.due_date, null);
  assert.equal(row.order.instructions, '');
  assert.equal(row.manager_comment, '');
  assert.deepEqual(row.tasks, [{ task_key: 'W01', work_code: 'W01', options: {}, instructions: '' }]);
  const [empty, invalid] = parse(work({ 1: '', 9: '', 10: '22.02.2040', 11: '' }),
    work({ 4: 'TEST0000000000002', 9: 'Unknown location' })).rows;
  assert.equal(empty.state, 'ready');
  assert.equal(empty.raw.handover, '22.02.2040');
  assert.equal(empty.order.due_date, null);
  assert.equal(invalid.state, 'ready');
  assert.deepEqual(invalid.issues, ['INVALID_SOURCE_LOCATION']);
});

test('ALFORT validates both header rows and fails closed on populated cells beyond L', () => {
  assert.throws(() => parseExistingSheetRows([LEGACY_HEADER, work()], PROFILE), /HEADER_MISMATCH/);
  assert.throws(() => parseExistingSheetRows([LABELS, LEGACY_HEADER, work()], PROFILE), /HEADER_MISMATCH/);
  assert.throws(() => parseExistingSheetRows([LABELS, HEADER, work()]), /HEADER_MISMATCH/);
  assert.throws(() => parse([...work(), 'Synthetic unexpected data']), /HEADER_MISMATCH/);
  assert.equal(parse([...work(), ' ']).rows[0].state, 'ready');
  assert.equal(parse([...work(), '', null]).rows[0].state, 'ready');
});

test('disputed scopes remain raw and exact compatible choices can supply approved tasks', () => {
  for (const row of [
    work({ 6: 'W01, maybe perform other work' }),
    work({ 6: 'W01 — 1/2 готово' }),
    work({ 6: 'Фары' }),
    work({ 6: '', 7: '5%' }),
    work({ 6: '', 7: 'тонировка задней полусферы (5%' }),
    work({ 6: '', 7: 'W01' }),
    work({ 6: 'W19:5' }),
  ]) {
    const [item] = parse(row).rows;
    assert.equal(item.state, 'review');
    assert.equal(item.order, null);
    assert.deepEqual(item.tasks, []);
    assert.equal(item.raw.wrapping, row[6]);
    assert.equal(item.raw.tint, row[7]);
    assert.equal(item.suggested_order.instructions, '');
  }
  const [matched] = parse(work({ 7: 'тонировка задней полусферы (5%)' })).rows;
  assert.deepEqual(matched.tasks.map(task => [task.work_code, task.options]), [['W01', {}], ['W19', { tint_percent: 5 }]]);
  const [labeled] = parse(work({ 7: 'W19:15 — тонировка задней полусферы (15%)' })).rows;
  assert.deepEqual(labeled.tasks.map(task => [task.work_code, task.options]), [['W01', {}], ['W19', { tint_percent: 15 }]]);
});

test('ALFORT captures partial and checked history, retaining duplicate evidence', () => {
  const parsed = parse(work({ 8: true }), work(), work({ 3: '', 4: '', 6: '', 8: '', 9: '', 10: '', 11: 'Synthetic partial note' }),
    ['', '', '', '', '', '', '', '', false]);
  const [history, duplicate, partial] = parsed.rows;
  assert.deepEqual(parsed.summary, { completed: 1, ready: 0, review: 2, ignored: 1 });
  assert.equal(history.order, null);
  assert.deepEqual(history.tasks, []);
  assert.equal(history.raw.completion, 'true');
  assert.ok(history.issues.includes('DUPLICATE_SOURCE_KEY'));
  assert.ok(duplicate.issues.includes('DUPLICATE_SOURCE_KEY'));
  assert.equal(partial.source_key, null);
  assert.equal(partial.state, 'review');
  assert.equal(partial.raw.notes, 'Synthetic partial note');
});

const feed = previous => ({ source_id: 'synthetic', spreadsheet_id: 'SyntheticWorkbook', sheet_gid: GID,
  state: previous?.state || {}, version: previous?.version || 1 });
async function poll(previous, parsed, { fail = false, ...bindings } = {}) {
  const sent = [];
  let durable = previous?.state;
  const result = await runFeed(feed(previous), parsed, {
    quietPeriodMs: 0,
    ...bindings,
    checkpoint: async (state, version) => { durable = state; return version + 1; },
    ingest: async payload => {
      sent.push({ payload, durable });
      if (fail) throw new Error('Simulated transient failure');
      return { status: 'accepted', submission_id: payload.submission_id, external_order_id: payload.external_order_id,
        revision: payload.revision, order_version: 1, order_number: 'G-000001' };
    },
  });
  for (const { payload, durable } of sent) {
    assert.ok(Object.values(durable?.entries || {}).some(entry => entry.pending?.payload.submission_id === payload.submission_id));
  }
  return { ...result, sent: sent.map(item => item.payload) };
}

test('location, handover, weekday and notes refresh without another request or scope fingerprint', async () => {
  const previous = await poll(null, parse(work()));
  assert.equal(previous.sent.length, 1);
  assert.equal(previous.sent[0].order.instructions, '');
  const key = `2040-02-21|${VIN}`;
  const updated = await poll(previous, parse(work({ 1: '', 9: '', 10: '22.02.2040', 11: 'Synthetic workflow note' })));
  assert.equal(updated.sent.length, 0);
  assert.equal(updated.state.entries[key].accepted.input_hash, previous.state.entries[key].accepted.input_hash);
  const changedScope = await poll(updated, parse(work({ 6: 'W02' })));
  assert.equal(changedScope.sent.length, 0);
  assert.deepEqual(changedScope.review[0].reason_codes, ['ORDER_CHANGED']);
});

test('two ALFORT visits for one VIN keep their orders when one disappears and returns out of order', async () => {
  const first = work({ 11: 'First visit' });
  const second = work({ 0: '22.02.2040', 11: 'Second visit' });
  const both = parse(first, second);
  const [firstKey, secondKey] = both.rows.map(row => row.source_key);
  const initial = await poll(null, both);
  assert.equal(initial.sent.length, 2);
  const orders = initial.state.entries;
  assert.equal(orders[firstKey].external_order_id, initial.sent[0].external_order_id);
  assert.equal(orders[secondKey].external_order_id, initial.sent[1].external_order_id);
  assert.notEqual(orders[firstKey].external_order_id, orders[secondKey].external_order_id);

  const one = await poll(initial, parse(second));
  assert.deepEqual(one.sent, []);
  assert.equal(one.state.entries[secondKey].row_number, 3);
  assert.deepEqual(one.state.entries[firstKey], orders[firstKey]);

  const moved = await poll(one, parse(second, work({ 0: '23.02.2040' })));
  assert.deepEqual(moved.sent, []);
  assert.deepEqual(moved.review.map(row => [row.row_number, row.reason_codes]), [[4, ['SOURCE_IDENTITY_CHANGED']]]);

  const restored = await poll(moved, parse(second, first));
  assert.deepEqual(restored.sent, []);
  assert.deepEqual(restored.review, []);
  assert.deepEqual(restored.state.entries, {
    [firstKey]: { ...orders[firstKey], row_number: 4 },
    [secondKey]: { ...orders[secondKey], row_number: 3 },
  });
});

test('a failed ALFORT read preserves the stability window but a successful empty read breaks it', async () => {
  const pending = await poll(null, parse(work()), { quietPeriodMs: 60000, now: () => 1000 });
  assert.equal(pending.summary.awaiting_stability, 1);
  const failed = await poll(pending, null);
  assert.deepEqual(failed.state, pending.state);
  const retry = await poll(failed, parse(work()), { quietPeriodMs: 60000, now: () => 61000 });
  assert.equal(retry.sent.length, 1);

  const empty = await poll(pending, parse());
  assert.equal(empty.summary.awaiting_stability, 0);
  // No external ID was allocated for this candidate. Changing the date starts a fresh window.
  const rescheduled = await poll(empty, parse(work({ 0: '23.02.2040' })), { quietPeriodMs: 60000, now: () => 61000 });
  assert.deepEqual(rescheduled.review, []);
  assert.deepEqual(rescheduled.sent, []);
  assert.equal(rescheduled.summary.awaiting_stability, 1);
});

test('a TRUE duplicate retires outstanding delivery and remains history after sorting or reopening', async () => {
  const uncertain = await poll(null, parse(work()), { fail: true });
  const key = `2040-02-21|${VIN}`;
  assert.ok(uncertain.state.entries[key].pending);
  const checked = await poll(uncertain, parse(work(), work({ 8: true })));
  assert.equal(checked.sent.length, 0);
  assert.equal(checked.state.entries[key].origin, 'completed');
  assert.equal(checked.state.entries[key].pending, undefined);
  const reordered = await poll(checked, parse(work({ 8: true }), work()));
  assert.equal(reordered.sent.length, 0);
  const reopened = await poll(reordered, parse(work()));
  assert.equal(reopened.sent.length, 0);
  assert.deepEqual(reopened.review[0].reason_codes, ['COMPLETED_HISTORY_REOPENED']);
});

test('a pending ALFORT delivery retries only against a fresh unique scope, with the same payload', async () => {
  const pending = await poll(null, parse(work()), { fail: true });
  for (const current of [null, parse(work(), work()), parse(work({ 6: 'W02' }))]) {
    const deferred = await poll(pending, current);
    assert.equal(deferred.sent.length, 0);
    assert.ok(deferred.review.some(item => item.reason_codes.includes('ALFORT_PENDING_REQUIRES_REVIEW')));
  }
  const retry = await poll(pending, parse(work({ 1: '', 9: '', 10: 'Synthetic arrival text', 11: 'Synthetic edit' })));
  assert.deepEqual(retry.sent, pending.sent);
  assert.equal(retry.summary.accepted_orders, 1);
});

test('a corrected historical identity supplied by capture cannot create or replay work', async () => {
  const parsed = parse(work());
  const [row] = parsed.rows;
  const data = { version: 1, owner_managed_rows: [], owner_managed_keys: [],
    alfort_historical_rows: [row.row_number], alfort_historical_keys: [row.source_key] };
  const binding = ownerBindings(data, 1, parsed);
  assert.throws(() => ownerBindings({ ...data, alfort_historical_rows: [2] }, 1, parsed), /INVALID_INTAKE_BINDINGS/);
  assert.throws(() => ownerBindings({ ...data, alfort_historical_keys: ['bogus'] }, 1, parsed), /INVALID_INTAKE_BINDINGS/);
  const result = await poll(null, parsed, binding);
  assert.equal(result.sent.length, 0);
  assert.equal(result.state.entries[row.source_key].origin, 'completed');
  assert.deepEqual(result.review[0].reason_codes, ['COMPLETED_HISTORY_REOPENED']);
});

test('a changed VIN replacing history for the same day and vehicle needs Owner review', async () => {
  const history = work({ 8: true });
  const replacement = work({ 4: 'TEST0000000000002' });
  const previous = await poll(null, parse(history));
  const held = await poll(previous, parse(replacement));
  assert.equal(held.sent.length, 0);
  assert.ok(held.review.some(row => row.reason_codes.includes('SOURCE_IDENTITY_CHANGED')));
  const separate = await poll(held, parse(replacement, history));
  assert.equal(separate.sent.length, 1);
});
