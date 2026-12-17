import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { asWorkDraft, customOrderDraft, customOrderIssue, ensureWorkSteps } =
  await vite.ssrLoadModule('/src/custom-order-model.ts');

const roster = [{ id: 'm', name: 'Сергей' }];
const work = { id: 'job', kind: 'work', name: 'Полировка', wrapping: false, payments: [
  { mechanic_id: 'm', name: 'Сергей К.', kopeks: 1001 },
] };
const fields = { vehicle: 'Vehicle', visitDate: '2026-12-01', services: '', status: 'open', customer: '150', priceMode: 'manual',
  separatePayments: [{ key: 'p', name: 'Подрядчик', amount: '50' }],
  allocations: [{ key: 'a', name: 'Расход', amount: '12,34' }], rows: asWorkDraft([work]) };
const draft = (changes = {}, saved = null) => customOrderDraft({ ...fields, ...changes }, roster, saved);

test('a custom order deducts independent payments, work accruals and allocations once each', () => {
  const { order, balance } = draft();
  assert.equal(balance, 7765);
  assert.deepEqual(order.works, [{ ...work, price_kopeks: null }]);
  assert.deepEqual(order.payments, [{ name: 'Подрядчик', kopeks: 5000 }]);
  assert.deepEqual(order.allocations, [{ name: 'Расход', kopeks: 1234 }]);
  assert.equal(draft({ customer: '150,00' }, order).dirty, false);
  assert.equal(draft({ customer: '150,01' }, order).dirty, true);
  assert.equal(draft({ customer: '0' }).balance, -7235);
});

test('either the recorded name or the current name blocks double counting the same mechanic', () => {
  for (const name of ['  СЕРГЕЙ К. ', 'сергей']) {
    const result = draft({ separatePayments: [{ name, amount: '1' }] });
    assert.equal(result.balance, null);
    assert.match(customOrderIssue(result, 'open').message, /и в начислениях, и в отдельных выплатах/);
  }
});

test('blank price, invalid price and zero accrual stay distinct when closing', () => {
  const blank = draft({ customer: '' });
  assert.equal(blank.balance, null);
  assert.equal(customOrderIssue(blank, 'closed'), null);
  const invalid = draft({ customer: '0,001' }, blank.order);
  assert.equal(invalid.dirty, true);
  assert.equal(customOrderIssue(invalid, 'closed').section, 'prices');
  const unassigned = draft({ rows: [{ ...fields.rows[0], payments: [] }] });
  assert.equal(customOrderIssue(unassigned, 'open'), null);
  assert.equal(customOrderIssue(unassigned, 'closed').section, 'payroll');
  const zero = draft({ rows: asWorkDraft([{ ...work, payments: [{ ...work.payments[0], kopeks: 0 }] }]) });
  assert.equal(customOrderIssue(zero, 'closed'), null);
  assert.equal(zero.balance, 8766);
});

test('wrapping steps appear once and removing wrapping keeps a step with an existing accrual', () => {
  const steps = ensureWorkSteps([], 'Оклейка');
  assert.deepEqual(steps.map(step => step.kind), ['preparation', 'heat']);
  assert.deepEqual(ensureWorkSteps(steps, 'Оклейка'), steps);
  const withPay = [{ ...steps[0], payments: fields.rows[0].payments }, steps[1]];
  assert.deepEqual(ensureWorkSteps(withPay, 'без оклейки'), [withPay[0]]);
  const reserved = draft({ rows: [{ ...fields.rows[0], name: 'Подготовка' }] });
  assert.equal(customOrderIssue(reserved, 'open').section, 'details');
});

test('automatic client total follows named work prices, including zero, and excludes wrapping stages', () => {
  const second = { ...work, id: 'second', name: 'Молдинги', wrapping: true, payments: [] };
  const rows = ensureWorkSteps(asWorkDraft([{ ...work, price_kopeks: 15001 }, { ...second, price_kopeks: 0 }]), '');
  const automatic = (rows, saved = null) => draft({ priceMode: 'works', rows }, saved);
  const { order, balance } = automatic(rows);
  assert.equal(order.customer_kopeks, 15001);
  assert.equal(balance, 7766);
  assert.equal(order.works[1].price_kopeks, 0);
  assert.equal(order.works[2].price_kopeks, undefined);
  assert.equal(automatic(asWorkDraft(order.works), order).dirty, false);
  const cleared = automatic([{ ...rows[0], price: '' }, ...rows.slice(1)], order);
  assert.equal(cleared.order.customer_kopeks, null);
  assert.equal(cleared.order.works[0].price_kopeks, null);
  assert.equal(cleared.balance, null);
  assert.equal(cleared.dirty, true);
  assert.equal(customOrderIssue(cleared, 'open'), null);
  assert.equal(automatic(rows.slice(1)).order.customer_kopeks, 0);
  assert.equal(automatic(rows.slice(2)).order.customer_kopeks, null);
  const pending = automatic([...rows, { ...rows[0], id: 'third', name: '', price: '2' }]);
  assert.equal(pending.order.customer_kopeks, null);
  assert.equal(customOrderIssue(pending, 'open').section, 'details');
  const priced = automatic([{ ...rows[0], price: '0,01' }, { ...rows[1], price: '0.02' }]);
  assert.equal(priced.order.customer_kopeks, 3);
});

test('manual agreed totals are independent of line prices and old zero totals stay intact', () => {
  const rows = asWorkDraft([{ ...work, price_kopeks: 15000 }]);
  const { order } = draft({ rows, customer: '0' });
  assert.equal(order.customer_kopeks, 0);
  assert.equal(order.works[0].price_kopeks, 15000);
  assert.equal(draft({ rows, customer: '0' }, { ...order, customer_price_mode: undefined }).dirty, false);
  const automatic = draft({ rows, customer: '0', priceMode: 'works' }, order);
  assert.equal(automatic.order.customer_kopeks, 15000);
  assert.equal(automatic.dirty, true);
});

test('work prices validate exact decimals and the combined amount', () => {
  const rows = asWorkDraft([{ ...work, price_kopeks: 999_999_999_999 }, { ...work, id: 'second', price_kopeks: 1 }]);
  assert.match(customOrderIssue(draft({ rows }), 'open').message, /превышает/);
  for (const price of ['-1', '1,001', '10000000000', 'foo']) {
    const invalid = draft({ rows: [{ ...rows[0], price }], priceMode: 'works' });
    assert.equal(invalid.order.customer_kopeks, null);
    assert.match(customOrderIssue(invalid, 'open').message, /Введите цену/);
  }
});
