import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { matchReceipt } = await vite.ssrLoadModule('/src/alfort-receipt-model.ts');
const first = { order_id: 'a', amount_kopeks: 100, version: 2, status: 'unpaid', channel: 'bank_byn' };
const second = { order_id: 'b', amount_kopeks: 23, version: 0, status: 'unknown', channel: 'unknown' };
const rows = [first, second];
const selected = {
  a: { order_id: 'a', amount_kopeks: 100, expected_version: 2 },
  b: { order_id: 'b', amount_kopeks: 23, expected_version: 0 },
};
const today = '2026-01-04';

test('one bank receipt matches two distinct issued acts and sends their original amounts and versions', () => {
  const result = matchReceipt(rows, selected, today, '1,23', today);
  assert.equal(result.totalKopeks, 123n);
  assert.equal(result.differenceKopeks, 0n);
  assert.deepEqual(JSON.parse(JSON.stringify(result.payment)), {
    p_received_on: today, p_amount_kopeks: 123, p_lines: Object.values(selected), p_confirm_alfort: true,
  });
  assert.equal(second.status, 'unknown');
});

test('changing the amount, version, status or channel, or withdrawing a selected act requires a new selection', () => {
  for (const patch of [{ amount_kopeks: 24 }, { version: 1 }, { status: 'paid' }, { channel: 'cash' }, null]) {
    const updated = patch ? [first, { ...second, ...patch }] : [first];
    const result = matchReceipt(updated, selected, today, '1.23', today);
    assert.equal(result.changed, true);
    assert.equal(result.payment, null);
    assert.equal(result.totalKopeks, 123n);
  }
});

test('an exact positive amount and a date up to the supplied Minsk business day are required', () => {
  for (const [amount, date] of [['1.22', today], ['1.24', today], ['0', today], ['', today], ['1.23', ''],
    ['1.23', '2026-01-05'], ['1.230', today]]) {
    assert.equal(matchReceipt(rows, selected, date, amount, today).payment, null);
  }
  assert.equal(matchReceipt(rows, selected, today, '1.22', today).differenceKopeks, -1n);
  assert.equal(matchReceipt(rows, selected, today, '', today).differenceKopeks, null);
});
