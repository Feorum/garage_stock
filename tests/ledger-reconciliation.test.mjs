import assert from 'node:assert/strict';
import test from 'node:test';
import { createLedgerCalculator } from '../src/ledger-calculations.js';
import { reconcileLedger, reconciliationDay } from '../src/ledger-reconciliation-model.ts';

const VIN_A = 'ZXY12345678901234';
const VIN_B = 'ZXY12345678901235';
const VIN_C = 'ZXY12345678901236';
const VIN_D = 'ZXY12345678901237';
const VIN_E = 'ZXY12345678901238';
const VIN_F = 'ZXY12345678901239';
const VIN_G = 'ZXY12345678901230';
const day = '2026-11-02';
const later = '2026-11-03';
const error = { type: 'error', value: '#REF!' };

function row(id, source_row, section, values, attributes) {
  const cells = Object.fromEntries(Object.entries(values).map(([column, value]) => [
    column, typeof value === 'object' && value != null
      ? value : { type: typeof value === 'number' ? 'number' : 'string', value },
  ]));
  return { id, source_row, section, cells, version: 1, archived: false, ...attributes };
}

const order = (id, date, vin, attributes) => row(id, 2, 'orders', { A: date, E: vin }, attributes);
const settlement = (id, date, text, W, extra) => row(id, 2, 'settlement', { A: date, C: text, W, ...extra });

function source(profile, rows) {
  const sheet = { id: profile, name: 'November', metadata: { profile } };
  const book = { id: profile, revision: 1, sheets: [sheet] };
  return { data: { import: book, sheet, rows }, calc: null };
}

function reconcile(orders, settlements) {
  return reconcileLedger(source('orders', orders), source('settlement', settlements));
}

const outcomes = (records) => records.map((record) => [
  record.order?.row.id, record.settlement?.row.id, record.status, record.reason,
]);

test('full outer comparison requires an exact VIN token, the business day, and W', () => {
  const orders = [
    order('A', day, VIN_A.toLowerCase()),
    order('B', day, VIN_B),
    order('C', day, VIN_C),
    order('D', day, VIN_D),
    order('E', day, VIN_E),
    order('F', day, VIN_F),
    order('G', null, VIN_G),
    order('short', day, VIN_A.slice(1)),
  ];
  const settlements = [
    settlement('matched', '02.11.2026', `(VIN: ${VIN_A}) / повтор ${VIN_A.toLowerCase()}`, 0),
    settlement('without', day, VIN_B, ' ', { V: 'A payer is present' }),
    settlement('bad-act', day, VIN_C, error),
    settlement('long-vin', day, `1${VIN_D}`, 2),
    settlement('other-day', later, VIN_E, '12/11'),
    settlement('unicode-boundaries', day, `до${VIN_F}после`, 3),
    settlement('no-day', null, VIN_G, 7),
  ];
  const result = reconcile(orders, settlements);
  assert.deepEqual(outcomes(result), [
    ['A', 'matched', 'linked', undefined],
    ['B', undefined, 'order-only', 'no-counterpart'],
    ['C', undefined, 'order-only', 'no-counterpart'],
    ['D', undefined, 'order-only', 'no-counterpart'],
    ['E', undefined, 'order-only', 'no-counterpart'],
    ['F', undefined, 'order-only', 'no-counterpart'],
    ['G', undefined, 'order-only', 'missing-date'],
    ['short', undefined, 'order-only', 'missing-vin'],
    [undefined, 'without', 'without-act', undefined],
    [undefined, 'bad-act', 'act-unknown', undefined],
    [undefined, 'long-vin', 'act-only', 'missing-vin'],
    [undefined, 'other-day', 'act-only', 'no-counterpart'],
    [undefined, 'unicode-boundaries', 'act-only', 'missing-vin'],
    [undefined, 'no-day', 'act-only', 'missing-date'],
  ]);
  assert.equal(result.filter((record) => record.order).length, orders.length);
  assert.equal(result.filter((record) => record.settlement).length, settlements.length);
});

