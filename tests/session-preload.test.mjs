import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { mechanicResources } = await vite.ssrLoadModule('/src/mechanic-data.tsx');
const { calendarStart } = await vite.ssrLoadModule('/src/mechanic-calendar-model.ts');
const { ownerResources } = await vite.ssrLoadModule('/src/owner-data.tsx');
const { createJournalReader } = await vite.ssrLoadModule('/src/owner-journal-reader.ts');

const week = (version = 1) => ({ data: { layout: 'rows', version, visits: [] } });
const personal = { data: { accruals: [], payouts: [], unpaid: [] } };
const tick = () => new Promise(resolve => setImmediate(resolve));
function page(month, version, rows = [], next = null) {
  const sums = { count: rows.length, received: '100', spent: '0' };
  return { data: {
    month, snapshot: version, rows, next, selection: sums, totals: sums, staff: [], results: [], expenses: [], pending: [], acts: [],
  } };
}

test('the three authorized mechanic reads start together, join across tabs and never authorize a calendar visit', async () => {
  const calls = [];
  const gates = new Map();
  const client = { rpc(name, args) {
    calls.push([name, args]);
    if (name === 'garage_mechanic_week_order') return { data: [] };
    const gate = Promise.withResolvers();
    gates.set(name, gate);
    return gate.promise;
  } };
  const scope = new AbortController();
  const store = mechanicResources(client, 'me', scope.signal);
  store.preload();
  const leave = store.showWeek(calendarStart());
  store.preload();
  assert.deepEqual(calls, [
    ['garage_list_orders', {}], ['garage_mechanic_week', { p_start: calendarStart() }], ['garage_my_statement', {}],
  ]);
  gates.get('garage_list_orders').resolve({ data: [{ id: 'visit' }] });
  await store.orders.read();
  assert.equal(store.orders.get().data[0].id, 'visit');
  assert.equal(store.statement.get().loaded, false);
  gates.get('garage_mechanic_week').resolve(week());
  gates.get('garage_my_statement').resolve(personal);
  await Promise.all([store.week(calendarStart()).read(), store.statement.read()]);
  leave();
  const detail = store.orderList(calendarStart(), 'visit');
  const close = store.showVisit(detail);
  await detail.read();
  assert.deepEqual(calls[3], ['garage_mechanic_week_order', { p_start: calendarStart(), p_order_id: 'visit' }]);
  assert.deepEqual(detail.get().data, []);
  close();
  assert.equal(detail.get().data, null);
  scope.abort();
  assert.equal(store.orders.get().data, null);
  assert.equal(store.statement.get().data, null);
  assert.deepEqual(store.getChoice(), {});
});

test('a write supersedes delayed preloads for orders, calendar and earnings, including after leaving the tab', async () => {
  const old = Promise.withResolvers();
  let changed = false;
  const client = { async rpc(name) {
    const newest = changed;
    if (!newest) await old.promise;
    if (name === 'garage_mechanic_week') return week(newest ? 2 : 1);
    if (name === 'garage_my_statement') return { data: {
      ...personal.data, accruals: [{ order_id: 'visit', custom: false, vehicle: 'Car', accrued_kopeks: newest ? 4500 : null }],
    } };
    return { data: [{ id: 'visit', version: newest ? 2 : 1 }] };
  } };
  const store = mechanicResources(client, 'me', new AbortController().signal);
  store.preload();
  const leave = store.showWeek(calendarStart());
  leave();
  changed = true;
  await store.refresh(true);
  old.resolve();
  await tick();
  assert.equal(store.orders.get().data[0].version, 2);
  assert.equal(store.week(calendarStart()).get().data.version, 2);
  assert.equal(store.statement.get().data[0].accruedKopeks, 4500);
  assert.equal(store.getChoice().saved.version, 2);
});

test('permissions lost during a refresh discard protected data in both workspaces', async () => {
  let denied = false;
  const client = { rpc(name, args) {
    if (denied) return { status: 403, error: { message: 'denied' } };
    if (name === 'garage_mechanic_week') return week();
    if (name === 'garage_my_statement') return personal;
    if (name === 'garage_report_month') return page(args.p_month, 'ok');
    if (name === 'garage_alfort_mirror') return { data: { rows: [{ id: 'sample' }] } };
    return { data: [{ id: 'visit' }] };
  } };
  const mech = mechanicResources(client, 'me', new AbortController().signal);
  const owner = ownerResources(client, new AbortController().signal);
  const sources = [mech.orders, mech.statement, mech.week(calendarStart()), owner.mirror, owner.pay, owner.journal];
  await Promise.all(sources.map(s => s.read()));
  assert.ok(sources.every(s => s.get().data !== null));
  denied = true;
  await Promise.all(sources.map(s => assert.rejects(s.read(true))));
  assert.ok(sources.every(s => s.get().data === null));
});

