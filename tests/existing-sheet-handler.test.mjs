// Synthetic boundary tests. No Google or Supabase requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPullHandler, readGoogleCsv } from '../supabase/functions/pull-manager-sheets/handler.ts';

const SECRET = 'synthetic_private_schedule_01234567890123456789';
const READER = 'synthetic_private_source_01234567890123456789';
const SERVICE = 'synthetic_service_role_key';
const SOURCE = '11111111-1111-4111-8111-111111111111';
const LEASE = '22222222-2222-4222-8222-222222222222';
const SHEET = 'SyntheticCopyWorkbook0000000000001';
const URL = 'https://db.example.invalid';
const EDGE = 'https://edge.example.invalid/functions/v1/pull-manager-sheets';
const HEADER = 'Столбец 1,День,Менеджер,Автомобиль,VIN,Цвет,Оклейка,Тонировка,Готовность,Примечание';
const ALFORT_GID = '1349432906';
const ALFORT_HEADER = Array.from({ length: 12 }, (_, index) => `Столбец ${index + 1}`).join(',') + '\r\n'
  + HEADER.replace(/Примечание$/, 'Место,Дата выдачи авто,Примечание');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const feed = overrides => ({ source_id: SOURCE, spreadsheet_id: SHEET, sheet_gid: '12345', adapter: 'alfort_v1',
  version: 1, lease_token: LEASE, credential: READER, state: {}, summary: {}, review: [], ...overrides });
