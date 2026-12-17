import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { workReport } = await vite.ssrLoadModule('/src/work-report.ts');
const person = (id, status = 'confirmed') => ({ mechanic_id: id, name: id, status });
const together = { id: 'pair', status: 'completed', participants: [person('A'), person('B')],
  completed_at: '2026-03-31T21:00:00Z' };
const prior = { id: 'prior', status: 'completed', working_mechanic_id: 'A', working_name: 'A',
  completed_at: '2026-03-31T20:59:59Z', participants: [] };
const open = { id: 'ongoing', status: 'published', tasks: [
  together, { id: 'current', status: 'in_progress', participants: [person('A', 'blocked')] },
  { id: 'removed', status: 'cancelled' },
] };
const closed = { id: 'old', status: 'closed', tasks: [prior] };
const april = { start: '2026-04-01', end: '2026-04-01', worker: '' };

test('one completed task gives two participants credit while backlog remains current', () => {
  const report = workReport([closed, open], april);
  assert.deepEqual(report.results.map(row => row.task.id), ['pair']);
  assert.deepEqual([...report.counts], [['A', 1], ['B', 1]]);
  assert.equal(report.unfinished, 1);
  assert.equal(report.blocked, 1);
  const filtered = workReport([closed, open], { ...april, worker: 'B' });
  assert.equal(filtered.results.length, 1);
  assert.equal(filtered.unfinished, 0);
  assert.deepEqual([...filtered.staff.keys()], ['A', 'B']);
});

test('historical workers and invalid periods cannot inflate completed work or erase the open queue', () => {
  const all = workReport([closed, open], { start: '', end: '', worker: 'A' });
  assert.deepEqual(all.results.map(row => row.task.id), ['pair', 'prior']);
  assert.equal(all.counts.get('A'), 2);
  const invalid = workReport([closed, open], { ...april, start: '2026-04-02' });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.results.length, 0);
  assert.equal(invalid.unfinished, 1);
});
