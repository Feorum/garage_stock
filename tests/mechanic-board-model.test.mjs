import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { boardWork, handoffChecklist, matchesSavedHandoff } = await vite.ssrLoadModule('/src/mechanic-board-model.ts');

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
