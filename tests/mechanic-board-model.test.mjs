import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const [
  { activeVisits, boardWork, handoffChecklist, matchesSavedHandoff, stageControl },
  { matchesVisit, matchingWork, historyOrderDate },
  { alfortCompletion },
] = await Promise.all([
  vite.ssrLoadModule('/src/mechanic-board-model.ts'),
  vite.ssrLoadModule('/src/shift-model.ts'),
  vite.ssrLoadModule('/src/alfort-source.ts'),
]);

const mechanic = { id: 'me', name: 'Иван' };
const task = { id: 'job', work_name: 'Капот', status: 'pending', can_check_work: true, participants: [] };
const order = { id: 'visit', source: 'manager', status: 'published', tasks: [task],
  vehicle_workflow: { state: 'available', has_unfinished_work: true, can_submit: false } };
const checking = { job: { status: 'pending', change: { orderId: 'visit', taskId: 'job', action: 'check' } } };

test('only private orders keep the server warning while the last visible check is pending', () => {
  for (const source of ['manager', 'owner']) {
    const work = boardWork({ ...order, source }, mechanic, checking, false);
    assert.equal(work.ownConfirmation, true);
    assert.equal(work.completed, 1);
    assert.equal(work.total, 1);
    assert.equal(work.canSubmit, true);
    assert.equal(work.partial, source === 'owner');
  }
  assert.equal(task.status, 'pending');
  assert.deepEqual(task.participants, []);
});

test('removing my check leaves another contribution intact and does not authorize my handoff', () => {
  const peer = { mechanic_id: 'peer', status: 'confirmed' };
  const completed = { ...task, status: 'completed', can_uncheck_work: true,
    participants: [peer, { mechanic_id: 'me', status: 'confirmed' }] };
  const undo = { job: { status: 'pending', change: { orderId: 'visit', taskId: 'job', action: 'uncheck' } } };
  const work = boardWork({ ...order, tasks: [completed] }, mechanic, undo, false);
  assert.deepEqual(work.tasks[0].participants, [peer]);
  assert.equal(work.ownConfirmation, false);
  assert.equal(work.completed, 1);
  assert.equal(work.canSubmit, false);
  assert.equal(completed.participants.length, 2);
});

test('the saved handoff must match the work, confirmed team, remaining work and server permission', () => {
  const work = boardWork(order, mechanic, checking, false);
  const checklist = handoffChecklist(work.tasks, work.partial);
  const saved = { ...order, tasks: work.tasks, version: 2,
    vehicle_workflow: { state: 'active', can_submit: true, has_unfinished_work: false } };
  assert.equal(matchesSavedHandoff(saved, checklist), true);
  for (const change of [{ work_name: 'Зеркала' }, { participants: [{ mechanic_id: 'peer', status: 'confirmed' }] }]) {
    assert.equal(matchesSavedHandoff({ ...saved, tasks: [{ ...saved.tasks[0], ...change }] }, checklist), false);
  }
  for (const change of [{ state: 'review' }, { can_submit: false }, { has_unfinished_work: true }]) {
    assert.equal(matchesSavedHandoff({ ...saved, vehicle_workflow: { ...saved.vehicle_workflow, ...change } }, checklist), false);
  }
});

test('unconfirmed replies and history render saved work only', () => {
  const unknown = { job: { ...checking.job, status: 'unknown' } };
  const work = boardWork(order, mechanic, unknown, false);
  assert.equal(work.taskUnknown, true);
  assert.equal(work.completed, 0);
  const history = boardWork(order, mechanic, checking, true);
  assert.equal(history.completed, 0);
  assert.equal(history.canSubmit, false);
});

const person = (mechanic_id, confirmed_at) => ({ mechanic_id, name: mechanic_id, status: 'confirmed', confirmed_at });
const stage = (participants = [], can_check_work = true, can_uncheck_work = true) => ({
  participants, can_check_work, can_uncheck_work,
});
const wrapping = (id, prep, heat = stage()) => ({ ...task, id, work_code: 'W01', stages: { prep, heat } });

