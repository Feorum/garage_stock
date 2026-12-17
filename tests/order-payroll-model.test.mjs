import assert from 'node:assert/strict';
import test from 'node:test';
import { payrollFund, previewExcessKopeks } from '../src/order-payroll-model.ts';

const first = { mechanic_id: 'a', kopeks: 1000, direct_kopeks: 800, automatic_stage_kopeks: 240 };
const second = { mechanic_id: 'b', kopeks: 1200, direct_kopeks: 960, automatic_stage_kopeks: 240 };
const open = {
  closed: false, formula_version: 2, people: [first, second],
  cap_kopeks: 1880, direct_kopeks: 1760, total_kopeks: 2200, reserve_kopeks: 400,
  automatic_additional_kopeks: 0, additional_kopeks: 0, override_additional_kopeks: null,
};

test('the open fund uses direct accruals for v2 and total accruals for legacy orders', () => {
  assert.deepEqual(payrollFund(open), { automaticAdditionalKopeks: 120, additionalKopeks: 120, totalKopeks: 520 });
  assert.equal(payrollFund({ ...open, formula_version: undefined }).totalKopeks, 400);
  assert.deepEqual(payrollFund({ ...open, override_additional_kopeks: 0 }),
    { automaticAdditionalKopeks: 120, additionalKopeks: 0, totalKopeks: 400 });
});

test('a closed fund keeps the saved revision even when the current figures suggest a different amount', () => {
  const closed = { ...open, closed: true, automatic_additional_kopeks: 141, additional_kopeks: 97 };
  assert.deepEqual(payrollFund(closed), { automaticAdditionalKopeks: 141, additionalKopeks: 97, totalKopeks: 497 });
  assert.equal(payrollFund({ ...closed, additional_kopeks: null }).totalKopeks, null);
});

test('an unknown cap, direct accrual or reserve is never silently counted as zero', () => {
  for (const field of ['cap_kopeks', 'direct_kopeks', 'reserve_kopeks']) {
    assert.equal(payrollFund({ ...open, [field]: null }).totalKopeks, null);
  }
  assert.equal(payrollFund({ ...open, direct_kopeks: null, override_additional_kopeks: 0 }).totalKopeks, 400);
});

test('editing a manual accrual uses the original stage allowance and warns from the first excess kopek', () => {
  const manual = { ...first, kopeks: 13, direct_kopeks: 0, stage_kopeks: 13, override_kopeks: 13 };
  const payroll = { ...open, people: [manual, second], direct_kopeks: 960, total_kopeks: 1213 };
  assert.equal(previewExcessKopeks(payroll, 'a', 1160), 0);
  assert.equal(previewExcessKopeks(payroll, 'a', 1161), 1);
  assert.equal(previewExcessKopeks({ ...payroll, cap_kopeks: 950 }, 'a', 0), 10);
});

test('a new amount replaces the selected accrual, but cannot supply another worker’s missing data', () => {
  const unknown = { ...first, direct_kopeks: null, kopeks: null };
  const payroll = { ...open, people: [unknown, second], direct_kopeks: null, total_kopeks: null };
  assert.equal(previewExcessKopeks(payroll, 'a', 1161), 1);
  assert.equal(previewExcessKopeks(payroll, 'b', 9999), null);
  assert.equal(previewExcessKopeks({ ...open, people: [{ ...first, automatic_stage_kopeks: null }] }, 'a', 9999), null);
  assert.equal(previewExcessKopeks(open, 'a', null), null);
  assert.equal(previewExcessKopeks(open, 'reserve', 9999), null);
});

test('legacy edits replace the whole selected amount without subtracting a stage allowance', () => {
  const legacy = { ...open, formula_version: 1 };
  assert.equal(previewExcessKopeks(legacy, 'a', 680), 0);
  assert.equal(previewExcessKopeks(legacy, 'a', 681), 1);
  assert.equal(previewExcessKopeks({ ...legacy, total_kopeks: null }, 'a', 681), null);
});
