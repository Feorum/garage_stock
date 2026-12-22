import assert from 'node:assert/strict';
import test from 'node:test';
import { personalPaymentStatus, statementByVisit, statementMonth } from '../src/my-earnings-model.ts';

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

test('closing month and payment month are independent and an unknown legacy date stays available', () => {
  const unknown = { ...visit, order_id: 'unknown', closed_on: '2026-01-03', accrued_kopeks: null };
  const entries = statementByVisit({
    accruals: [
      { ...visit, closed_on: '2025-12-30', accrued_kopeks: 8650 },
      { ...visit, order_id: 'legacy', accrued_kopeks: 4500 }, unknown,
    ],
    payouts: [{ ...payout, amount_kopeks: 3000 }, { ...payout, paid_on: '2026-01-05', amount_kopeks: 2000 }],
    unpaid: [{ ...unknown, marked_on: '2026-01-01' }],
  });
  const december = statementMonth(entries, '2025-12');
  assert.equal(december.accruedKopeks, 8650);
  assert.equal(december.receivedKopeks, null);
  assert.equal(december.orders[0].paidKopeks, 5000);
  assert.equal(december.orders[0].balanceKopeks, 3650);
  assert.equal(personalPaymentStatus(december.orders[0]).text, 'Частично');
  assert.equal(december.undated[0].orderId, 'legacy');
  const january = statementMonth(entries, '2026-01');
  assert.equal(january.accruedKopeks, null);
  assert.equal(january.receivedKopeks, 5000);
  assert.equal(january.payouts.length, 2);
  assert.equal(january.payouts[0].payout.paid_on, '2026-01-05');
  assert.equal(personalPaymentStatus(january.orders[0]).text, 'Выплата ожидается');
});
