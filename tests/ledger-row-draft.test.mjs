import assert from 'node:assert/strict';
import test from 'node:test';
import { applyLedgerEdits, ledgerColumn } from '../src/ledger-row-draft.ts';

const headers = [
  { column: 'A', label: 'Дата' }, { column: 'B', label: 'Цена' },
  { column: 'C', label: 'Описание' }, { column: 'D', label: 'Расчёт' },
  { column: 'E', label: 'Отмечено', type: 'boolean' },
];
const formula = { type: 'number', value: 50, formula: '=B2/2', cached: 50, format: '0.00' };
const error = { type: 'error', value: '#REF!', formula: null, cached: null, format: '' };
const base = { cells: { B: error, D: formula, Z: { type: 'string', value: 'Сохранить' } } };
const edit = (text, override = false) => ({ text, override });

test('only edited columns replace the reviewed values, including after a conflict', () => {
  const latest = { cells: { ...base.cells, B: { ...error, type: 'number', value: 144 } } };
  const edits = { C: edit('  Ввод  '), X: edit('unknown column') };
  const { cells } = applyLedgerEdits(latest, headers, [], edits);
  assert.equal(cells.B.value, 144);
  assert.equal(cells.C.value, '  Ввод  ');
  assert.deepEqual(cells.D, formula);
  assert.deepEqual(cells.Z, base.cells.Z);
  assert.equal(Object.hasOwn(cells, 'X'), false);
  assert.equal(Object.hasOwn(latest.cells, 'C'), false);
});

test('manual zero keeps the formula and cached source, and disabling override ignores the draft number', () => {
  const first = applyLedgerEdits(base, headers, [], { D: edit('0', true) });
  assert.deepEqual(first.cells.D, { ...formula, value: 0, override: true });
  assert.deepEqual(first.cells.B, error);
  const reset = applyLedgerEdits(first, headers, [], { D: edit('9999') });
  assert.deepEqual(reset.cells.D, { ...first.cells.D, override: false });
  assert.deepEqual(base.cells.D, formula);
});

test('a new row can borrow a format but never another row’s formula, input or cached value', () => {
  assert.equal(ledgerColumn(headers[0], null, []).type, 'date');
  const result = applyLedgerEdits(null, headers, [base], { A: edit(' '), D: edit('1.25'), E: edit('false') });
  assert.deepEqual(result.cells.D, { type: 'number', value: 1.25, formula: null, cached: null, format: '0.00' });
  assert.equal(result.cells.E.value, false);
  assert.equal(Object.hasOwn(result.cells, 'A'), false);
  assert.match(applyLedgerEdits(null, headers, [], { B: edit(' ') }).error, /хотя бы одно/);
});

test('a literal spreadsheet error requires a finite replacement and clearing an existing value records null', () => {
  assert.match(applyLedgerEdits(base, headers, [], { B: edit('NaN') }).error, /числовые/);
  const replacement = applyLedgerEdits(base, headers, [], { B: edit('0') }).cells.B;
  assert.deepEqual(replacement, { ...error, type: 'number', value: 0 });
  const clear = applyLedgerEdits(base, headers, [], { B: edit('') });
  assert.equal(clear.cells.B.value, null);
});

test('only manual settlement cells accept additive expressions and preserve explicitly entered zero', () => {
  const amounts = [{ column: 'B', label: 'Цена', type: 'number' }];
  const draft = { B: edit('=12,34 + 7,66') };
  assert.ok(applyLedgerEdits(null, amounts, [], draft).error);
  const manual = applyLedgerEdits(null, amounts, [], draft, true);
  assert.equal(manual.cells.B.expression, draft.B.text);
  assert.equal(manual.cells.B.value, 20);
  const original = { source_row: null, cells: manual.cells };
  const changed = applyLedgerEdits(original, amounts, [], { B: edit('0') }, true);
  assert.equal(changed.cells.B.value, 0);
  assert.ok(!('expression' in changed.cells.B));
  assert.equal(original.cells.B.expression, draft.B.text);
  assert.ok(applyLedgerEdits({ ...base, source_row: 2 }, amounts, [], draft, true).error);
});

test('settlement imports preserve literal source types, formatted act numbers and formula history', () => {
  const fields = [
    { column: 'B', label: 'Цена', type: 'number' },
    { column: 'W', label: 'Номер акта', type: 'string' },
    { column: 'U', label: 'Доход', type: 'number' },
  ];
  const imported = { source_row: 4, cells: {
    B: { type: 'string', value: 'Сверить' }, W: { type: 'number', value: 7 }, U: formula,
  } };
  const { cells } = applyLedgerEdits(imported, fields, [], { B: edit('Сверено'), W: edit('0008/12') }, true);
  assert.deepEqual(cells.B, { type: 'string', value: 'Сверено' });
  assert.deepEqual(cells.W, { type: 'string', value: '0008/12' });
  assert.deepEqual(cells.U, formula);
  assert.equal(imported.cells.W.value, 7);
});
