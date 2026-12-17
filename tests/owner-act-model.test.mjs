import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { actPreview, actQuote } = await vite.ssrLoadModule('/src/owner-act-model.ts');
const work = { id: 'a', work_name: 'Капот', work_code: 'W01', status: 'completed' };
const tint = { id: 'b', work_name: 'Тонировка (5%,15%)', work_code: 'W19',
  status: 'completed', options: { tint_percent: 5 } };
const order = { tasks: [tint, work, { ...work, id: 'cancelled', status: 'cancelled' },
  { ...work, id: 'stage', work_code: 'OPS_HEAT' }] };
const prices = { tasks: [{ task_id: 'a', effective_kopeks: 0, listed_kopeks: 1250 },
  { task_id: 'b', effective_kopeks: 1301 }], commercial: { agreed_total_kopeks: 1301 } };

test('a new act groups completed jobs, keeps the zero gift and checks the total to a kopek', () => {
  const preview = actPreview(order, { number: null }, prices);
  assert.equal(preview.layout, 'grouped');
  assert.deepEqual(preview.groups, [
    { label: '1. Капот', kopeks: 0 }, { label: '2. Тонировка · 5%', kopeks: 1301 },
  ]);
  assert.equal(preview.totalKopeks, 1301);
  assert.equal(preview.inconsistent, false);
  const changed = { ...prices, commercial: { agreed_total_kopeks: 1300 } };
  assert.equal(actPreview(order, null, changed).inconsistent, true);
});

test('an absent price never becomes a gift or a partial act total', () => {
  const missing = { ...prices, tasks: [prices.tasks[1]] };
  const preview = actPreview(order, null, missing);
  assert.deepEqual(preview.unpriced.map(job => job.id), ['a']);
  assert.equal(preview.totalKopeks, null);
  assert.equal(preview.groups[0].kopeks, null);
  assert.equal(actPreview(order, null, null).totalKopeks, null);
});

test('an issued act keeps the original job IDs, prices and layout on refresh', () => {
  const quote = actQuote(order, null, prices);
  const issued = { number: '1/11', act_format: 'grouped', pricing_snapshot: quote };
  const updated = { tasks: [...order.tasks, { ...work, id: 'late' }] };
  const latest = { tasks: [{ task_id: 'a', effective_kopeks: 2000 }, { task_id: 'late', effective_kopeks: 400 }] };
  assert.deepEqual(actPreview(updated, issued, latest), actPreview(order, issued, prices));
  assert.equal(actQuote(updated, issued, latest), quote);
  assert.equal(actPreview(order, { ...issued, act_format: 'discount' }, latest).groups[0].kopeks, 1250);
});

test('older numbered acts without a format retain the legacy layout selected by the agreed amount', () => {
  const old = { number: '2/11' };
  const namesOnly = actPreview(order, old, { commercial: { agreed_total_kopeks: 0 }, tasks: [] });
  assert.equal(namesOnly.layout, 'names');
  assert.equal(namesOnly.totalKopeks, 0);
  assert.deepEqual(namesOnly.unpriced, []);
  assert.equal(actPreview(order, old, { tasks: prices.tasks }).layout, 'weighted');
});
