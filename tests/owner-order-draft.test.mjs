import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { initialDraft, quoteTasks, mergeOrderDraft, giftAfterConflict, prepareOrderSave } =
  await vite.ssrLoadModule('/src/owner-order-draft.ts');
const { qualifies } = await vite.ssrLoadModule('/src/owner-gift.tsx');

const task = { id: 'work', status: 'pending', work_code: 'W09', assigned_to: 'first',
  participants: [{ mechanic_id: 'first' }, { mechanic_id: 'second' }] };
const order = { id: 'visit', version: 3, source: 'owner', vehicle: 'Vehicle', vehicle_group_code: 'VG02',
  manager_label: 'Old reference', tasks: [task, { ...task, work_code: 'W19', status: 'cancelled' },
    { ...task, work_code: 'OPS_PREP' }, { ...task, work_code: 'OPS_HEAT' }] };
const edit = { mode: 'edit', order };

test('a quote omits the team while the private order keeps both assignees and excludes generated steps', () => {
  const draft = initialDraft(edit);
  assert.equal(draft.choices.length, 1);
  const [quoted] = quoteTasks(draft.choices);
  assert.equal(quoted.id, task.id);
  assert.equal(quoted.assigned_to, 'first');
  assert.equal(Object.hasOwn(quoted, 'mechanic_ids'), false);
  const { name, args } = prepareOrderSave(edit, draft);
  assert.equal(name, 'garage_save_team_order');
  assert.deepEqual(args.p_tasks[0].mechanic_ids, ['first', 'second']);
  assert.equal(args.p_order.manager_label, '');
  assert.equal(args.p_order.planned_date, null);
  assert.equal(args.p_order.due_date, null);
  assert.equal(Object.hasOwn(args, 'p_gift_expected_version'), false);
  draft.choices[0].mechanic_ids = [];
  assert.equal(prepareOrderSave(edit, draft).focus, 'team-W09');
});

test('intake keeps its own version and manager reference without carrying a task ID or private assignment', () => {
  const seed = { mode: 'intake', intake: { id: 'intake', version: 6, latest: { vehicle: 'Raw' },
    suggested_order: { vehicle: 'Suggested', vehicle_group_code: 'VG02', manager_label: 'Manager' },
    suggested_tasks: [task] } };
  const draft = initialDraft(seed);
  const { name, args } = prepareOrderSave(seed, draft, 'W09', null);
  assert.equal(name, 'garage_save_order_with_gift');
  assert.deepEqual([args.p_id, args.p_expected_version, args.p_gift_expected_version], ['intake', 6, 0]);
  assert.equal(args.p_order.vehicle, 'Suggested');
  assert.equal(args.p_order.manager_label, 'Manager');
  assert.deepEqual(args.p_tasks, [{ work_code: 'W09', options: {}, instructions: '', assigned_to: null, mechanic_ids: [] }]);
  assert.equal(draft.choices[0].assigned_to, 'first');
});

test('a gift already on the order needs its own price revision, including a recorded zero', () => {
  const draft = initialDraft(edit);
  const quote = { items: [{ task_id: 'another', private_version: 7 }] };
  assert.match(prepareOrderSave(edit, draft, 'W09', quote).error, /расчёта цены подарка/);
  quote.items.push({ task_id: task.id, private_version: 0 });
  assert.equal(prepareOrderSave(edit, draft, 'W09', quote).args.p_gift_expected_version, 0);
});

test('keeping a local instruction still uses the current work ID and team after a concurrent reassignment', () => {
  const mine = initialDraft(edit);
  mine.choices[0].instructions = 'Local';
  const current = { mode: 'edit', order: { ...order, version: 4, tasks: [
    { ...task, id: 'replacement', assigned_to: 'third', participants: [{ mechanic_id: 'third' }] },
  ] } };
  const { result, changes } = mergeOrderDraft(edit, mine, current, { 'work-W09': true });
  assert.equal(changes.find(row => row.key === 'work-W09').choose, true);
  const { args } = prepareOrderSave(current, result);
  assert.equal(args.p_expected_version, 4);
  assert.deepEqual(args.p_tasks, [{ ...mine.choices[0], id: 'replacement', assigned_to: 'third', mechanic_ids: ['third'] }]);
  assert.equal(mine.choices[0].id, 'work');
});

test('only one hood option survives when work has started, unresolved pending choices require owner input', () => {
  const pending = { ...task, work_code: 'W01' };
  const original = { mode: 'edit', order: { ...order, tasks: [pending] } };
  const mine = initialDraft(original);
  mine.choices = [{ ...mine.choices[0], work_code: 'W03', id: undefined }];
  for (const status of ['in_progress', 'blocked', 'completed']) {
    const current = { ...original, order: { ...order, tasks: [{ ...pending, status }] } };
    const { result } = mergeOrderDraft(original, mine, current, {});
    assert.deepEqual(result.choices.map(choice => choice.work_code), ['W01']);
  }
  const other = { ...original, order: { ...order, tasks: [{ ...pending, id: 'other', work_code: 'W04' }] } };
  const { result } = mergeOrderDraft(original, mine, other, {});
  assert.deepEqual(result.choices.map(choice => choice.work_code).sort(), ['W03', 'W04']);
  assert.match(prepareOrderSave(other, result).error, /один вариант оклейки капота/);
});

test('declining a gift after a conflict can only remove an addition made solely for that gift', () => {
  const gift = { code: 'W09', added: true };
  const merged = initialDraft(edit);
  const separate = { ...edit, order: { ...order, tasks: [] } };
  assert.equal(giftAfterConflict(gift, initialDraft(separate), separate), null);
  assert.deepEqual(giftAfterConflict(gift, merged, separate), { ...gift, needsConfirmation: true });
  const keep = { code: 'W09', added: false, needsConfirmation: true };
  assert.deepEqual(giftAfterConflict(gift, merged, edit), keep);
  assert.deepEqual(giftAfterConflict({ ...gift, added: false }, merged, separate), keep);
  const intake = { mode: 'intake', intake: { suggested_tasks: [task] } };
  assert.deepEqual(giftAfterConflict(gift, initialDraft(intake), intake), keep);
});

test('a configured hood gift can discount its own option but cannot replace another option', () => {
  for (const code of ['W01', 'W03', 'W04']) {
    const offer = { work_code: code, qualifying_count: 2 };
    assert.equal(qualifies(offer, 'VG02', [code, 'W09', 'W19']), true);
    assert.equal(qualifies(offer, 'VG02', [code, 'W09', 'W09']), false);
    for (const other of ['W01', 'W03', 'W04'].filter(value => value !== code)) {
      assert.equal(qualifies(offer, 'VG02', [other, 'W09', 'W19']), false);
    }
  }
});