test('each side must be unique for the complete key, including ambiguous settlement text', () => {
  const result = reconcile([
    order('A-1', day, VIN_A),
    order('A-2', day, VIN_A),
    order('A-other-day', later, VIN_A),
    order('B', day, VIN_B),
    order('C', day, VIN_C),
    order('D', day, VIN_D),
  ], [
    settlement('A', day, VIN_A, 1),
    settlement('A-other-day', later, VIN_A, 2),
    settlement('B-1', day, VIN_B, 3),
    settlement('B-2', day, VIN_B, 4),
    settlement('C', day, VIN_C, 5),
    settlement('C-and-D', day, `${VIN_C}\n${VIN_D}`, 6),
  ]);
  assert.deepEqual(outcomes(result), [
    ['A-1', undefined, 'order-only', 'collision'],
    ['A-2', undefined, 'order-only', 'collision'],
    ['A-other-day', 'A-other-day', 'linked', undefined],
    ['B', undefined, 'order-only', 'collision'],
    ['C', undefined, 'order-only', 'collision'],
    ['D', undefined, 'order-only', 'multiple-vins'],
    [undefined, 'A', 'act-only', 'collision'],
    [undefined, 'B-1', 'act-only', 'collision'],
    [undefined, 'B-2', 'act-only', 'collision'],
    [undefined, 'C', 'act-only', 'collision'],
    [undefined, 'C-and-D', 'act-only', 'multiple-vins'],
  ]);
});

test('working values include manual rows, exclude archive and headers, and keep cell notes separate', () => {
  const manual = row('manual', null, 'orders', { A: day, E: VIN_A });
  const snapshot = settlement('changed-after-import', day, VIN_A, '4/11');
  snapshot.original_cells = { ...snapshot.cells, C: { type: 'string', value: VIN_B } };
  const other = settlement('vin-only-in-note', day, { type: 'string', value: 'text', note: VIN_C }, 6);
  const result = reconcile([
    manual, order('archived', day, VIN_A, { archived: true }),
    order('source-header', day, VIN_A, { section: 'source_headers' }),
    order('wrong-profile-role', day, VIN_A, { metadata: { role: 'template' } }),
    order('C', day, VIN_C),
  ], [snapshot, other]);
  assert.deepEqual(outcomes(result), [
    ['manual', 'changed-after-import', 'linked', undefined],
    ['C', undefined, 'order-only', 'no-counterpart'],
    [undefined, 'vin-only-in-note', 'act-only', 'missing-vin'],
  ]);
});

test('formula errors and missing calculation contexts remain unknown while successful results are used', () => {
  const rows = [
    row('broken', 2, 'settlement', { A: day, C: VIN_A, W: { ...error, formula: '=#REF!', cached: '#REF!' } }),
    row('formula-zero', 3, 'settlement', { A: day, C: VIN_B, W: { type: 'number', value: 0, formula: '=Z3', cached: 0 }, Z: 0 }),
  ];
  const orders = source('orders', [order('A', day, VIN_A), order('B', day, VIN_B)]);
  const calculation = source('settlement', rows);
  assert.deepEqual(reconcileLedger(orders, calculation).map((record) => record.status),
    ['order-only', 'order-only', 'act-unknown', 'act-unknown']);
  calculation.calc = createLedgerCalculator({ sheets: [{ name: 'November', rows }] });
  assert.deepEqual(reconcileLedger(orders, calculation).map((record) => record.status),
    ['order-only', 'linked', 'act-unknown']);
});

test('calendar day uses the represented date and rejects invalid, ambiguous, and bare serial values', () => {
  assert.equal(reconciliationDay('2026-11-02T23:00:00-05:00'), day);
  assert.equal(reconciliationDay('2026-11-02 08:15'), day);
  assert.equal(reconciliationDay(' 2.11.2026 '), day);
  assert.equal(reconciliationDay('2024-02-29'), '2024-02-29');
  for (const invalid of ['2026-02-29', '2026-11-32', '02/11/2026', '2026-11-02T25:00', '0000-01-01', 46328]) {
    assert.equal(reconciliationDay(invalid), null);
  }
});
