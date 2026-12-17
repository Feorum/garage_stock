import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { vite } from './app-modules.mjs';

const { createCashSubmission, createReceiptSubmission } = await vite.ssrLoadModule('/src/finance-submission.ts');

function payment() {
  return {
    p_received_on: '2026-01-03', p_amount_kopeks: 5001, p_confirm_alfort: true,
    p_lines: [{ order_id: 'first', expected_version: 0, amount_kopeks: 5000 },
      { order_id: 'second', expected_version: 4, amount_kopeks: 1 }],
  };
}

test('lost and mismatched acknowledgements only permit replay of the exact selected acts', async () => {
  const calls = [];
  const client = { rpc(name, args) {
    calls.push({ name, args: structuredClone(args) });
    if (calls.length === 1) return { error: { code: 'NETWORK' } };
    if (calls.length === 2) return { data: 'another-request' };
    return { data: args.p_request_id };
  } };
  let updates = 0;
  const commands = createReceiptSubmission(client, new AbortController().signal, () => updates++);
  const original = payment();
  commands.submit(original);
  commands.submit(payment());
  original.p_lines[0].amount_kopeks = 1200;
  await setImmediate();
  const lost = commands.get();
  assert.equal(lost.state, 'unknown');
  commands.clear(lost);
  commands.submit(payment());
  assert.equal(calls.length, 1);
  commands.retry(lost);
  commands.retry(lost);
  await setImmediate();
  assert.equal(commands.get().state, 'unknown');
  assert.equal(calls.length, 2);
  commands.retry(commands.get());
  await setImmediate();
  assert.equal(commands.get().state, 'saved');
  assert.equal(updates, 3);
  assert.equal(calls[0].name, 'garage_save_alfort_receipt');
  assert.deepEqual(calls[0].args.p_lines, payment().p_lines);
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(calls[2], calls[0]);
  commands.clear(commands.get());
  assert.equal(commands.get(), null);
});

test('receipt and payout are independent and late results cannot publish to another owner session', async () => {
  const reply = Promise.withResolvers();
  const active = new AbortController();
  const client = { rpc: () => reply.promise };
  let updates = 0;
  const receipts = createReceiptSubmission(client, active.signal, () => updates++);
  const payouts = createCashSubmission(client, active.signal);
  receipts.submit(payment());
  payouts.submit({ p_kind: 'mechanic', p_amount_kopeks: 123 }, { order: null, mechanic: null, query: '' });
  const request = receipts.get().args.p_request_id;
  assert.notEqual(payouts.get().args.p_request_id, request);
  active.abort();
  const next = createReceiptSubmission(client, new AbortController().signal, () => updates++);
  reply.resolve({ data: request });
  await setImmediate();
  assert.equal(receipts.get(), null);
  assert.equal(payouts.get(), null);
  assert.equal(next.get(), null);
  assert.equal(updates, 0);
});

test('a stale version rejection permits a new request only after the owner reselects the acts', async () => {
  const client = { rpc: () => ({ error: { code: '40001' } }) };
  const commands = createReceiptSubmission(client, new AbortController().signal, () => {});
  commands.submit(payment());
  await setImmediate();
  const rejected = commands.get();
  assert.equal(rejected.state, 'rejected');
  commands.retry(rejected);
  assert.equal(commands.get(), rejected);
  commands.clear(rejected);
  const corrected = payment();
  corrected.p_lines[1].expected_version++;
  commands.submit(corrected);
  assert.notEqual(commands.get().args.p_request_id, rejected.args.p_request_id);
});