function setup(options = {}) {
  const calls = [];
  const handler = createPullHandler({ supabaseUrl: URL, serviceRoleKey: SERVICE, schedulerSecret: SECRET,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      const name = String(url).split('/').pop();
      if (String(url).startsWith('https://docs.google.com/')) return new Response(options.csv ?? HEADER, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      if (name === 'garage_acquire_sheet_pulls') return json(options.feeds ?? [feed()]);
      if (name === 'garage_acquire_sheet_reader') return options.authError ? json({ code: '42501', message: 'PRIVATE_DATABASE_TRACE' }, 403) : json(options.readerFeed === null ? null : options.readerFeed || feed());
      if (['garage_capture_manager_rows', 'garage_capture_alfort_notes'].includes(name)) {
        const args = JSON.parse(init.body);
        return options.captureError ? json({ message: 'PRIVATE_DATABASE_TRACE' }, 500)
          : json({ version: args.p_expected_version, owner_managed_rows: [], owner_managed_keys: [],
            owner_managed_observations: [], intakes_count: args.p_rows.length, ...options.captureBindings });
      }
      if (name === 'garage_checkpoint_sheet_pull' || name === 'garage_commit_sheet_pull') return json({ version: JSON.parse(init.body).p_expected_version + 1 });
      throw new Error('Unexpected request ' + String(url));
    } });
  return { handler, calls };
}
function request(body = {}, route = '', auth = SECRET) {
  return new Request(EDGE + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
}
async function safe(response) {
  const text = await response.text();
  for (const privateValue of [SECRET, READER, SERVICE, SHEET, SOURCE, 'PRIVATE_DATABASE_TRACE']) assert.ok(!text.includes(privateValue));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return JSON.parse(text);
}

test('requires the private scheduler credential before acquiring any source', async () => {
  for (const value of ['', 'wrong', SERVICE, `${SOURCE}.${READER}`]) {
    const { handler, calls } = setup();
    const response = await handler(request({}, '', value));
    assert.equal(response.status, 401); await safe(response); assert.equal(calls.length, 0);
  }
});
test('the schedule accepts no caller supplied URLs, source IDs, query keys or payloads', async () => {
  for (const body of [{ url: 'https://example.invalid/' }, { source_id: SOURCE }, null, [], '{bad', { x: 'x'.repeat(1500) }]) {
    const { handler, calls } = setup(); const response = await handler(request(body));
    assert.equal(response.status, 400); await safe(response); assert.equal(calls.length, 0);
  }
  const { handler, calls } = setup();
  assert.equal((await handler(request({}, '?credential=' + SECRET))).status, 404); assert.equal(calls.length, 0);
});
test('Google fetch has no database/source credentials and is bound to a known export URL', async () => {
  const { handler, calls } = setup(); const response = await handler(request());
  assert.equal(response.status, 200); assert.deepEqual(await safe(response), { status: 'checked', checked: 1, failed: 0 });
  const google = calls.find(call => call.url.startsWith('https://docs.google.com/'));
  assert.equal(google.url, `https://docs.google.com/spreadsheets/d/${SHEET}/export?format=csv&gid=12345`);
  assert.deepEqual(google.init.headers, { Accept: 'text/csv' }); assert.equal(google.init.redirect, 'manual');
  for (const call of calls.filter(call => call.url.startsWith(URL))) {
    assert.equal(call.init.headers.Authorization, 'Bearer ' + SERVICE);
    assert.equal(call.init.headers.apikey, SERVICE);
  }
});
test('private-reader snapshots require a bound source credential and never fetch Google anonymously', async () => {
  const { handler, calls } = setup();
  const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: '12345', csv: HEADER }, '/source', `${SOURCE}.${READER}`));
  assert.equal(response.status, 200); await safe(response);
  assert.ok(!calls.some(call => call.url.startsWith('https://docs.google.com/')));
  const acquire = calls.find(call => call.url.endsWith('garage_acquire_sheet_reader'));
  assert.deepEqual(JSON.parse(acquire.init.body), { p_source_id: SOURCE, p_secret: READER, p_spreadsheet_id: SHEET, p_sheet_gid: '12345' });
});
test('private-reader invalid credentials cannot reveal DB errors or acquire another workbook', async () => {
  const { handler } = setup({ authError: true });
  const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: '12345', csv: HEADER }, '/source', `${SOURCE}.${READER}`));
  assert.equal(response.status, 401); await safe(response);
  for (const body of [{ spreadsheet_id: SHEET, sheet_gid: '12345', csv: HEADER, url: 'https://example.invalid' }, { csv: HEADER }, { spreadsheet_id: SHEET, sheet_gid: '12345', csv: 123 }]) {
    const { handler, calls } = setup();
    assert.equal((await handler(request(body, '/source', `${SOURCE}.${READER}`))).status, 400); assert.equal(calls.length, 0);
  }
});
test('an overlapping private reader receives a safe busy acknowledgement', async () => {
  const { handler, calls } = setup({ readerFeed: null });
  const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: '12345', csv: HEADER }, '/source', `${SOURCE}.${READER}`));
  assert.deepEqual(await safe(response), { status: 'busy', checked: 0, failed: 0 }); assert.equal(calls.length, 1);
});
test('bound ALFORT returns only the read-only acknowledgement and saves the separate source flag and fields', async () => {
  const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID }) });
  const csv = ALFORT_HEADER + '\r\n21.02.2040,#REF!,Synthetic dispatcher,S50,TEST0000000000001,Synthetic colour,W01,,TRUE,Альфорт,Ожидается после обеда,Synthetic note';
  const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: ALFORT_GID, csv, protocol: 'alfort_v1' }, '/source', `${SOURCE}.${READER}`));
  assert.equal(response.status, 200);
  assert.deepEqual(await safe(response), { status: 'checked', checked: 1, failed: 0, protocol: 'alfort_v1', mode: 'read_only',
    diagnostic: 'ALFORT_READ_ONLY' });
  assert.ok(calls.every(call => !/garage_(?:sheet_feedback|sync_manager_comments|ingest_sheet)$/.test(call.url)));
  const captured = JSON.parse(calls.find(call => call.url.endsWith('garage_capture_manager_rows')).init.body).p_rows[0];
  assert.equal(captured.row_number, 3);
  assert.equal(captured.raw.profile, 'alfort_v1');
  assert.equal(Object.hasOwn(captured.raw, 'wrapping_note'), false);
  assert.equal(Object.hasOwn(captured.raw, 'tint_note'), false);
  assert.deepEqual([captured.raw.completion, captured.raw.location, captured.raw.handover, captured.raw.notes],
    ['TRUE', 'Альфорт', 'Ожидается после обеда', 'Synthetic note']);
  const committed = JSON.parse(calls.find(call => call.url.endsWith('garage_commit_sheet_pull')).init.body);
  assert.equal(committed.p_summary.alfort_read_only, 1);
});

