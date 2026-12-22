import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { dayPreview, calendarStart, adjacentMonday, workVisit, visitKey, validPreference } =
  await vite.ssrLoadModule('/src/mechanic-calendar-model.ts');
const { workshopDay } = await vite.ssrLoadModule('/src/workspace-types.ts');
const { mondayOf } = await vite.ssrLoadModule('/src/dashboard-model.ts');

test('both week layouts account for every car, including at the boundary of three', () => {
  for (const [count, rows, columns] of [[0,0,0], [2,2,2], [3,3,3], [4,2,3], [8,2,3]]) {
    for (const [layout, visible] of [['rows',rows], ['columns',columns]]) {
      assert.deepEqual(dayPreview(count, layout, false), {visible, hidden: count - visible, expandable: count > 3});
      assert.deepEqual(dayPreview(count, layout, true), {visible: count, hidden: 0, expandable: count > 3});
    }
  }
});

test('one local week starts Monday in Minsk including around New Year', () => {
  assert.equal(mondayOf(workshopDay('2027-01-03T20:59:59Z')), '2026-12-28');
  assert.equal(mondayOf(workshopDay('2027-01-03T21:00:00Z')), '2027-01-04');
  assert.equal(adjacentMonday('2026-12-28', 1), '2027-01-04');
  assert.equal(adjacentMonday('2027-01-04', -1), '2026-12-28');
  assert.equal(adjacentMonday('0001-01-01', -1), '');
  assert.equal(adjacentMonday('9999-12-13', 1), '');
  assert.equal(calendarStart('2027-04-05'), '2027-04-05');
  for (const bad of ['2026-12-29', '2027-02-29', '0000-01-03', '2027-13-40', 'bad'])
    assert.equal(calendarStart(bad), mondayOf(workshopDay()));
});

test('work links require an explicitly authorized standard visit even for colliding ids', () => {
  const ordinary = { id: 'same-id', custom: false, can_work: true };
  const custom = { ...ordinary, custom: true };
  assert.equal(workVisit(ordinary), true);
  assert.notEqual(visitKey(ordinary), visitKey(custom));
  for (const other of [custom, { id: ordinary.id }, {...ordinary,can_work:false}, {...ordinary,can_work:'true'}])
    assert.equal(workVisit(other), false);
});

test('only versioned row or column preferences are valid server acknowledgements', () => {
  assert.ok(validPreference({layout:'rows',version:0}));
  assert.ok(validPreference({layout:'columns',version:10}));
  for (const invalid of [null, [], {layout:'rows'}, {layout:'rows',version:-1}, {layout:'agenda',version:1}])
    assert.equal(validPreference(invalid), false);
});
