import assert from 'node:assert/strict';
import test from 'node:test';
import { vite } from './app-modules.mjs';

const { metricTotal, prepareResult, prepareTerms, resultDraft } =
  await vite.ssrLoadModule('/src/owner-order-results-model.ts');

const reference = { work_date: '2026-03-31', revenue_kopeks: 11000, labor_kopeks: 800, film_kopeks: 1000 };
const saved = { version: 3, work_date: '2026-02-28', revenue_kopeks: null, labor_kopeks: 0,
  tint_assigned: true, rent_kopeks: null, consumables_kopeks: 1, other_kopeks: 0 };

test('only an unsaved result uses suggested amounts and mixed custom labor stays blank', () => {
  const first = resultDraft({ saved: null, reference });
  assert.equal(first.revenue_kopeks, '110,00');
  assert.equal(first.labor_kopeks, '8,00');
  assert.equal(first.consumables_kopeks, '');
  const custom = resultDraft({ saved: null, reference: { ...reference, separate_custom_amounts: true } });
  assert.equal(custom.labor_kopeks, '');
  const draft = resultDraft({ saved, reference });
  assert.equal(draft.revenue_kopeks, '');
  assert.equal(draft.labor_kopeks, '0,00');
  assert.equal(draft.work_date, '2026-02-28');
  assert.equal(draft.consumables_kopeks, '0,01');
});

test('a saved tint assignment keeps its own rate, while a new one must match the film revision', () => {
  const draft = resultDraft({ saved, reference });
  const result = prepareResult(draft, saved, { version: 6 }, 5);
  assert.equal(result.version, 3);
  assert.equal(result.expectedTerms, 5);
  assert.equal(result.values.revenue_kopeks, null);
  assert.equal(result.values.labor_kopeks, 0);
  assert.match(prepareResult(draft, null, { version: 6 }, 5).error, /разным версиям/);
  assert.equal(prepareResult(draft, null, { version: 6 }, 6).expectedTerms, 6);
  assert.match(prepareResult({ ...draft, other_kopeks: '0,123' }, saved, null, null).error, /двух знаков/);
});

test('zero is a configured rate and tint requires both a name and a valid rate', () => {
  const terms = { tint_payee: ' Мастер ', tint_kopeks: '0', geely_film_kopeks: '', custom_film_kopeks: '0.01' };
  assert.deepEqual(prepareTerms(terms).input,
    { tint_payee: 'Мастер', tint_kopeks: 0, geely_film_kopeks: null, custom_film_kopeks: 1 });
  assert.match(prepareTerms({ ...terms, tint_kopeks: ' ' }).error, /исполнителя/);
  assert.match(prepareTerms({ ...terms, tint_payee: ' ' }).error, /исполнителя/);
  assert.match(prepareTerms({ ...terms, custom_film_kopeks: '-1' }).error, /двух знаков/);
});

test('the month counts known amounts separately and sums signed results exactly', () => {
  const rows = [Number.MAX_SAFE_INTEGER, 5, null, 0, -3].map(result_kopeks => ({ result_kopeks }));
  assert.deepEqual(metricTotal(rows, 'result_kopeks'), { known: 4, total: BigInt(Number.MAX_SAFE_INTEGER) + 2n });
  assert.deepEqual(metricTotal(rows, 'after_consumables_kopeks'), { known: 0, total: 0n });
});
