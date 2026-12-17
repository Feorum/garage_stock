import assert from 'node:assert/strict';
import test from 'node:test';
import { statementByVisit } from '../src/my-earnings-model.ts';

const visit = { order_id: 'visit', custom: false, vehicle: 'Автомобиль' };
const payout = { ...visit, paid_on: '2026-01-03', amount_kopeks: 5000 };
const mark = { ...visit, marked_on: '2025-12-29' };

test('one visit keeps all dated payouts in statement order and counts no money for a pending mark', () => {
  const payouts = [{ ...payout, paid_on: '2026-01-04', amount_kopeks: 2347 }, payout];
  const [entry] = statementByVisit({
    accruals: [{ ...visit, accrued_kopeks: 12346 }], payouts, unpaid: [mark],
  });
  assert.deepEqual(entry.payouts, payouts);
  assert.equal(entry.paidKopeks, 7347);
  assert.equal(entry.balanceKopeks, 4999);
});

test('a standard and custom visit with the same ID stay separate even after a vehicle rename', () => {
  const [standard, custom] = statementByVisit({
    accruals: [{ ...visit, custom: true, vehicle: 'Бус', accrued_kopeks: 0 },
      { ...visit, accrued_kopeks: 5000 }],
    payouts: [{ ...payout, vehicle: 'Прежнее название' }, { ...payout, custom: true, amount_kopeks: 1 }],
    unpaid: [],
  });
  assert.equal(standard.vehicle, visit.vehicle);
  assert.notEqual(standard.key, custom.key);
  assert.equal(standard.balanceKopeks, 0);
  assert.equal(custom.balanceKopeks, -1);
});

test('a payout without a known accrual has no balance, including when the accrual is absent', () => {
  for (const accruals of [[], [{ ...visit, accrued_kopeks: null }]]) {
    const [entry] = statementByVisit({ accruals, payouts: [payout], unpaid: [] });
    assert.equal(entry.accruedKopeks, null);
    assert.equal(entry.paidKopeks, 5000);
    assert.equal(entry.balanceKopeks, null);
  }
});

test('an unmarked visit and a pending mark alone do not imply a zero payment', () => {
  const [unmarked, pending] = statementByVisit({
    accruals: [{ ...visit, accrued_kopeks: 12346 }], payouts: [],
    unpaid: [{ ...mark, order_id: 'zzz' }],
  });
  assert.equal(unmarked.markedOn, undefined);
  assert.equal(pending.markedOn, mark.marked_on);
  for (const entry of [unmarked, pending]) {
    assert.equal(entry.paidKopeks, null);
    assert.equal(entry.balanceKopeks, null);
  }
});
