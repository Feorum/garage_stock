import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { asCents, net, monthlyResult, subtotal, statementLabel, sourceDrift, validatePage, visitKey, monthShift } =
  await vite.ssrLoadModule('/src/owner-journal-model.ts');
const { createJournalSubmission, conflictEntry } = await vite.ssrLoadModule('/src/owner-journal-data.ts');
const { journalCsv } = await vite.ssrLoadModule('/src/owner-journal-export.tsx');
const { compareDraft } = await vite.ssrLoadModule('/src/owner-journal-conflict.ts');

test('a concurrent rate change permits explicit recheck and does not replace a handwritten cost by itself', async () => {
  const client = {
    rpc: async method => {
      if (method === 'garage_report_detail') return { data: { result: { source_token: 't', saved: { version: 3 } } } };
      assert.equal(method, 'garage_order_result_terms');
      return { data: { version: 2, geely_film_kopeks: 14200, custom_film_kopeks: 0 } };
    },
  };
  const draft = {
    action: 'result_save',
    payload: {
      order_id: 'sample',
      custom: false,
      source_token: 't',
      expected_version: 3,
      result: { consumables_kopeks: 11000 },
      expected_terms_version: 1,
    },
  };
  const change = await compareDraft(client, '2024-12', draft, new AbortController().signal, null, null);
  assert.equal(change.terms.film, 14200);
  assert.equal(change.withFilmRate.payload.result.consumables_kopeks, 14200);
  assert.equal(change.withFilmRate.payload.expected_terms_version, 2);
  assert.equal(change.next.payload.expected_terms_version, 2);
  assert.equal(change.next.payload.result.consumables_kopeks, 11000);
  assert.equal(draft.payload.expected_terms_version, 1);
});

test('whole kopeks, zero, unknown and combined totals outside the JS number range', () => {
  for (const n of [undefined, null, '', '12.3', '1e3', NaN, 1.5, 2 ** 53]) assert.equal(asCents(n), null);
  assert.equal(asCents('0'), 0n);
  assert.equal(asCents('-3344'), -3344n);
  assert.equal(net({ received: '9007199254740993', spent: '9007199254740992' }), 1n);
  assert.deepEqual(subtotal([0, '15', null, 2n]), { value: 17n, known: 3, count: 4, missing: 1, complete: null });
  assert.equal(monthShift('2026-12', 1), '2027-01');
  assert.equal(monthShift('0001-01', -1), '');
  assert.equal(monthShift('9999-12', 1), '');
});

test('one known work subtotal and a charge split across two visits never subtract the same cost twice', () => {
  const report = {
    results: [{ result_kopeks: 35000 }, { result_kopeks: 35000 }],
    pending: [],
    expenses: [
      { amount_kopeks: 30000, allocated_kopeks: '30000' },
      { amount_kopeks: 500, voided_at: 'yesterday' },
    ],
  };
  assert.equal(monthlyResult(report).result, 70000n);
  report.expenses[0].allocated_kopeks = '15000';
  assert.equal(monthlyResult(report).result, 55000n);
  report.results.push({ result_kopeks: 0 }, { result_kopeks: -500 }, { result_kopeks: null });
  assert.equal(monthlyResult(report).result, null);
  assert.equal(monthlyResult(report).entries.known, 4);
  assert.equal(monthlyResult(report).entries.value, 69500n);
  report.results[4].result_kopeks = 0;
  assert.equal(monthlyResult(report).result, 54500n);
  report.expenses[0].amount_kopeks = null;
  assert.equal(monthlyResult(report).result, null);
  report.expenses = [];
  report.pending.push({ order_id: 'pending' });
  assert.equal(monthlyResult(report).result, null);
});

test('unmarked, expected, partial, fully issued and overpaid are distinct per typed visit', () => {
  assert.notEqual(visitKey({ order_id: 'a', custom: true }), visitKey({ order_id: 'a', custom: false }));
  const share = { paid_kopeks: null, balance_kopeks: null, marked_on: null };
  assert.equal(statementLabel(share), 'Нет отметки');
  assert.equal(statementLabel({ ...share, marked_on: '2024-12-10' }), 'Выплата ожидается');
  for (const [balance, label] of [
    [null, 'Сумма уточняется'],
    ['1', 'Остаток'],
    ['0', 'Выплачено'],
    ['-1', 'Переплата'],
  ]) {
    assert.equal(statementLabel({ ...share, paid_kopeks: '12000', balance_kopeks: balance }), label);
  }
});