test('owner report reuses only one matching selection and continues its verified cursor chain', async () => {
  const calls = [];
  const client = { async rpc(name, args) {
    assert.equal(name, 'garage_report_month');
    calls.push(args);
    const next = args.p_cursor ? null : { moved_on: args.p_month, event_key: 'a' };
    return page(args.p_month, 's1', [{ id: args.p_cursor ? 'b' : 'a' }], next);
  } };
  const reader = createJournalReader(client, new AbortController().signal);
  reader.view.month = '2026-12';
  const first = reader.read();
  assert.equal(first, reader.read());
  await first;
  assert.equal(calls.length, 1);
  reader.view.limit = 2;
  await reader.read();
  assert.equal(calls[1].p_snapshot, 's1');
  assert.equal(calls[1].p_cursor.event_key, 'a');
  assert.deepEqual((await reader.read()).rows.map(r => r.id), ['a', 'b']);
  assert.equal(calls.length, 2);
  Object.assign(reader.view, { search: '  another ', filter: 'in', voided: true, limit: 1 });
  await reader.read();
  assert.equal(calls[2].p_cursor, null);
  assert.equal(calls[2].p_search, 'another');
  assert.equal(calls[2].p_kind, 'in');
  assert.equal(calls[2].p_voided, true);
  reader.view.month = '2027-01';
  await reader.read();
  assert.equal(calls[3].p_month, '2027-01-01');
});

test('journal notifications coalesce, invalidate a delayed read and cannot restore a denied or signed-out selection', async () => {
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  let calls = 0;
  const owner = new AbortController();
  const reader = createJournalReader({ rpc(_, args) {
    calls++;
    return calls === 1 ? first.promise : calls === 2 ? page(args.p_month, 'updated') : last.promise;
  } }, owner.signal);
  Object.assign(reader.view, { month: '2026-12', search: 'private' });
  const slow = reader.read();
  reader.refresh();
  reader.refresh();
  await tick();
  assert.equal(calls, 2);
  first.resolve(page('2026-12-01', 'old'));
  await assert.rejects(slow);
  assert.equal(reader.get().data.snapshot, 'updated');
  const late = reader.read(true);
  reader.deny();
  assert.equal(reader.get().data, null);
  assert.deepEqual(reader.view, {});
  last.resolve(page('2026-12-01', 'discarded'));
  await assert.rejects(late);
  assert.equal(reader.get().data, null);
  owner.abort();
  await assert.rejects(reader.read());
  assert.equal(calls, 3);
});

test('a write waits for a newer realtime read that superseded its own refresh', async () => {
  const write = Promise.withResolvers();
  const live = Promise.withResolvers();
  let requests = 0;
  const store = mechanicResources({ rpc: () => (++requests === 1 ? write.promise : live.promise) },
    'me', new AbortController().signal);
  let settled = false;
  const saving = store.orders.refresh(true).then(() => { settled = true; });
  const signal = store.orders.refresh(true);
  write.resolve({ data: [{ id: 'previous' }] });
  await tick();
  assert.equal(settled, false);
  assert.equal(store.orders.get().data, null);
  live.resolve({ data: [{ id: 'newest' }] });
  await Promise.all([saving, signal]);
  assert.equal(store.orders.get().data[0].id, 'newest');
});

test('same snapshot keeps the current journal visible while its linked detail is revalidated', async () => {
  const response = Promise.withResolvers();
  const month = '2026-11-01';
  let calls = 0;
  const reader = createJournalReader({ rpc: () => ++calls === 1 ? page(month, 'same') : response.promise },
    new AbortController().signal);
  reader.view.month = '2026-11';
  await reader.read();
  const visible = reader.get();
  reader.refresh();
  await tick();
  assert.equal(reader.get(), visible);
  assert.equal(reader.get().loading, false);
  response.resolve(page(month, 'same'));
  await tick();
  assert.equal(reader.get().revision, visible.revision + 1);
  assert.equal(reader.get().loading, false);
});
