import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { dashboardCatalogueTotal, dashboardMetricOrders, dashboardOrders, dashboardScopeHref, dashboardWorkRows,
  matchesOrder, mechanicDashboardOrder, mondayOf, ordersInWeek, parseDashboardScope, shiftDate } =
  await vite.ssrLoadModule('/src/dashboard-model.ts');
const { orderColumns, orderTableCsv, orderTableDefaults, sortTableRows } =
  await vite.ssrLoadModule('/src/dashboard-order-table.ts');

const visit = {
  id: 'visit', order_number: 'Н-12', vehicle: 'Ауди', version: 1, source: 'manager', status: 'published',
  manager_label: 'Пётр', due_date: '2026-11-26', vehicle_workflow: { state: 'review' },
  tasks: [
    { id: 'film', work_name: 'Тонировка', work_code: 'W19', options: { tint_percent: 30 },
      status: 'completed', participants: [{ mechanic_id: 'm', name: 'Саша', status: 'confirmed', confirmed_at: '2026-11-26T21:05:00Z' }] },
    { id: 'other', work_name: 'Бампер', status: 'cancelled', participants: [] },
  ],
};

test('calendar uses the scheduled date, deadline or custom visit date and keeps undated orders reachable', () => {
  const undated = { ...visit, id: 'undated', planned_date: '2026-02-31', due_date: null, status: 'cancelled' };
  const custom = { id: 'visit', visit_date: '2026-11-20', vehicle: 'Форд', status: 'closed' };
  const rows = dashboardOrders([undated, visit], [custom]);
  assert.deepEqual(rows.map(row => [row.key, row.dateKind, row.archived]), [
    ['custom-visit', 'visit', true], ['visit', 'due', false], ['undated', 'none', true],
  ]);
  assert.deepEqual(ordersInWeek(rows, '2026-11-23').map(row => row.key), ['visit']);
  assert.deepEqual(ordersInWeek(rows, null), rows);
  assert.equal(mondayOf('2027-01-01'), '2026-12-28');
  assert.equal(shiftDate('2024-03-01', -1), '2024-02-29');
});

test('optional table dates preserve the separate workshop days and sort missing dates last', () => {
  const first = { ...visit, id: 'first', planned_date: '2026-12-28', due_date: '2027-01-04',
    created_at: '2026-12-25T21:00:00Z', closed_at: '2026-12-28T21:00:00Z' };
  const second = { ...visit, id: 'second', planned_date: '2027-01-03', due_date: '2027-01-06',
    created_at: '2026-12-31T21:00:00Z', closed_at: '2027-01-03T21:00:00Z' };
  const custom = { id: 'custom', vehicle: 'Форд', visit_date: '2026-12-27', status: 'closed' };
  const rows = dashboardOrders([second, first], [custom]);
  const dates = ['plannedDate', 'dueDate', 'createdDate', 'closedDate'];
  for (const column of dates) {
    assert(!orderTableDefaults.main.columns.includes(column));
    assert.deepEqual(sortTableRows(rows, { column, direction: 'asc' }, orderColumns).map(row => row.id), ['first', 'second', 'custom']);
    assert.deepEqual(sortTableRows(rows, { column, direction: 'desc' }, orderColumns).map(row => row.id), ['second', 'first', 'custom']);
  }
  assert.deepEqual(orderTableCsv(rows, dates), [
    ['Плановая дата', 'Срок выполнения', 'Дата создания', 'Дата закрытия'],
    ['', '', '', ''],
    ['2026-12-28', '2027-01-04', '2026-12-26', '2026-12-29'],
    ['2027-01-03', '2027-01-06', '2027-01-01', '2027-01-04'],
  ]);
});