test('sources are checked against the confirmed basis, including cleared amounts and custom customer prices', () => {
  const saved = { revenue_kopeks: 10000, consumables_kopeks: 5000, labor_kopeks: 0 };
  const reference = {
    issued_act: false,
    revenue_kopeks: 15000,
    film_kopeks: null,
    labor_kopeks: null,
    separate_custom_amounts: false,
  };
  assert.deepEqual(sourceDrift({ saved, reference }), ['цена для клиента', 'плёнка', 'начисления']);
  assert.deepEqual(sourceDrift({ saved, reference, confirmed_reference: reference }), []);
  assert.deepEqual(
    sourceDrift({ saved, reference: { ...reference, film_kopeks: 0 }, confirmed_reference: reference }),
    ['плёнка']
  );
  assert.deepEqual(
    sourceDrift({ saved, reference: { ...reference, issued_act: true }, confirmed_reference: reference }),
    ['сумма акта']
  );
});

test('the client refuses an inconsistent server monthly result', () => {
  const totals = { count: 0, received: '0', spent: '0' };
  const page = {
    totals,
    selection: totals,
    snapshot: 's',
    rows: [],
    acts: [],
    staff: [],
    results: [],
    expenses: [],
    pending: [],
    work_summary: { result_kopeks: '0', allocated_kopeks: '0', visit_count: 0, known_count: 0 },
  };
  assert.equal(validatePage(page), page);
  assert.throws(() => validatePage({ ...page, work_summary: { ...page.work_summary, result_kopeks: '1' } }));
});

test('CSV preserves one bank receipt, keeps the original cancelled amount and omits markers from money', () => {
  const base = { moved_on: '2024-12-01', method: 'cash', amount_kopeks: 12345, note: 'Сверка' };
  const rows = journalCsv([
    { ...base, kind: 'materials', voided_at: '2024-12-02' },
    { ...base, kind: 'mechanic_unpaid', amount_kopeks: 0, method: 'none' },
    {
      ...base,
      kind: 'alfort',
      method: 'bank_byn',
      amount_kopeks: 200000,
      lines: [{ number: '1/04' }, { number: '2/04' }],
    },
  ]);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[1].slice(5, 9), ['', '', 'Отменено', '123,45']);
  assert.deepEqual(rows[2].slice(5, 9), ['', '', 'Без движения денег', '']);
  assert.deepEqual(rows[3].slice(5, 7), ['2000,00', '']);
  assert.equal(rows[3][3], 'Акты 1/04, 2/04');
});

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
test('one command per profile survives an uncertain acknowledgement and rejects simultaneous writes', async () => {
  const calls = [];
  const scope = new AbortController();
  const client = {
    rpc: async (method, args) => {
      assert.equal(method, 'garage_journal_apply');
      calls.push(structuredClone(args));
      return calls.length === 1
        ? { data: { request_id: 'unexpected', id: 'm' } }
        : { data: { request_id: args.p_request_id, id: 'm' } };
    },
  };
  const cmd = createJournalSubmission(client, scope.signal, () => {});
  const draft = { action: 'cash_add', payload: { amount_kopeks: 12000 } };
  cmd.submit(draft, { token: 'a' }, '');
  draft.payload.amount_kopeks = 15000;
  cmd.submit(draft, { token: 'b' }, '');
  await nextTurn();
  assert.equal(cmd.get().status, 'unknown');
  cmd.clear();
  cmd.submit(draft, { token: 'c' }, '');
  cmd.retry();
  await nextTurn();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[1].p_payload.amount_kopeks, 12000);
  assert.equal(cmd.get().status, 'saved');
  scope.abort();
  assert.equal(cmd.get(), null);
  cmd.submit(draft, { token: 'd' }, '');
  assert.equal(calls.length, 2);
});

test('conflicts retain an authorized record, late replies cannot restore the old session', async () => {
  const scope = new AbortController();
  let resolve;
  const client = {
    rpc: () =>
      new Promise(done => {
        resolve = done;
      }),
  };
  const command = createJournalSubmission(client, scope.signal, () => assert.fail('inactive owner'));
  const draft = { action: 'expense_save', payload: { amount_kopeks: 12000 } };
  command.submit(draft, { token: 'a' }, 'Исправлено');
  resolve({ error: { code: '40001', details: JSON.stringify({ current: { version: 5, amount_kopeks: 7000 } }) } });
  await nextTurn();
  assert.equal(command.get().status, 'rejected');
  assert.equal(command.get().current.amount_kopeks, 7000);
  assert.equal(conflictEntry({ details: 'plain error' }), null);
  command.clear();
  command.submit(draft, { token: 'b' }, 'Исправлено');
  const id = command.get().input.p_request_id;
  scope.abort();
  resolve({ data: { id: 'expense', request_id: id } });
  await nextTurn();
  assert.equal(command.get(), null);
});
