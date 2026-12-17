import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeActPayments } from '../src/act-payment-model.js';
import { money } from '../src/pay-model.ts';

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
    relevant: rows.slice(0, 5), unpaidTotal: 12345n, unpaidCount: 3, unpaidMissing: 1, unmarked: 1,
  });
});

test('the chosen payment channel scopes both the rows and debt summary', () => {
  assert.deepEqual(summarizeActPayments(rows, 'all'), {
    relevant: rows, unpaidTotal: 12445n, unpaidCount: 4, unpaidMissing: 1, unmarked: 2,
  });
  assert.deepEqual(summarizeActPayments(rows, 'other'), {
    relevant: [], unpaidTotal: 0n, unpaidCount: 0, unpaidMissing: 0, unmarked: 0,
  });
});

test('adding individually safe act amounts preserves the final kopek beyond the safe integer range', () => {
  const amounts = [Number.MAX_SAFE_INTEGER, 2].map(amount_kopeks => ({ ...rows[0], amount_kopeks }));
  const summary = summarizeActPayments(amounts, 'all');
  assert.equal(summary.unpaidTotal, BigInt(Number.MAX_SAFE_INTEGER) + 2n);
  assert.equal(money(summary.unpaidTotal).replaceAll(/\s/g, ''), '90071992547409,93BYN');
});

test('unsafe source amounts are unknown, and an exact negative kopek retains its sign', () => {
  const summary = summarizeActPayments([{ ...rows[0], amount_kopeks: Number.MAX_SAFE_INTEGER + 1 }], 'all');
  assert.equal(summary.unpaidMissing, 1);
  assert.equal(summary.unpaidTotal, 0n);
  assert.match(money(-1n), /^-0,01\s+BYN$/);
  assert.equal(money(125n), money(125));
});