test('catalogue amount needs complete standard task rates, excluding cancelled tasks', () => {
  const rates = new Map([['visit', { tasks: [{ task_id: 'film', net_kopeks: 12505 }] }]]);
  const [row] = dashboardOrders([visit], [], rates);
  assert.equal(row.catalogueKopeks, 12505);
  assert.equal(row.inReview, true);
  assert.equal(row.phaseLabel, 'Выполнен');
  assert(matchesOrder(row, '30%') && matchesOrder(row, 'САША') && matchesOrder(row, 'Пётр'));
  assert(!matchesOrder(row, 'Бампер'));
  assert.equal(dashboardOrders([visit], [])[0].catalogueKopeks, null);
  assert.equal(dashboardOrders([visit], [])[0].catalogueRateMissing, false);
  rates.get('visit').tasks[0].net_kopeks = null;
  assert.equal(dashboardOrders([visit], [], rates)[0].catalogueKopeks, null);
  assert.equal(dashboardOrders([visit], [], rates)[0].catalogueRateMissing, true);
});

test('mechanic history follows the Minsk confirmation day and the mechanic route', () => {
  const row = mechanicDashboardOrder(visit, 'history', 'm');
  assert.equal(row.date, '2026-11-27');
  assert.equal(row.dateKind, 'actual');
  assert.equal(row.href, '#history/visit');
  assert.equal(row.catalogueKopeks, null);
});

test('dashboard links carry week, day and metric; valid days override mismatched weeks', () => {
  assert.equal(dashboardScopeHref('2026-11-23', 'works', '2026-11-27'), '#orders?week=2026-11-23&metric=works&day=2026-11-27');
  assert.equal(dashboardScopeHref('2026-11-23', 'review'), '#shift?week=2026-11-23');
  assert.deepEqual(parseDashboardScope('week=2027-01-01&metric=completedWorks'),
    { week: '2026-12-28', day: '', metric: 'completedWorks' });
  assert.deepEqual(parseDashboardScope('week=2026-11-23&day=2026-12-03&metric=closed'),
    { week: '2026-11-30', day: '2026-12-03', metric: 'closed' });
  assert.deepEqual(parseDashboardScope('week=2026-02-31&day=2026-2-03&metric=unknown'),
    { week: '', day: '', metric: 'orders' });
  assert.deepEqual(parseDashboardScope('week=2026-11-27&day=2026-11-31&metric=amount'),
    { week: '2026-11-23', day: '', metric: 'amount' });
});

test('metric contributions retain the same order and work eligibility as the dashboard totals', () => {
  const assisted = { ...visit.tasks[0], participants: [...visit.tasks[0].participants,
    { mechanic_id: 'helper', name: 'Маша', status: 'confirmed' }] };
  const secondWork = { id: 'body', work_name: 'Кузов', status: 'in_progress', assigned_to: 'z', assigned_name: 'Иван' };
  const active = { ...visit, id: 'active', vehicle_workflow: { state: 'active' }, tasks: [assisted, secondWork, visit.tasks[1]] };
  const waiting = { ...active, id: 'waiting', vehicle_workflow: { state: 'review' } };
  const cancelled = { ...active, id: 'cancelled', status: 'cancelled' };
  const custom = { id: 'custom', visit_date: '2026-11-23', vehicle: 'Форд', status: 'closed' };
  const rates = new Map([['active', { tasks: [{ task_id: 'film', net_kopeks: 12500 }, { task_id: 'body', net_kopeks: 0 }] }]]);
  const rows = ordersInWeek(dashboardOrders([active, waiting, cancelled], [custom], rates), '2026-11-23');
  assert.deepEqual(dashboardMetricOrders(rows, 'active').map(o => o.id), ['active']);
  assert.deepEqual(dashboardMetricOrders(rows, 'closed').map(o => o.id), ['custom']);
  assert.equal(dashboardMetricOrders(rows, 'orders').length, 4);
  const amountOrders = dashboardMetricOrders(rows, 'amount');
  assert.deepEqual(dashboardCatalogueTotal(amountOrders), { total: null, missing: 1 });
  assert.deepEqual(dashboardCatalogueTotal(amountOrders.filter(o => o.id === 'active')), { total: 12500, missing: 0 });
  const work = dashboardWorkRows(rows, 'works');
  assert.equal(work.length, 4);
  assert.deepEqual(work.find(row => row.work.id === 'body').work.people.map(person => person.name), ['Иван']);
  assert.deepEqual(dashboardWorkRows(rows, 'completedWorks').map(row => [row.work.id, row.work.people.map(person => person.name)]),
    [['film', ['Саша', 'Маша']], ['film', ['Саша', 'Маша']]]);
});