const ALFORT_NOTE_TIME = '2026-12-06T10:00:00.123Z';
const ALFORT_NOTE_CSV = ALFORT_HEADER
  + '\r\n21.02.2040,,Synthetic dispatcher,S50,TEST0000000000001,,W01,,TRUE,Альфорт,,"First\nrow"'
  + '\r\n,,,,,,,,FALSE,,,'
  + '\r\n22.02.2040,,Synthetic dispatcher,S50,TEST0000000000002,,,,FALSE,Виталик,,';
const ALFORT_NOTE_REQUEST = {
  spreadsheet_id: SHEET, sheet_gid: ALFORT_GID, csv: ALFORT_NOTE_CSV,
  protocol: 'alfort_v1', notes_read_at: ALFORT_NOTE_TIME,
};
const noteRequest = overrides => request({ ...ALFORT_NOTE_REQUEST, ...overrides }, '/source', `${SOURCE}.${READER}`);

test('bound ALFORT captures exact G/H notes by physical CSV row, including a note on a blank value', async () => {
  const gift = 'в подарок\n"Синтетическая заметка"';
  const wrapping = ' Синтетическая заметка ';
  const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID }) });
  const result = await handler(noteRequest({ cell_notes: [[5, wrapping, gift], [4, '', 'No order'], [3, gift, '']] }));
  assert.equal(result.status, 200);
  assert.deepEqual(await safe(result), { status: 'checked', checked: 1, failed: 0, protocol: 'alfort_v1',
    mode: 'read_only', diagnostic: 'ALFORT_READ_ONLY' });
  assert.ok(calls.every(call => !/garage_(?:capture_manager_rows|sheet_feedback|sync_manager_comments|ingest_sheet)$/.test(call.url)));
  const capture = JSON.parse(calls.find(call => call.url.endsWith('garage_capture_alfort_notes')).init.body);
  assert.equal(capture.p_notes_read_at, ALFORT_NOTE_TIME);
  assert.equal(capture.p_source_id, SOURCE);
  assert.equal(capture.p_lease_token, LEASE);
  assert.equal(capture.p_expected_version, 1);
  assert.deepEqual(capture.p_rows.map(row => [row.row_number, row.raw.wrapping, row.raw.tint, row.raw.wrapping_note, row.raw.tint_note]),
    [[3, 'W01', '', gift, ''], [5, '', '', wrapping, gift]]);
  assert.ok(capture.p_rows.every(row => row.suggested_tasks.length === 0));
  assert.ok(capture.p_rows[1].issues.includes('NO_APPROVED_TASKS'));
  for (const call of calls.filter(call => !call.url.endsWith('garage_capture_alfort_notes'))) {
    assert.ok(!call.init.body.includes('в подарок'));
  }
});

test('ALFORT changes in cell notes do not change the order fingerprint or suggested tasks', async () => {
  const csv = ALFORT_HEADER + '\r\n21.02.2040,,Synthetic dispatcher,S50,TEST0000000000001,,W01,,FALSE,Альфорт,,';
  const results = [];
  for (const cell_notes of [undefined, [[3, 'W05 100 USD', 'в подарок']], []]) {
    const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID }) });
    const result = await handler(noteRequest({ csv, cell_notes, notes_read_at: cell_notes ? ALFORT_NOTE_TIME : undefined }));
    assert.equal(result.status, 200);
    assert.ok(calls.every(call => !/garage_(?:sheet_feedback|sync_manager_comments|ingest_sheet)$/.test(call.url)));
    const capture = JSON.parse(calls.find(call => /garage_capture_(?:manager_rows|alfort_notes)$/.test(call.url)).init.body);
    const checkpoint = JSON.parse(calls.find(call => call.url.endsWith('garage_checkpoint_sheet_pull')).init.body);
    const saved = checkpoint.p_state.entries['2040-02-21|TEST0000000000001'];
    const [row] = capture.p_rows;
    results.push({ inputHash: saved.candidate.input_hash, order: row.suggested_order, tasks: row.suggested_tasks, issues: row.issues });
    if (cell_notes?.length === 0) {
      assert.deepEqual([row.raw.wrapping_note, row.raw.tint_note], ['', '']);
    }
    assert.ok(!JSON.stringify(checkpoint).includes('в подарок'));
  }
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], results[2]);
});

