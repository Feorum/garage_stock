import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { asWorkDraft, customOrderDraft, customOrderIssue, ensureWorkSteps } =
  await vite.ssrLoadModule('/src/custom-order-model.ts');

const roster = [{ id: 'm', name: 'Сергей' }];
const work = { id: 'job', kind: 'work', name: 'Полировка', wrapping: false, payments: [
  { mechanic_id: 'm', name: 'Сергей К.', kopeks: 1001 },
] };
const fields = { vehicle: 'Vehicle', visitDate: '2026-12-01', services: '', status: 'open', customer: '150',
  separatePayments: [{ key: 'p', name: 'Подрядчик', amount: '50' }],
  allocations: [{ key: 'a', name: 'Расход', amount: '12,34' }], rows: asWorkDraft([work]) };
const draft = (changes = {}, saved = null) => customOrderDraft({ ...fields, ...changes }, roster, saved);

test('a custom order deducts independent payments, work accruals and allocations once each', () => {
  const { order, balance } = draft();
  assert.equal(balance, 7765);
  assert.deepEqual(order.works, [work]);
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
  const unassigned = draft({ rows: [{ ...work, payments: [] }] });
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