const { workshopOverview, workSummary, inWorkshop } = await vite.ssrLoadModule('/src/workshop-model.ts');

test('prep and heat count as work, not as separate lines of a customer price', () => {
  const film = { ...visit.tasks[0], work_code: 'W02', work_name: 'Бампер', options: {} };
  const stages = ['OPS_PREP', 'OPS_HEAT'].map(code => ({ ...film, id: code, work_code: code }));
  const withStages = { ...visit, tasks: [film, ...stages] };
  const rates = new Map([['visit', { tasks: [{ task_id: film.id, net_kopeks: 21000, effective_kopeks: 21000 }] }]]);
  const [row] = dashboardOrders([withStages], [], rates);
  assert.equal(row.catalogueKopeks, 21000);
  assert.deepEqual(workSummary(row), { done: 3, total: 3, remaining: [] });
  assert.equal(dashboardOrders([{ ...visit, tasks: stages }], [], rates)[0].catalogueKopeks, null);
  rates.get('visit').tasks[0].net_kopeks = 0;
  assert.equal(dashboardOrders([withStages], [], rates)[0].catalogueKopeks, 0);
  rates.get('visit').tasks[0].net_kopeks = null;
  assert.equal(dashboardOrders([withStages], [], rates)[0].catalogueRateMissing, true);
});

test('today and its journal links agree on a returned car, partial handoff and cancelled visit', () => {
  const job = { id: 'next', status: 'pending', work_name: 'Бампер' };
  const plan = { ...visit, id: 'plan', tasks: [job], vehicle_workflow: { state: 'available' } };
  const returned = { ...plan, id: 'returned', vehicle_workflow: { state: 'available', return_note: 'Проверить' } };
  const active = { ...plan, id: 'working', vehicle_workflow: { state: 'active' } };
  const handed = { ...visit, tasks: [...visit.tasks, job] };
  const cancelled = { ...plan, id: 'cancelled', status: 'cancelled' };
  const standard = [plan, returned, active, handed, cancelled];
  const rows = dashboardOrders(standard, []);
  const today = workshopOverview(rows, standard, '2026-11-26');
  assert.deepEqual(today.working.map(row => row.id), ['returned', 'working']);
  assert.deepEqual(rows.filter(inWorkshop).map(row => row.id), ['returned', 'working']);
  assert.deepEqual(today.review.map(order => order.id), ['visit']);
  assert.deepEqual(today.todayPlan.map(row => row.id), ['plan']);
  const day = today.days.find(day => day.day === '2026-11-26');
  const scope = parseDashboardScope(dashboardScopeHref(today.week, 'visits', day.day).split('?')[1]);
  const journal = dashboardMetricOrders(ordersInWeek(rows, scope.week), scope.metric).filter(row => row.date === scope.day);
  assert.deepEqual(day.orders, journal);
  assert.equal(journal.length, 4);
  assert.equal(dashboardMetricOrders(rows, 'orders').length, 5);
});

