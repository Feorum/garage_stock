import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { needsReview, canVerify, readyForClosure, reviewProblem, closingPayrollAmounts } =
  await vite.ssrLoadModule('/src/owner-review-model.ts');

const flow = { state: 'review', can_close: true, completed_count: 2, unfinished_count: 0 };
const order = { id: 'visit', status: 'published', version: 5, vehicle_workflow: flow, tasks: [
  { id: 'work', status: 'completed', work_code: 'W01' },
  { id: 'prep', status: 'completed', work_code: 'OPS_PREP' },
  { id: 'omitted', status: 'cancelled', work_code: 'W09' },
] };
const financials = { effective_total_kopeks: 0, tasks: [{ task_id: 'work', effective_kopeks: 0 }] };
const snapshot = { order_id: order.id, order_version: 5, token: 'review', financials,
  payroll: { applicable: false, historical: true }, requires_acknowledgement: false };

test('a partial handoff stays in the queue, while only complete work can be verified', () => {
  const partial = { ...order, vehicle_workflow: { ...flow, unfinished_count: 1 } };
  assert.equal(needsReview(partial), true);
  assert.equal(readyForClosure(partial), false);
  assert.equal(readyForClosure(order), true);
  assert.equal(readyForClosure({ ...order, vehicle_workflow: { ...flow, can_close: false } }), false);
  assert.equal(needsReview({ ...order, status: 'closed' }), false);
  const legacy = { ...order, vehicle_workflow: undefined };
  assert.equal(canVerify(legacy), true);
  assert.equal(readyForClosure(legacy), false);
  assert.equal(canVerify({ ...legacy, tasks: [order.tasks[2]] }), false);
});

test('a comment adds attention without granting or revoking a previous close permission', () => {
  const withNote = { ...order, mechanic_comments: [{ note: 'Проверить кромку' }],
    vehicle_workflow: { ...flow, state: 'available' } };
  assert.equal(needsReview(withNote), true);
  assert.equal(readyForClosure(withNote), false);
  assert.equal(canVerify(withNote), true);
  assert.equal(canVerify({ ...withNote, vehicle_workflow: { ...withNote.vehicle_workflow, can_close: false } }), false);
});

test('a review belongs to one order, version and token', () => {
  assert.equal(reviewProblem(order, snapshot), null);
  assert.equal(reviewProblem(order, { ...snapshot, token: '' }), 'error');
  assert.equal(reviewProblem(order, { ...snapshot, order_id: 'other' }), 'error');
  assert.equal(reviewProblem(order, { ...snapshot, order_version: 4 }), 'changed');
});

test('only an explicit null can be acknowledged, never a missing task, omitted amount or fractional kopek', () => {
  const review = (tasks, ack) => reviewProblem(order, {
    ...snapshot, requires_acknowledgement: ack, financials: { ...financials, tasks },
  });
  const unknown = [{ task_id: 'work', effective_kopeks: null }];
  assert.equal(review(unknown, false), 'error');
  assert.equal(review(unknown, true), null);
  assert.equal(review([], true), 'error');
  assert.equal(review([{ task_id: 'work' }], true), 'error');
  assert.equal(review([{ task_id: 'work', effective_kopeks: 1.5 }], true), 'error');
});

test('a close uses the server fund and separates stage pay from the signed rounding adjustment', () => {
  const payroll = { applicable: true, formula_version: 2, people: [{ kopeks: 1900 }], prep_ids: ['m'], heat_ids: ['m'],
    total_kopeks: 1900, direct_kopeks: 1800, rounding_kopeks: -40, cap_kopeks: 2500,
    reserve_kopeks: 350, additional_kopeks: 75 };
  assert.equal(reviewProblem(order, { ...snapshot, payroll }), null);
  assert.deepEqual(closingPayrollAmounts(payroll), { fundKopeks: 425, stageKopeks: 140 });
  const missing = { ...payroll, additional_kopeks: null, direct_kopeks: null };
  assert.deepEqual(closingPayrollAmounts(missing), { fundKopeks: null, stageKopeks: null });
  assert.equal(reviewProblem(order, { ...snapshot, payroll: missing }), 'error');
  assert.equal(reviewProblem(order, { ...snapshot, payroll: missing, requires_acknowledgement: true }), null);
});

test('a missing rounding adjustment cannot be treated as zero in the closing stage amount', () => {
  const payroll = { applicable: true, formula_version: 2, people: [{ kopeks: 17300 }],
    prep_ids: ['a'], heat_ids: ['m'], total_kopeks: 17300, direct_kopeks: 12360, cap_kopeks: 19364,
    reserve_kopeks: 5000, additional_kopeks: 7004 };
  assert.equal(closingPayrollAmounts(payroll).stageKopeks, null);
  assert.equal(reviewProblem(order, { ...snapshot, payroll, requires_acknowledgement: true }), 'error');
  const zero = { ...payroll, rounding_kopeks: 0 };
  assert.equal(reviewProblem(order, { ...snapshot, payroll: zero }), null);
  assert.equal(closingPayrollAmounts(zero).stageKopeks, 4940);
  assert.equal(reviewProblem(order, { ...snapshot, payroll: { ...zero, prep_ids: undefined } }), 'error');
  assert.equal(reviewProblem(order, { ...snapshot, payroll: { ...zero, heat_ids: null } }), 'error');
  assert.equal(reviewProblem(order, { ...snapshot, payroll: { ...payroll, formula_version: 1 } }), null);
});
