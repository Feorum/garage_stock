import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createWorkbookExport } from '../supabase/functions/garage-workbook-export/handler.js';

const projectRef = 'abcdefghijklmnopqrst';
const entry = `https://${projectRef}.supabase.co/functions/v1/garage-workbook-export`;
const syntheticKey = 'test-service-role-key';
const token = 'ab'.repeat(32);
const boundSnapshot = {
  project_ref: projectRef, installation_id: '9f000000-0000-4000-8000-000000000001',
  owner_uuid: '9f000000-0000-4000-8000-000000000002', month: '2026-12',
  snapshot: { month: '2026-12', visits: [], acts: [], receipts: [], payouts: [] },
};

function makeHandler(fetchImpl, supabaseUrl = `https://${projectRef}.supabase.co`) {
  return createWorkbookExport({ supabaseUrl, serviceRoleKey: syntheticKey, fetchImpl });
}

function request(value = token, options = {}) {
  return new Request(options.url ?? entry, {
    method: options.method ?? 'POST', body: options.body, duplex: 'half',
    headers: { ...(value === null ? {} : { 'x-garage-export-token': value }), ...options.headers },
  });
}

test('malformed machine tokens and caller-selected method, query or body do not reach the RPC', async () => {
  let calls = 0;
  const handler = makeHandler(async () => { calls++; throw new Error('RPC must not be called'); });
  for (const invalid of [null, '', token.toUpperCase(), 'z'.repeat(64), token.slice(1), token + '0', token.replace('ab', 'a b')]) {
    const response = await handler(request(invalid));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  assert.equal((await handler(request(token, { method: 'GET' }))).status, 405);
  assert.equal((await handler(request(token, { url: entry + '?month=2026-11' }))).status, 400);
  assert.equal((await handler(request(token, { body: '{"month":"2026-11"}' }))).status, 400);
  assert.equal(calls, 0);
});

test('only the fixed upstream RPC receives the digest and service credentials, and the reply is not cacheable', async () => {
  const handler = makeHandler(async (url, options) => {
    assert.equal(url, `https://${projectRef}.supabase.co/rest/v1/rpc/garage_xlsx_december_snapshot`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.headers.Authorization, `Bearer ${syntheticKey}`);
    assert.equal(options.headers.apikey, syntheticKey);
    assert.deepEqual(JSON.parse(options.body), { p_token_hash: createHash('sha256').update(token).digest('hex') });
    assert.equal(options.body.includes(token), false);
    return Response.json({ ...boundSnapshot, internal: 'must not escape the service' });
  });
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await response.json(), boundSnapshot);
});

test('a gateway may deliver a zero-length stream for a bodyless request', async () => {
  const handler = makeHandler(async () => Response.json(boundSnapshot));
  const empty = new ReadableStream({ start(controller) { controller.close(); } });
  const response = await handler(request(token, { body: empty, headers: { 'Content-Length': '0' } }));
  assert.equal(response.status, 200);
  const nonempty = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([0])); } });
  const denied = await handler(request(token, { body: nonempty, headers: { 'Content-Length': '0' } }));
  assert.equal(denied.status, 400);
});

test('unauthorized, mismatched and unavailable upstream responses are sanitized and fail closed', async () => {
  const denial = await makeHandler(async () => Response.json({ code: '42501', details: syntheticKey }, { status: 403 }))(request());
  assert.equal(denial.status, 401);
  assert.deepEqual(await denial.json(), { error: 'unauthorized' });
  for (const wrong of [
    { ...boundSnapshot, project_ref: 'zzzzzzzzzzzzzzzzzzzz' }, { ...boundSnapshot, month: '2027-01' },
    { ...boundSnapshot, owner_uuid: null }, { ...boundSnapshot, snapshot: { ...boundSnapshot.snapshot, acts: null } },
  ]) {
    const response = await makeHandler(async () => Response.json(wrong))(request());
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'export_unavailable' });
  }
  const thrown = await makeHandler(async () => { throw new Error(syntheticKey); })(request());
  assert.equal(thrown.status, 502);
  assert.deepEqual(await thrown.json(), { error: 'export_unavailable' });
  const badUrl = await makeHandler(async () => { throw new Error('must not fetch'); }, `https://${projectRef}.supabase.co/not-root`)(request());
  assert.equal(badUrl.status, 503);
});
