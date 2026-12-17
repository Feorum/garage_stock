import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { ownerResources, newestSheet } = await vite.ssrLoadModule('/src/owner-data.tsx');

function session(rpc) {
  const scope = new AbortController();
  const client = { rpc, functions: { invoke: async () => ({ data: { accounts: [] } }) } };
  return { scope, store: ownerResources(client, scope.signal) };
}

test('the initial sheet follows the workbook period across a year boundary without sorting the source tabs', () => {
  const tab = (id, year, month) => ({ id, metadata: { source_period: { year, month } } });
  const book = { sheets: [tab('dec', 2025, 12), { id: 'notes' }, tab('jan', 2026, 1)] };
  assert.equal(newestSheet(book), 'jan');
  assert.deepEqual(book.sheets.map(tab => tab.id), ['dec', 'notes', 'jan']);
  assert.equal(newestSheet({ sheets: [] }), undefined);
});

test('out-of-order workbook lists cannot start loading a superseded sheet', async () => {
  const first = Promise.withResolvers();
  const latest = Promise.withResolvers();
  const replies = [first, latest];
  const sheets = [];
  const book = id => ({ data: [{ id, revision: 1, sheets: [{ id }] }] });
  const { store } = session(async (name, args) => {
    if (name === 'garage_ledger_imports') return replies.shift().promise;
    if (name === 'garage_ledger_sheet') {
      const id = args.p_sheet_id;
      sheets.push(id);
      return { data: { sheet: { id }, import: { id, revision: 1 }, rows: [] } };
    }
    if (name === 'garage_ledger_context') return { data: { revision: 1, sheets: [] } };
    return { data: [] };
  });
  const oldRefresh = store.refreshTools(false);
  const newRefresh = store.refreshTools(true);
  latest.resolve(book('new'));
  await newRefresh;
  first.resolve(book('old'));
  await oldRefresh;
  assert.equal(store.books.get().data[0].id, 'new');
  assert.deepEqual(sheets, ['new']);
});

test('a sheet in flight rechecks the published workbook revision before showing rows or calculations', async () => {
  for (const waitingFor of ['sheet', 'context']) {
    let revision = 1;
    let sheetReads = 0;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { store } = session(async (name, args) => {
      const readVersion = revision;
      if (name === 'garage_ledger_imports') {
        return { data: [{ id: 'book', revision, sheets: [{ id: 'tab' }] }] };
      }
      if (name === 'garage_ledger_' + waitingFor && readVersion === 1) {
        started.resolve();
        await release.promise;
      }
      if (name === 'garage_ledger_sheet') {
        sheetReads++;
        return { data: { sheet: { id: args.p_sheet_id }, import: { id: 'book', revision: readVersion },
          rows: [{ id: 'entry-' + readVersion }] } };
      }
      if (name === 'garage_ledger_context') return { data: { revision: readVersion, sheets: [] } };
      return { data: [] };
    });
    const old = store.refreshTools(false);
    await started.promise;
    const opening = store.sheet('tab').read();
    revision = 2;
    const fresh = store.refreshTools(true);
    await store.books.read();
    release.resolve();
    await Promise.all([old, fresh]);
    for (const { data, calculation } of [await opening, await store.sheet('tab').read()]) {
      assert.equal(data.import.revision, 2, waitingFor);
      assert.equal(data.rows[0].id, 'entry-2');
      assert.equal(calculation.revision, 2);
    }
    assert.equal(sheetReads, 2);
  }
});

test('a permanently stale sheet stops after the bounded retries and cannot populate the cache', async () => {
  let reads = 0;
  const { store } = session((name) => {
    if (name === 'garage_ledger_imports') return { data: [{ id: 'book', revision: 3, sheets: [] }] };
    if (name === 'garage_ledger_sheet') {
      reads++;
      return { data: { sheet: { id: 'tab' }, import: { id: 'book', revision: 1 }, rows: [] } };
    }
    throw new Error('No context should be loaded for superseded rows');
  });
  await store.books.read();
  await assert.rejects(store.sheet('tab').read(), { code: '40001' });
  assert.equal(reads, 3);
  assert.equal(store.sheet('tab').get().data, null);
});

test('a later update wins, temporary failure keeps a snapshot and denied access clears it', async () => {
  const delayed = Promise.withResolvers();
  const replies = [delayed.promise, { data: [{ id: 'new' }] }, { error: { code: 'NETWORK' } }, { error: { code: '42501' } }];
  const { store } = session(() => replies.shift());
  const old = store.staff.read();
  assert.equal(store.staff.read(), old);
  await store.staff.read(true);
  delayed.resolve({ data: [{ id: 'old' }] });
  await old;
  assert.equal(store.staff.get().data[0].id, 'new');
  await assert.rejects(store.staff.read(true));
  assert.deepEqual(store.staff.get(), { data: [{ id: 'new' }], failed: true, loaded: true });
  await assert.rejects(store.staff.read(true));
  assert.deepEqual(store.staff.get(), { data: null, failed: true, loaded: true });
});

test('a late response cannot publish to the account that has signed out or to its replacement', async () => {
  const reply = Promise.withResolvers();
  const { store, scope } = session(() => reply.promise);
  const next = session(() => ({ data: [] }));
  let notifications = 0;
  store.orders.subscribe(() => notifications++);
  const pending = store.orders.read();
  scope.abort();
  reply.resolve({ data: [{ id: 'previous-account' }] });
  await pending;
  assert.equal(notifications, 0);
  assert.equal(store.orders.get().data, null);
  assert.equal(next.store.orders.get().data, null);
});

test('concurrent board signals coalesce, prices use batches of 100 and raw ALFORT rows load on demand', async () => {
  const first = Promise.withResolvers();
  const orders = Array.from({ length: 101 }, (_, i) => ({ id: String(i), status: 'published' }));
  const batches = [];
  let reads = 0, mirrors = 0;
  const { store } = session((name, args) => {
    if (name === 'garage_list_orders') return ++reads === 1 ? first.promise : { data: orders };
    if (name === 'garage_owner_review_prices') batches.push(args.p_order_ids);
    if (name === 'garage_alfort_mirror') mirrors++;
    return { data: [] };
  });
  const loading = store.refreshBoard(false);
  assert.equal(store.refreshBoard(), loading);
  assert.equal(store.refreshBoard(), loading);
  first.resolve({ data: [...orders, { id: 'excluded', status: 'cancelled' }] });
  await loading;
  assert.equal(reads, 2);
  assert.deepEqual(batches.map(batch => batch.length), [100, 1, 100, 1]);
  assert.equal(batches.flat().includes('excluded'), false);
  assert.equal(mirrors, 0);
  const leave = store.watchMirror();
  await store.refreshBoard();
  leave();
  await store.refreshBoard();
  assert.equal(mirrors, 2);
});