test('ALFORT rejects malformed, misplaced, unpaired and oversized cell note observations', async () => {
  for (const invalid of [
    {},
    { cell_notes: [], notes_read_at: undefined },
    { cell_notes: [], notes_read_at: '2026-02-30T00:00:00.000Z' },
    { cell_notes: [], notes_read_at: 'unknown' },
    { cell_notes: [], protocol: undefined },
    { cell_notes: [], protocol: 'feedback_v1' },
    { cell_notes: [], sheet_gid: '12345' },
    { cell_notes: null },
    { cell_notes: [[2, 'header', '']] },
    { cell_notes: [[6, 'outside snapshot', '']] },
    { cell_notes: [['3', 'not an integer row', '']] },
    { cell_notes: [[3, '', ''], [3, '', 'duplicate']] },
    { cell_notes: [[3, 'missing field']] },
    { cell_notes: [[3, '', '', 'extra']] },
    { cell_notes: [[3, '', false]] },
    { cell_notes: [[3, '\u0000', '']] },
    { cell_notes: [[3, '\ud800', '']] },
    { cell_notes: [[3, 'я'.repeat(262145), '']] },
  ]) {
    const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID }) });
    const result = await handler(noteRequest(invalid));
    assert.equal(result.status, 400);
    assert.deepEqual(await safe(result), { status: 'invalid_request' });
    assert.equal(calls.length, 0);
  }
  for (const readerFeed of [feed({ sheet_gid: '12345' }), feed({ sheet_gid: ALFORT_GID, spreadsheet_id: 'OtherSyntheticWorkbook' })]) {
    const { handler, calls } = setup({ readerFeed });
    const result = await handler(noteRequest({ cell_notes: [] }));
    assert.equal(result.status, 503);
    assert.deepEqual(calls.map(call => call.url.split('/').pop()), ['garage_acquire_sheet_reader']);
  }
});

test('installed feedback_v1 reader delivers A:L with zero write commands or dropdown updates', async () => {
  const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID }) });
  const csv = ALFORT_HEADER + '\r\n21.02.2040,,Synthetic,S50,TEST0000000000001,,W01,,TRUE,Альфорт,Позже,Сверить, ';
  const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: ALFORT_GID, csv, protocol: 'feedback_v1' }, '/source', `${SOURCE}.${READER}`));
  assert.equal(response.status, 200);
  assert.deepEqual(await safe(response), { status: 'checked', checked: 1, failed: 0, protocol: 'feedback_v1',
    feedback: [], mode: 'read_only', diagnostic: 'ALFORT_READ_ONLY' });
  assert.ok(calls.every(call => !/garage_(?:sheet_feedback|sync_manager_comments|ingest_sheet)$/.test(call.url)));
  const raw = JSON.parse(calls.find(call => call.url.endsWith('garage_capture_manager_rows')).init.body).p_rows[0].raw;
  assert.deepEqual([raw.location, raw.handover, raw.notes], ['Альфорт', 'Позже', 'Сверить']);
});

test('ALFORT rejects legacy feedback even if its CSV is downgraded to legacy headers', async () => {
  for (const csv of [HEADER, ALFORT_HEADER + ',Extra']) {
    const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID, summary: { feedback_pending: 9 } }) });
    const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: ALFORT_GID, csv, protocol: 'feedback_v1' }, '/source', `${SOURCE}.${READER}`));
    assert.equal(response.status, 409);
    const body = await safe(response);
    assert.equal(body.diagnostic, 'ALFORT_FEEDBACK_DISABLED');
    assert.equal(Object.hasOwn(body, 'feedback'), false);
    assert.equal(Object.hasOwn(body, 'vehicle_choices'), false);
    assert.deepEqual(calls.map(call => call.url.split('/').pop()), ['garage_acquire_sheet_reader', 'garage_commit_sheet_pull']);
    const committed = JSON.parse(calls.at(-1).init.body);
    assert.deepEqual(committed.p_summary, { alfort_read_only: 1 });
    assert.equal(committed.p_error_code, 'ALFORT_FEEDBACK_DISABLED');
  }
});

