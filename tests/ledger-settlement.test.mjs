import test from 'node:test';
import assert from 'node:assert/strict';
import { hasSettlementExpression, parseSettlementAmount, settlementAmounts, sumSettlementAmounts } from '../src/ledger-settlement.js';
import {
  ledgerHeaders, ledgerIssues, settlementActStatus, settlementCellNote, settlementMoneyLabel,
  settlementResultLabel, settlementSourceValue,
} from '../src/ledger-shared.js';

const number = (value) => ({ type: 'number', value });

test('legacy order references are excluded from displayed notes without changing the saved note', () => {
  const note = 'Из книги\nЗаказ G-000034\nКапот · Акт 14/12';
  const row = { cells: { C: { note } }, original_cells: { C: { note } } };
  assert.equal(settlementCellNote(row, 'C'), 'Из книги\nКапот · Акт 14/12');
  assert.equal(settlementCellNote(row, 'C', true), 'Из книги\nКапот · Акт 14/12');
  assert.equal(row.cells.C.note, note);
  assert.equal(row.original_cells.C.note, note);
});

test('settlements retain additive input text alongside the numeric total', () => {
  assert.deepEqual(parseSettlementAmount(' = 70,25 + 15.25 - .5 ', true), {
    value: 85,
    expression: '= 70,25 + 15.25 - .5',
  });
  assert.deepEqual(parseSettlementAmount('0', true), { value: 0 });
  assert.deepEqual(parseSettlementAmount('0.1 + 0.2', true), { value: 0.3, expression: '0.1 + 0.2' });
  assert.deepEqual(parseSettlementAmount('-20,50', false), { value: -20.5 });
  assert.deepEqual(parseSettlementAmount(' ', true), { value: null });
  for (const invalid of ['=A1+B1', '4*3', '5 +', '10++5', '1 000', '0x42', '1000000000000001']) {
    assert.throws(() => parseSettlementAmount(invalid, true), invalid);
  }
  assert.throws(() => parseSettlementAmount('10+15', false));
  assert.equal(hasSettlementExpression('B'), true);
  assert.equal(hasSettlementExpression('R'), true);
  assert.equal(hasSettlementExpression('Y'), true);
  assert.equal(hasSettlementExpression('X'), false);
});

test('settlements apply each 5% separately and subtract every F:R amount without altering inputs', () => {
  const cells = { B: number(123.25), I: number(25), G: number(70), F: number(40), R: number(-3), X: number(900), Y: number(1200), Z: number(300) };
  const result = settlementAmounts(cells);
  assert.ok(Math.abs(result.S - 6.1625) < 1e-12);
  assert.equal(result.T, result.S);
  assert.ok(Math.abs(result.U - (-21.075)) < 1e-12);
  assert.deepEqual(Object.keys(cells), ['B', 'I', 'G', 'F', 'R', 'X', 'Y', 'Z']);
  assert.deepEqual(settlementAmounts({ F: number(5) }), { S: 0, T: 0, U: -5 });
});

test('manual currency rounds at display time and imported formatting remains exact', () => {
  const amounts = settlementAmounts({ B: number(0.1) });
  const midpoint = settlementAmounts({ B: number(0.5), F: number(0.445) });
  const negative = settlementAmounts({ B: number(0.5), F: number(0.455) });
  const manual = { source_row: null, cells: { S: number(amounts.S), U: number(negative.U), D: number(1.2345), Z: number(2.345) } };
  const result = value => ({ value, status: 'ok' });
  assert.equal(settlementResultLabel(manual, 'S', result(amounts.S)), '0,01');
  assert.equal(settlementResultLabel(manual, 'U', result(midpoint.U)), '0,01');
  assert.equal(settlementResultLabel(manual, 'U', result(negative.U)), '-0,01');
  assert.equal(settlementResultLabel(manual, 'D', result(1.2345)), '1,2345');
  assert.equal(settlementResultLabel(manual, 'Z', result(2.345)), '2,35');
  assert.equal(settlementMoneyLabel(10), '10,00');
  assert.equal(settlementMoneyLabel(null), '—');
  assert.equal(settlementMoneyLabel(sumSettlementAmounts([0.445, 0.025, 0.025, -0.50])), '-0,01');
  assert.equal(manual.cells.S.value, 0.005);
  assert.equal(midpoint.U, 0.005);
  assert.equal(negative.U, -0.005);

  const source = { source_row: 4, cells: { W: number(4), U: number(43.1234) },
    original_cells: { W: number(4), U: number(43.1234) }, metadata: { cell_sources: {
      W: { formatted_value: '004/11' }, U: { formatted_value: '43,1234 р.' },
    } } };
  assert.equal(settlementResultLabel(source, 'W', result(4)), '004/11');
  assert.equal(settlementResultLabel(source, 'W', result(123456)), '123456');
  assert.equal(settlementResultLabel(source, 'U', result(43.1234)), '43,1234 р.');
  assert.equal(settlementResultLabel(source, 'U', result(44.12345)), '44,12345');
});

test('settlement metadata offers sparse fields and preserves source display and original note', () => {
  const sheet = { metadata: { profile: 'settlement', sections: [{ id: 'settlement', headers: [
    { column: 'H', label: 'Synthetic staff member' }, { column: 'I', label: ' ' },
  ] }] } };
  const cells = { C: { type: 'string', value: 'Synthetic work', note: '' }, V: { value: 'Synthetic payer' } };
  const row = { section: 'settlement', cells, original_cells: { C: { value: 'Synthetic work' } },
    metadata: { cell_sources: { C: { note: 'First line\nSecond line' }, W: { formatted_value: '004/11' } } } };
  const headers = ledgerHeaders(sheet, 'settlement', [row]);
  assert.equal(headers.length, 26);
  assert.equal(headers.find(({ column }) => column === 'H').label, 'Synthetic staff member');
  assert.equal(headers.find(({ column }) => column === 'I').label, 'Без заголовка');
  assert.equal(headers.find(({ column }) => column === 'W').type, 'string');
  assert.deepEqual(ledgerIssues(sheet, row, headers, null), []);
  assert.equal(settlementActStatus(row), 'owner');
  assert.equal(settlementActStatus({ cells: { W: number(0) } }), 'act');
  assert.equal(settlementActStatus({ cells: { W: { type: 'error' } } }), 'unknown');
  assert.equal(settlementActStatus({ cells: {}, metadata: { cell_sources: { W: { formula_attributes: {} } } } },
    { value: null, status: 'blank' }), 'unknown');
  assert.equal(settlementActStatus(row, { value: '004/11', status: 'ok' }), 'act');
  assert.equal(settlementSourceValue(row, 'W'), '004/11');
  assert.equal(settlementCellNote(row, 'C'), undefined);
  assert.equal(settlementCellNote(row, 'C', true), 'First line\nSecond line');
});
