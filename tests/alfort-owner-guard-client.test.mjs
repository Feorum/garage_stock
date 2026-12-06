import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { invokeOwnerGuard, ownerGuardConfig } from '../supabase/functions/alfort-direct/owner-guard.ts';

const guard = { url: 'https://script.google.com/macros/s/AKfycbx_fixture_deployment_00000/exec', key: 'a7'.repeat(32) };
const request = {
  action: 'protect', book: 'synthetic-only-alfort-sheet', gid: '1349432906',
  nonce: '480298f6-ad2f-4efb-9819-d8f8a67a325e', id: 304,
};
const reply = status => Response.json({
  status, action: request.action, nonce: request.nonce, id: request.id,
});

test('only the configured deployment receives the signed guard operation', async () => {
  const out = 'https://script.googleusercontent.com/macros/echo?user_content_key=one-use';
  const calls = [];
  const result = await invokeOwnerGuard(ownerGuardConfig(guard), request, async (url, params) => {
    calls.push(url);
    if (url === guard.url) {
      assert.equal(params.method, 'POST');
      assert.equal(params.redirect, 'manual');
      const { signature, issued, ...operation } = JSON.parse(params.body);
      assert.deepEqual(operation, request);
      assert.ok(Math.abs(Date.now() - issued) < 1000);
      const payload = ['garage-alfort-owner-guard/v1', request.action, request.book, request.gid,
        request.nonce, request.id, issued].join('\n');
      assert.equal(signature, createHmac('sha256', Buffer.from(guard.key, 'hex')).update(payload).digest('hex'));
      return Response.redirect(out, 302);
    }
    assert.equal(url, out);
    assert.equal(params.method, 'GET');
    assert.equal(params.body, undefined);
    assert.equal(params.headers, undefined);
    return reply('ok');
  });
  assert.equal(result, true);
  assert.deepEqual(calls, [guard.url, out]);
});

test('a different origin, malformed reply, or another nonce keeps the guard outcome uncertain', async () => {
  for (const response of [
    Response.redirect('https://unrelated.invalid/macros/echo', 302),
    Response.json({ status: 'ok', action: request.action, id: request.id, nonce: 'different' }),
    reply('uncertain'),
    new Response('Error from an unavailable host', { status: 503 }),
  ]) {
    let calls = 0;
    await assert.rejects(invokeOwnerGuard(guard, request, async () => {
      calls++;
      return response;
    }), { message: 'alfort_owner_guard_uncertain' });
    assert.equal(calls, 1);
  }
  assert.equal(await invokeOwnerGuard(guard, request, async () => reply('refused')), false);
  assert.equal(ownerGuardConfig(null), undefined);
  assert.throws(() => ownerGuardConfig({ ...guard, url: guard.url + '?extra=true' }), /alfort_guard_config_invalid/);
});