test('ALFORT comparison needs an ambiguous visit with a complete date and VIN in this source', async () => {
  const { duplicateObservations } = await vite.ssrLoadModule('/src/alfort-order-journal.ts');
  const current = { id: 'a', row_number: 4, state: 'review', issues: ['DUPLICATE_SOURCE_OBSERVATION'],
    raw: { date: '14.12.2026', vin: 'TEST0000000000001', wrapping_note: 'Первое наблюдение' } };
  const duplicate = { ...current, id: 'b', row_number: 8, raw: { ...current.raw, date: '2026-12-14', wrapping_note: 'Другое наблюдение' } };
  const rows = [duplicate, { ...current, id: 'removed', state: 'removed' }, current,
    { ...current, id: 'other', raw: { ...current.raw, date: '2026-12-15' } },
    { ...current, id: 'same-position', raw: { ...current.raw, vin: 'TEST0000000000002' } }];
  assert.deepEqual(duplicateObservations(current, { rows }), [duplicate]);
  assert.deepEqual(duplicateObservations({ ...current, issues: [] }, { rows }), []);
  const invalid = { ...current, raw: { ...current.raw, vin: 'unknown' } };
  assert.deepEqual(duplicateObservations(invalid, { rows: [{ ...invalid, id: 'loose' }] }), []);
});

test('owner crews combine actual task and stage participation by mechanic identity', () => {
  const planned = { id: 'm', name: 'Назначен', mechanic_id: 'm', status: 'assigned' };
  const working = { name: 'Работает', mechanic_id: 'same', status: 'working' };
  const prepared = { name: 'Подготовил', mechanic_id: 'prep', status: 'confirmed' };
  const wrapping = { id: 'wrapping', work_name: 'Капот', work_code: 'W01', status: 'pending',
    participants: [planned], stages: { prep: { participants: [prepared] }, heat: { participants: [prepared] } } };
  const tasks = [wrapping, { ...wrapping, id: 'active', participants: [working] },
    { ...wrapping, id: 'cancelled', status: 'cancelled', participants: [{ ...working, mechanic_id: 'cancelled' }] }];
  const active = { ...visit, vehicle_workflow: { state: 'available' }, tasks };
  const [row] = dashboardOrders([active], []);
  assert.deepEqual(row.performers.map(({ id }) => id), ['prep', 'same']);
  assert.equal(row.tone, 'active');
  assert.equal(workSummary(row).total, 2);
  assert.deepEqual(dashboardOrders([{ ...active, status: 'closed' }], [])[0].performers, row.performers);
  const [assignedOnly] = dashboardOrders([{ ...active, tasks: [{ ...wrapping, stages: undefined }] }], []);
  assert.deepEqual(assignedOnly.performers, []);
  assert.deepEqual(assignedOnly.people.map(({ id }) => id), ['m']);
});

test('journal requires a verified full VIN and visit date for the mirror order ID', async () => {
  const { alfortJournalOrders } = await vite.ssrLoadModule('/src/alfort-order-journal.ts');
  const first = { ...visit, id: 'first', vin: 'TEST0000000000064', planned_date: '2026-12-22' };
  const repeat = { ...first, id: 'repeat', planned_date: '2026-12-23' };
  const sameTail = { ...first, id: 'same-tail', vin: 'TEST0000001000064' };
  const orders = dashboardOrders([first, repeat, sameTail], []);
  const row = { id: 'row', order_id: first.id, row_number: 4, state: 'planned', issues: [],
    raw: { date: '22.12.2026', vin: 'TEST‑ 0000000000064', vehicle: 'Тест', location: 'Альфорт', completion: false } };
  const mirror = { cutover_active: true, rows: [row] };
  const visible = alfortJournalOrders(orders, mirror);
  assert.equal(visible.length, 3);
  assert.equal(visible[0].href, '#orders/first');
  assert.equal(visible[0].location, 'Альфорт');
  assert.equal(visible[0].sheetCompletion, 'Не отмечено');
  assert.equal(visible[1].sheetCompletion, '');
  assert.equal(visible[2].sheetCompletion, '');
  const stale = alfortJournalOrders(orders, { ...mirror, rows: [{ ...row, order_id: repeat.id }] });
  assert.equal(stale.length, 4);
  assert.equal(stale[0].href, '');
  assert.equal(stale[0].openSheetCard, true);
  assert.equal(stale[3].href, '#orders/repeat');
  assert.equal(orders.filter(order => matchesOrder(order, '0064')).length, 3);
  assert.equal(orders.filter(order => matchesOrder(order, first.vin)).length, 2);
});
