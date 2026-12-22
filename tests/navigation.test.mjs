import assert from 'node:assert/strict';
import test from 'node:test';
import { getSections, isOwnerOrderDetail, ownerReportTools, resolveRoute } from '../src/navigation.js';

test('old mechanic links keep the selected visit or task and filters on the unified board', () => {
  const current = resolveRoute('mechanic', '#my-work/visit-1?day=2026-12-14');
  assert.equal(current.id, 'my-work');
  assert.equal(current.record, 'visit-1');
  assert.equal(current.query, 'day=2026-12-14');
  for (const old of ['shift', 'assigned', 'manager-orders']) {
    assert.deepEqual(resolveRoute('mechanic', '#' + old + '/visit-1?day=2026-12-14'), current);
  }
});

test('a saved owner review link opens the order dialog and leaves creation routes full-page', () => {
  const route = resolveRoute('admin', '#shift/visit-1/review');
  assert.deepEqual(route, resolveRoute('admin', '#orders/visit-1/review'));
  assert.equal(route.view, 'review');
  assert.equal(isOwnerOrderDetail(route.id, route.record), true);
  for (const record of ['new', 'custom-new', 'tools', 'attention']) {
    const target = resolveRoute('admin', '#orders/' + record);
    assert.equal(isOwnerOrderDetail(target.id, target.record), false);
  }
});

test('the mechanic statement stays personal and owner tools cannot be opened by a mechanic', () => {
  const statement = resolveRoute('mechanic', '#my-pay');
  assert.equal(statement.id, 'my-pay');
  assert.equal(statement.section.id, 'my-pay');
  assert.equal(statement.section.label, 'Мои выплаты');
  assert.notEqual(resolveRoute('admin', '#my-pay').id, 'my-pay');
  for (const tool of ownerReportTools) {
    assert.equal(resolveRoute('mechanic', tool.href).id, 'my-work');
  }
  assert.deepEqual(getSections('unknown'), []);
});

test('today is the owner entry and previous calendar, queue and finance URLs remain addressable', () => {
  assert.equal(resolveRoute('admin').id, 'today');
  for (const id of ['home', 'shift', 'orders', 'reports', 'cash-flow', 'act-payments', 'sheets', 'mechanics']) {
    assert.equal(resolveRoute('admin', '#' + id).id, id);
    assert.equal(resolveRoute('mechanic', '#' + id).id, 'my-work');
  }
});

test('calendar detail routes encode the selected week and exact visit only for mechanics', () => {
  assert.deepEqual(getSections('mechanic').map(({ id, label }) => [id, label]), [
    ['my-work', 'Мои работы'], ['calendar', 'Календарь'], ['history', 'История'], ['my-pay', 'Мои выплаты'],
  ]);
  assert.equal(resolveRoute('mechanic', '#calendar/old-record').record, undefined);
  const work = resolveRoute('mechanic', '#calendar/2026-12-28/order-1');
  assert.equal(work.view, '2026-12-28');
  assert.equal(work.id, 'calendar');
  assert.equal(work.record, 'order-1');
  for (const bad of ['custom/visit-1', '2026-12-28/visit-1/tasks', '2026-12-28/', '/visit-1']) {
    assert.equal(resolveRoute('mechanic', '#calendar/' + bad).record, undefined);
  }
  assert.equal(resolveRoute('admin', '#calendar/2026-12-28/order-1').record, undefined);
  assert.equal(resolveRoute('admin', '#calendar').id, 'today');
});