test('ALFORT format drift never falls back to legacy or checkpoints a pending snapshot', async () => {
  for (const csv of [HEADER, ALFORT_HEADER + '\r\n,,,,,,,,,,,,Synthetic extra column']) {
    const { handler, calls } = setup({ readerFeed: feed({ sheet_gid: ALFORT_GID }) });
    const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: ALFORT_GID, csv, protocol: 'alfort_v1' }, '/source', `${SOURCE}.${READER}`));
    assert.equal(response.status, 503);
    assert.equal((await safe(response)).status, 'attention');
    assert.deepEqual(calls.map(call => call.url.split('/').pop()), ['garage_acquire_sheet_reader', 'garage_commit_sheet_pull']);
    assert.equal(JSON.parse(calls.at(-1).init.body).p_error_code, 'SHEET_FORMAT_CHANGED');
  }
});

test('malformed CSV records a format error and preserves prior private review', async () => {
  const previousReview = [{ row_number: 2, source_key: null, reason_codes: ['INVALID_VIN'], vehicle: 'Synthetic' }];
  const { handler, calls } = setup({ csv: '<html>Sign in</html>', feeds: [feed({ summary: { completed: 9 }, review: previousReview })] });
  const response = await handler(request()); assert.equal(response.status, 503); await safe(response);
  const commit = JSON.parse(calls.find(call => call.url.endsWith('garage_commit_sheet_pull')).init.body);
  assert.equal(commit.p_error_code, 'SHEET_FORMAT_CHANGED'); assert.deepEqual(commit.p_review, previousReview);
  assert.equal(commit.p_summary.completed, 9);
});
test('failed reads merge repeated delivery reviews without growing duplicate rows', async () => {
  const key = '2026-11-13|TEST0000000000001';
  const previousReview = [{ row_number: 2, source_key: key, reason_codes: ['ORDER_CHANGED'], vehicle: 'S50', planned_date: '2026-11-13' }];
  const state = { schema_version: 1, entries: { [key]: { source_key: key, vin: 'TEST0000000000001', planned_date: '2026-11-13',
    row_number: 2, vehicle: 'S50', origin: 'request', blocked: { input_hash: 'synthetic', code: 'ORDER_CHANGED', permanent: true } } } };
  const { handler, calls } = setup({ csv: '<html>Sign in</html>', feeds: [feed({ state, review: previousReview })] });
  await handler(request());
  const result = JSON.parse(calls.find(call => call.url.endsWith('garage_commit_sheet_pull')).init.body);
  assert.equal(result.p_review.length, 1); assert.deepEqual(result.p_review[0].reason_codes, ['ORDER_CHANGED']);
});
test('the first valid private read records a candidate without publishing an unfinished selection', async () => {
  const csv = HEADER + '\r\n13.11.2026,,Synthetic manager,S50,TEST0000000000001,Grey,W01,,FALSE,';
  const { handler, calls } = setup();
  const response = await handler(request({ spreadsheet_id: SHEET, sheet_gid: '12345', csv }, '/source', `${SOURCE}.${READER}`));
  assert.equal(response.status, 200);
  assert.ok(calls.some(call => call.url.endsWith('garage_checkpoint_sheet_pull')));
  assert.ok(!calls.some(call => call.url.endsWith('garage_ingest_sheet')));
  const result = JSON.parse(calls.find(call => call.url.endsWith('garage_commit_sheet_pull')).init.body);
  assert.equal(result.p_summary.awaiting_stability, 1);
  assert.ok(calls.findIndex(call=>call.url.endsWith('garage_capture_manager_rows'))
    < calls.findIndex(call=>call.url.endsWith('garage_checkpoint_sheet_pull')));
});

