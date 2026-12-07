import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeActPayments } from '../src/act-payment-model.js';

const rows = [
  { channel: 'bank_byn', status: 'unpaid', amount_kopeks: 12345 },
  { channel: 'bank_byn', status: 'unpaid', amount_kopeks: 0 },
  { channel: 'bank_byn', status: 'unpaid', amount_kopeks: null },
  { channel: 'bank_byn', status: 'paid', amount_kopeks: 25000 },
  { channel: 'bank_byn', status: 'unknown', amount_kopeks: 45000 },
  { channel: 'cash', status: 'unpaid', amount_kopeks: 100 },
  { channel: 'unknown', status: 'unknown', amount_kopeks: null },
];

test('bank debt sums explicitly unpaid amounts and counts unknown prices separately from zero', () => {
  assert.deepEqual(summarizeActPayments(rows, 'bank_byn'), {
    relevant: rows.slice(0, 5), unpaidTotal: 12345, unpaidCount: 3, unpaidMissing: 1, unmarked: 1,
  });
});

test('the chosen payment channel scopes both the rows and debt summary', () => {
  assert.deepEqual(summarizeActPayments(rows, 'all'), {
    relevant: rows, unpaidTotal: 12445, unpaidCount: 4, unpaidMissing: 1, unmarked: 2,
  });
  assert.deepEqual(summarizeActPayments(rows, 'other'), {
    relevant: [], unpaidTotal: 0, unpaidCount: 0, unpaidMissing: 0, unmarked: 0,
  });
});
