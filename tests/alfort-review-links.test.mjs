import assert from 'node:assert/strict';
import test from 'node:test';
import { parseExistingSheetRows } from '../supabase/functions/pull-manager-sheets/parser.ts';
import { vite } from './app-modules.mjs';

const { reviewRows } = await vite.ssrLoadModule('/src/sheet-review.ts');
const source = { id: 'manager', summary: { alfort_read_only: 1 } };
const vin = 'TEST' + '1'.repeat(13);
const key = '2028-02-29|' + vin;
const row = { row_number: 8, source_key: key };
const intake = { id: 'intake', source_id: 'manager', source_key: key, row_numbers: [29] };

test('a visit from the parser still opens after moving rows, even when the previous row now holds the next visit', () => {
  const headers = ['Столбец 1', 'День', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет', 'Оклейка',
    'Тонировка', 'Готовность', 'Место', 'Дата выдачи авто', 'Примечание'];
  const raw = ['29.02.2028', '', 'Test manager', 'S50', vin, 'Grey', 'W01', '', false, '', '', 'Test note'];
  const [parsed] = parseExistingSheetRows([headers.map((_, i) => 'Столбец ' + (i + 1)), headers, raw], 'alfort_v1').rows;
  assert.equal(parsed.source_key, key);
  const next = { ...intake, source_key: '2028-03-01|' + vin, row_numbers: [parsed.row_number], order_id: 'next' };
  const otherSource = { ...intake, source_id: 'other', order_id: 'unrelated' };
  const [review] = reviewRows(source, [parsed], [next, otherSource, { ...intake, order_id: 'expected' }]);
  assert.equal(review.target, 'expected');
  assert.equal(review.row_number, parsed.row_number);
});

test('row position, another source, missing identity and an invalid date or VIN never select the order', () => {
  for (const source_key of [undefined, null, '', '2027-02-29|' + vin, '2028-02-29|short',
    '2028-02-29|' + 'I'.repeat(17), '2028-02-29|' + vin.toLowerCase()]) {
    const [review] = reviewRows(source, [{ ...row, source_key }], [{ ...intake, source_key, row_numbers: [8] }]);
    assert.equal(review.target, undefined);
  }
  assert.equal(reviewRows(source, [row], [{ ...intake, source_id: 'other' }])[0].target, undefined);
  assert.equal(reviewRows(source, [{ ...row, planned_date: '2028-03-01' }], [intake])[0].target, undefined);
});

test('duplicate visits, intake matches or reported duplicate observations only keep the review details', () => {
  const twice = reviewRows(source, [row, { ...row, row_number: 9 }], [intake]);
  assert.deepEqual(twice.map(r => r.target), [undefined, undefined]);
  assert.equal(reviewRows(source, [row], [intake, { ...intake, id: 'second' }])[0].target, undefined);
  assert.equal(reviewRows(source, [row], [{ ...intake, row_numbers: [8, 29] }])[0].target, undefined);
  const reason_codes = ['DUPLICATE_SOURCE_KEY', 'DUPLICATE_SOURCE_IDENTITY'];
  const [review] = reviewRows(source, [{ ...row, reason_codes }], [intake]);
  assert.equal(review.target, undefined);
  assert.equal(review.messages.length, 1);
});

test('older connections still use their exact source and opaque key', () => {
  const legacy = { source_id: 'manager', sheet_gid: 0 };
  const review = { ...row, source_key: 'legacy-id' };
  const [result] = reviewRows(legacy, [review], [{ ...intake, source_key: 'legacy-id' }]);
  assert.equal(result.target, intake.id);
});

test('a keyed ALFORT review cannot override an explicit identity warning from the feed or report writer', () => {
  const resolved = { ...intake, order_id: 'known-order' };
  for (const reason of ['ALFORT_REPORT_IDENTITY_REVIEW', 'SOURCE_IDENTITY_CHANGED', 'INVALID_SOURCE_IDENTITY',
    'ALFORT_HISTORY_CONFLICT', 'INVALID_VIN', 'INVALID_PLANNED_DATE']) {
    const [review] = reviewRows(source, [{ ...row, reason_codes: [reason] }], [resolved]);
    assert.equal(review.target, undefined, reason);
    assert.equal(review.messages.length, 1);
  }
  const [unrelated] = reviewRows(source, [{ ...row, reason_codes: ['ALFORT_REPORT_CELL_REVIEW'] }], [resolved]);
  assert.equal(unrelated.target, resolved.order_id);
  assert.equal(reviewRows(source, [row], [{ ...intake, status: 'identity_review' }])[0].target, undefined);
  assert.equal(reviewRows(source, [row], [{ ...resolved, issues: ['ALFORT_HISTORY_CONFLICT'] }])[0].target, undefined);
});