test('per-stage aggregate counts only eligible wrapping details and exposes explicit mutation intent', () => {
  const colleague = person('peer', '2026-12-19T13:00:00Z');
  const own = person('me', '2026-12-19T13:01:00Z');
  const first = wrapping('first', stage([own, colleague], false, false));
  const second = wrapping('second', stage([]), stage([own]));
  const tint = { ...task, id: 'tint', work_code: 'W19' };
  const sharedOperation = { ...task, id: 'legacy', work_code: 'OPS_PREP', status: 'completed', participants: [own] };
  const mixed = { ...order, tasks: [first, second, tint, sharedOperation] };
  const work = boardWork(mixed, mechanic, {}, false);
  assert.deepEqual(work.tasks.map(item => item.id), ['first', 'second', 'tint']);
  assert.equal(work.completed, 0);
  assert.equal(work.total, 3);
  assert.equal(work.ownConfirmation, true);
  assert.deepEqual(stageControl(work.tasks, 'prep', 'me'), { checked: 'mixed', allowed: true, intent: true });
  assert.deepEqual(stageControl(work.tasks, 'heat', 'peer'), { checked: false, allowed: true, intent: true });
  assert.deepEqual(stageControl([first, wrapping('second', stage([own], false, true))], 'prep', 'me'),
    { checked: true, allowed: true, intent: false });
  assert.deepEqual(stageControl([first], 'prep', 'me'), { checked: true, allowed: false, intent: false });
  assert.deepEqual(stageControl([tint], 'prep', 'me'), { checked: false, allowed: false, intent: true });
});

test('recent active and historical visits use personal stage times and Minsk dates', () => {
  const older = { ...order, id: 'older', tasks: [wrapping('one', stage([person('me', '2026-12-19T20:50:00Z')]))] };
  const newer = { ...order, id: 'newer', tasks: [
    wrapping('two', stage([person('me', '2026-12-19T21:40:00Z')], false), stage([person('peer', '2026-12-19T22:30:00Z')])),
  ] };
  const handed = { ...newer, id: 'handed', vehicle_workflow: { state: 'review', handed_by: 'me', handed_at: '2026-12-19T22:00:00Z' } };
  assert.deepEqual(activeVisits([older, order, handed, newer], 'me').map(visit => visit.id), ['newer', 'older']);
  assert.deepEqual(activeVisits([older, newer, handed], 'peer').map(visit => visit.id), ['newer']);
  assert.deepEqual(historyOrderDate(newer, 'me'), { day: '2026-12-20', timestamp: '2026-12-19T21:40:00Z', handed: false });
  assert.deepEqual(historyOrderDate(handed, 'me'), { day: '2026-12-20', timestamp: '2026-12-19T22:00:00Z', handed: true });
});

test('active strip ignores manual stage allocations but keeps confirmed undetailed legacy stages', () => {
  const manual = { ...order, tasks: [wrapping('one', stage([person('me', null)], false))] };
  const old = { ...order, tasks: [{ ...task, work_code: 'OPS_PREP', status: 'completed',
    participants: [person('me', '2026-12-01T10:00:00Z')] }] };
  assert.deepEqual(activeVisits([manual], 'me'), []);
  assert.deepEqual(activeVisits([old], 'me'), [old]);
  assert.deepEqual(activeVisits([{ ...old, tasks: [...old.tasks, wrapping('two', stage([]))] }], 'me'), []);
});

test('history search ignores technical references and compares four digits to the VIN suffix', () => {
  const visit = { ...order, order_number: 'G-100001', vehicle: 'Тестовое купе', vin: 'TEST2025000001344',
    tasks: [wrapping('job', stage([person('me')])), { ...task, work_code: 'OPS_PREP', work_name: 'Служебное название' }] };
  assert.equal(matchesVisit(visit, '1344'), true);
  assert.equal(matchesVisit(visit, '2025'), false);
  assert.equal(matchesVisit(visit, visit.order_number), false);
  assert.equal(matchesVisit(visit, 'служебное название'), false);
  assert.deepEqual(matchingWork(visit, 'Подготовка'), ['Капот · Подготовка']);
});

test('the ALFORT checkbox renders true, false and empty as distinct states', () => {
  for (const [actual, expected] of [[true, 'Отмечено'], ['TRUE', 'Отмечено'], [false, 'Не отмечено'], ['FALSE', 'Не отмечено'], ['', ''], [null, '']]) {
    assert.equal(alfortCompletion(actual), expected);
  }
});

test('legacy closed-stage timestamps survive an empty per-detail projection without adding primary jobs', () => {
  const operation = { ...task, id: 'legacy-prep', work_code: 'OPS_PREP', status: 'completed',
    participants: [person('me', '2026-12-19T13:00:00Z')] };
  const closed = { ...order, status: 'closed', tasks: [wrapping('detail', stage()), operation] };
  assert.deepEqual(historyOrderDate(closed, 'me'), { day: '2026-12-19', timestamp: '2026-12-19T13:00:00Z', handed: false });
  assert.equal(boardWork(closed, mechanic, {}, true).total, 1);
  assert.equal(boardWork(closed, mechanic, {}, true).completed, 0);
});
