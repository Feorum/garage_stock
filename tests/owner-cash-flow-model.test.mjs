import assert from 'node:assert/strict';
import test from 'node:test';
import { cashFlowForMonth, payoutRecipients } from '../src/owner-cash-flow-model.ts';

const payout = { id: 'one', moved_on: '2026-01-03', kind: 'mechanic', amount_kopeks: 5000, voided_at: null };
const receipt = { id: 'one', received_on: '2026-01-03', amount_kopeks: 6000, cancelled: false,
  lines: [{ amount_kopeks: 4000 }, { amount_kopeks: 2000 }] };

test('one receipt for two acts counts once in the month received, after same-day manual rows', () => {
  const month = cashFlowForMonth('2026-01', [
    payout, { ...payout, id: 'cash', kind: 'customer_cash', amount_kopeks: 125, moved_on: '2026-01-05' },
  ], [receipt, { ...receipt, id: 'prior', received_on: '2025-12-31' }]);
  assert.deepEqual(month.rows.map(row => row.key), ['manual:cash', 'manual:one', 'bank:one']);
  assert.equal(month.inflowKopeks, 6125n);
  assert.equal(month.outflowKopeks, 5000n);
  assert.equal(month.netKopeks, 1125n);
});

test('cancelled receipts, voided movements and pending marks stay in history without moving money', () => {
  const month = cashFlowForMonth('2026-01', [
    { ...payout, voided_at: '2026-01-04T10:00:00Z' },
    { ...payout, id: 'pending', kind: 'mechanic_unpaid', amount_kopeks: 0 },
    { ...payout, id: 'contractor', kind: 'contractor', amount_kopeks: 1500 },
    { ...payout, id: 'materials', kind: 'materials', amount_kopeks: 1 },
  ], [{ ...receipt, cancelled: true }]);
  assert.equal(month.rows.length, 5);
  assert.equal(month.inflowKopeks, 0n);
  assert.equal(month.outflowKopeks, 1501n);
  assert.equal(month.netKopeks, -1501n);
});

test('monthly kopek totals stay exact beyond the safe integer range of an individual receipt', () => {
  const month = cashFlowForMonth('2026-01', [payout], [
    { ...receipt, amount_kopeks: Number.MAX_SAFE_INTEGER }, { ...receipt, id: 'two' },
  ]);
  assert.equal(month.netKopeks, BigInt(Number.MAX_SAFE_INTEGER) + 1000n);
});

test('payout recipients keep account order and ignore inactive namesakes', () => {
  const accounts = [
    { id: 'b', name: 'Борис', active: true, email: 'b@example.invalid' },
    { id: 'old', name: 'Борис', active: false },
    { id: 'a', name: 'Анна', active: true },
  ];
  assert.deepEqual(payoutRecipients(accounts), [{ id: 'b', label: 'Борис' }, { id: 'a', label: 'Анна' }]);
  assert.deepEqual(payoutRecipients([accounts[1]]), []);
});

test('active namesakes use different labels and retain their full recipient IDs', () => {
  const id = 'abcd1234-0000-4000-8000-000000000003';
  assert.deepEqual(payoutRecipients([
    { id: 'a', name: 'Анна', active: true, email: 'anna@example.invalid' },
    { id, name: 'Анна', active: true, email: null },
  ]), [
    { id: 'a', label: 'Анна · anna@example.invalid' },
    { id, label: 'Анна · abcd1234' },
  ]);
});
