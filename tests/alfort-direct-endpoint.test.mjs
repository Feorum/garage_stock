import assert from 'node:assert/strict';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import test from 'node:test';
import { createDirectHandler } from '../supabase/functions/alfort-direct/handler.ts';

const ticket = 'e09dffaf-c62a-4a56-a38d-757c9f69be68';
const worker = 'ec92a1fa-3f3c-4c7f-9f75-b148f3e99db8';
const book = '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U';
const request = body => new Request('https://fixture.invalid', { method: 'POST', body: JSON.stringify(body) });

test('direct worker consumes one ticket and provisions an encrypted-storage credential without returning it', async () => {
  const calls = [];
  let first = true;
  const handler = createDirectHandler({
    supabaseUrl: 'https://db.invalid', serviceRoleKey: 'fixture-only',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://db.invalid/rest/v1/rpc/garage_alfort_direct');
      const { p_action, p_token, p_data } = JSON.parse(options.body);
      calls.push(p_action);
      if (p_action === 'claim') {
        assert.equal(p_token, ticket);
        if (!first) return Response.json(null);
        first = false;
        return Response.json({
          kind: 'provision', book, gid: '1349432906', worker, journal: null,
          owner_email: 'owner@example.test',
          service_email: 'garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com',
        });
      }
      assert.equal(p_token, worker);
      if (p_action === 'provision') {
        assert.match(p_data.private_key, /^-----BEGIN PRIVATE KEY-----/);
        assert.ok(new X509Certificate(p_data.certificate).checkPrivateKey(
          createPrivateKey(p_data.private_key)));
      } else {
        assert.equal(p_action, 'finish');
        assert.deepEqual(p_data, { ok: true, updated: 0, code: 'direct_ok' });
      }
      return Response.json(true);
    },
  });
  let result = await handler(request({ ticket, url: 'https://unrelated.invalid' }));
  assert.equal(result.status, 400);
  assert.deepEqual(calls, []);
  result = await handler(request({ ticket }));
  assert.equal(result.status, 204);
  assert.equal(await result.text(), '');
  result = await handler(request({ ticket }));
  assert.equal(result.status, 204);
  assert.deepEqual(calls, ['claim', 'provision', 'finish', 'claim']);
});

test('probe jobs refuse the linked workbook before obtaining a Google credential', async () => {
  const calls = [];
  const handler = createDirectHandler({
    supabaseUrl: 'https://db.invalid', serviceRoleKey: 'fixture-only',
    fetchImpl: async (_, options) => {
      const { p_action, p_data } = JSON.parse(options.body);
      calls.push(p_action);
      if (p_action === 'claim') return Response.json({
        kind: 'probe', book, gid: '1349432906', worker,
        owner_email: 'owner@example.test',
        service_email: 'garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com',
      });
      assert.equal(p_action, 'finish');
      assert.deepEqual(p_data, { ok: false, updated: 0, code: 'direct_invalid_target' });
      return Response.json(true);
    },
  });
  assert.equal((await handler(request({ ticket }))).status, 503);
  assert.deepEqual(calls, ['claim', 'finish']);
});