test('unfinished free writing is captured privately with missing identity and no approved tasks', async () => {
  const csv=HEADER+'\r\n 23.11 ,, Synthetic manager ,,,,,Custom work,,FALSE,Private source note';
  const {handler,calls}=setup();
  const response=await handler(request({spreadsheet_id:SHEET,sheet_gid:'12345',csv},'/source',`${SOURCE}.${READER}`));
  const body=await safe(response); assert.equal(response.status,200);
  assert.ok(!JSON.stringify(body).includes('Private source note'));
  const capture=JSON.parse(calls.find(call=>call.url.endsWith('garage_capture_manager_rows')).init.body);
  assert.equal(capture.p_source_id,SOURCE); assert.equal(capture.p_lease_token,LEASE); assert.equal(capture.p_expected_version,1);
  assert.equal(capture.p_rows.length,1); assert.equal(capture.p_rows[0].source_key,null);
  assert.equal(capture.p_rows[0].raw.date,' 23.11 ');
  assert.ok(capture.p_rows[0].issues.includes('NO_APPROVED_TASKS'));
  assert.ok(!calls.some(call=>call.url.endsWith('garage_ingest_sheet')));
});

test('failed or mismatched intake capture prevents both new requests and prior pending replay', async () => {
  const key='2026-11-13|TEST0000000000001', external='33333333-3333-4333-8333-333333333333';
  const state={schema_version:1,entries:{[key]:{source_key:key,vin:'TEST0000000000001',planned_date:'2026-11-13',
    vehicle:'S50',row_number:2,origin:'request',external_order_id:external,pending:{input_hash:'synthetic',task_ids:{},attempts:0,
      payload:{external_order_id:external,submission_id:'44444444-4444-4444-8444-444444444444'}}}}};
  const csv=HEADER+'\r\n13.11.2026,,Synthetic manager,S50,TEST0000000000001,Grey,W01,,FALSE,';
  for (const options of [{captureError:true},{captureBindings:{version:99}}, {captureBindings:{owner_managed_rows:[88]}}]) {
    const {handler,calls}=setup({...options,csv,feeds:[feed({state})]});
    const response=await handler(request()); assert.equal(response.status,503); await safe(response);
    assert.ok(!calls.some(call=>call.url.endsWith('garage_ingest_sheet')));
    assert.ok(!calls.some(call=>call.url.endsWith('garage_checkpoint_sheet_pull')));
  }
});

test('authoritative Owner keys from capture suppress the current automatic request', async () => {
  const csv=HEADER+'\r\n13.11.2026,,Synthetic manager,S50,TEST0000000000001,Grey,W01,,FALSE,';
  const {handler,calls}=setup({csv,captureBindings:{owner_managed_keys:['2026-11-13|TEST0000000000001'],owner_managed_rows:[2]}});
  const response=await handler(request()); assert.equal(response.status,200); await safe(response);
  assert.ok(calls.some(call=>call.url.endsWith('garage_capture_manager_rows')));
  assert.ok(!calls.some(call=>call.url.endsWith('garage_ingest_sheet')));
  assert.ok(!calls.some(call=>call.url.endsWith('garage_checkpoint_sheet_pull')));
});
test('CSV redirects are confined to HTTPS Google export infrastructure', async () => {
  for (const location of ['https://attacker.invalid/collect', 'http://docs.google.com/', 'https://docs.google.com.attacker.invalid/', 'https://user:pass@docs.google.com/']) {
    const calls = [];
    await assert.rejects(readGoogleCsv(SHEET, '12345', async (url, init) => { calls.push({ url, init }); return new Response('', { status: 302, headers: { Location: location } }); }));
    assert.equal(calls.length, 1);
  }
  const calls = [];
  const csv = await readGoogleCsv(SHEET, '12345', async (url, init) => {
    calls.push({ url, init });
    return calls.length === 1 ? new Response('', { status: 302, headers: { Location: 'https://export.googleusercontent.com/csv' } })
      : new Response(HEADER, { headers: { 'Content-Type': 'text/csv' } });
  });
  assert.equal(csv, HEADER); assert.equal(calls.length, 2); assert.deepEqual(calls[1].init.headers, { Accept: 'text/csv' });
});
test('CSV downloads reject HTML and oversized actual UTF8 bodies', async () => {
  for (const response of [new Response('<html>no</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response('я'.repeat(1024 * 1024 + 1), { headers: { 'Content-Type': 'text/csv', 'Content-Length': '1' } })]) {
    await assert.rejects(readGoogleCsv(SHEET, '12345', async () => response));
  }
});
