import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const code = ['Code.gs', 'AlfortGuard.gs'].map(name =>
  fs.readFileSync(new URL(`../integrations/existing-google-sheet/${name}`, import.meta.url), 'utf8')).join('\n');
const book = '1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U';
const gid = '1349432906';
const owner = 'synthetic-owner@example.test';
const service = 'garage-sheets-writer@garage-alfort-test.iam.gserviceaccount.com';
const secret = 'synthetic_reader_integration_secret_32';
const nonce = '17c687dc-1827-4bfc-a22a-56b42baba8d5';
const nextNonce = 'a4ac3c4d-6d3c-4ce3-9c79-9336f8f43d69';
const issued = 1800000000000;
const id = 398886877;
const property = 'ALFORT_DIRECT_OWNER_GUARD_V1';
const description = 'Garage ALFORT direct temporary write ' + nonce;

function signed(fields = {}) {
  const request = { action: 'protect', book, gid, nonce, id, issued, ...fields };
  const key = createHmac('sha256', secret).update('garage-alfort-owner-guard/key/v1').digest();
  const { action, book: target, gid: tab, nonce: token, id: range, issued: time } = request;
  const message = ['garage-alfort-owner-guard/v1', action, target, tab, token, range, time].join('\n');
  return { ...request, signature: createHmac('sha256', key).update(message).digest('hex') };
}

function protection(overrides = {}) {
  return { protectedRangeId: id, range: { sheetId: Number(gid) }, description, warningOnly: false,
    editors: { users: [service, owner], domainUsersCanEdit: false }, requestingUserCanEdit: true, ...overrides };
}

function setup(options = {}) {
  const settings = new Map(Object.entries({ SPREADSHEET_ID: book, SHEET_GID: gid,
    INTEGRATION_ID: 'd3ed4130-3857-4a7f-8d7a-65575b1dc27f', INTEGRATION_SECRET: secret,
    API_URL: 'https://test.supabase.co/functions/v1/pull-manager-sheets/source', ALFORT_OWNER_EMAIL: owner, ...options.settings }));
  const operations = [], lockCalls = [], opened = [], reads = [];
  const sheets = [{ properties: { sheetId: Number(gid), title: 'Оклейка', sheetType: 'GRID' }, protectedRanges: [] },
    { properties: { sheetId: 7, title: 'Synthetic other sheet', sheetType: 'GRID' }, protectedRanges: [] }];
  const response = (data, status = 200) => ({ getResponseCode: () => status, getContentText: () => JSON.stringify(data) });
  const journal = () => JSON.parse(settings.get(property) ?? 'null');
  const bytes = value => Array.from(Buffer.from(value), byte => byte < 128 ? byte : byte - 256);
  const asBuffer = value => Buffer.from(Array.from(value, byte => byte & 255));
  const context = vm.createContext({
    Date: { now: () => issued + 100 },
    ContentService: { MimeType: { JSON: 'application/json' }, createTextOutput: body => ({ setMimeType: () => JSON.parse(body) }) },
    Utilities: { newBlob: value => ({ getBytes: () => bytes(value) }),
      computeHmacSha256Signature: (value, key) => bytes(createHmac('sha256', asBuffer(key)).update(asBuffer(value)).digest()) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => settings.get(key) ?? null,
      setProperty(key, value) { options.onSave?.(JSON.parse(value)); settings.set(key, value); } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => { lockCalls.push('try'); options.onLock?.(settings); return !options.busy; },
      releaseLock: () => { lockCalls.push('release'); } }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => options.effective ?? owner }) },
    SpreadsheetApp: { openById: target => {
      opened.push(target);
      assert.equal(target, book);
      return { getOwner: () => ({ getEmail: () => options.owner ?? owner }) };
    } },
    ScriptApp: { getOAuthToken: () => 'synthetic_google_token' },
    UrlFetchApp: { fetch(url, request) {
      assert.equal(request.headers.Authorization, 'Bearer synthetic_google_token');
      assert.ok(!JSON.stringify(request).includes(secret));
      const path = new URL(url);
      assert.equal(path.origin, 'https://sheets.googleapis.com');
      if (request.method === 'get') {
        reads.push(path);
        assert.equal(path.pathname, '/v4/spreadsheets/' + book);
        assert.ok(!path.searchParams.has('ranges') && !path.searchParams.has('includeGridData'));
        if (options.onRead) options.onRead(reads.length);
        return response({ spreadsheetId: book, sheets });
      }
      assert.equal(path.pathname, '/v4/spreadsheets/' + book + ':batchUpdate');
      const { requests } = JSON.parse(request.payload);
      assert.equal(requests.length, 1);
      const [mutation] = requests;
      const type = Object.keys(mutation).join();
      operations.push(type);
      assert.ok(['addProtectedRange', 'deleteProtectedRange'].includes(type));
      assert.equal(journal().operation.phase, type === 'addProtectedRange' ? 'adding' : 'releasing');
      const apply = () => {
        if (type === 'addProtectedRange') {
          const item = mutation.addProtectedRange.protectedRange;
          assert.deepEqual(item.range, { sheetId: Number(gid) });
          assert.equal(item.warningOnly, false);
          assert.deepEqual(item.editors, { users: [service, owner], domainUsersCanEdit: false });
          assert.match(item.description, /^Garage ALFORT direct temporary write [a-f0-9-]{36}$/);
          sheets[0].protectedRanges.push({ ...item, requestingUserCanEdit: true });
        } else {
          assert.equal(Object.keys(mutation.deleteProtectedRange).join(), 'protectedRangeId');
          const protectedRangeId = mutation.deleteProtectedRange.protectedRangeId;
          const index = sheets[0].protectedRanges.findIndex(item => item.protectedRangeId === protectedRangeId);
          assert.ok(index >= 0);
          sheets[0].protectedRanges.splice(index, 1);
        }
      };
      if (options.onMutation) return options.onMutation({ type, apply, response });
      apply();
      return response({ spreadsheetId: book, replies: [{}] });
    } }
  });
  vm.runInContext(code, context);
  const postRaw = contents => context.doPost({ postData: { contents } });
  return { operations, lockCalls, opened, reads, sheets, journal, postRaw,
    post: (fields = {}) => postRaw(JSON.stringify(signed(fields))) };
}

const status = (action, result, request = { nonce, id }) => ({ status: result, nonce: request.nonce, id: request.id, action });

test('only the exact signed request may reach the lock and Google', () => {
  const fixture = setup();
  const valid = signed();
  const body = JSON.stringify(valid);
  for (const raw of [null, '{}', body.replace('"protect"', '"release"'), body.replace(nonce, nextNonce),
    JSON.stringify(signed({ book: book + 'x' })), JSON.stringify(signed({ gid: Number(gid) })),
    JSON.stringify(signed({ extra: true })), `{"nonce":"${nextNonce}",${body.slice(1)}`, body + ' '.repeat(1024)]) {
    assert.deepEqual(fixture.postRaw(raw), { status: 'rejected' });
  }
  assert.deepEqual(fixture.post({ issued: issued - 300000 }), status('protect', 'uncertain'));
  assert.deepEqual(fixture.post({ issued: issued + 400000 }), status('protect', 'uncertain'));
  assert.deepEqual(fixture.lockCalls, []);
  assert.deepEqual(fixture.opened, []);
  assert.equal(fixture.reads.length, 0);
});

test('owner proof, exact reader configuration and shared lock fail closed', () => {
  for (const options of [{ effective: service }, { owner: service }, { busy: true },
    { settings: { SHEET_GID: '01349432906' } }, { settings: { SPREADSHEET_ID: book + 'x' } },
    { settings: { INTEGRATION_ID: nonce } }, { settings: { ALFORT_WRITE_MODE: 'I_AND_L_V1' } },
    { settings: { ALFORT_OWNER_EMAIL: '' } }, { settings: { ALFORT_WINDOW_JOURNAL_V1: '{}' } },
    { settings: { [property]: '{"highWater":42}' } },
    { onLock: settings => settings.set('ALFORT_WRITE_MODE', 'I_AND_L_V1') },
    { onLock: settings => settings.set('INTEGRATION_SECRET', secret + '_rotated') }]) {
    const fixture = setup(options);
    assert.deepEqual(fixture.post(), status('protect', 'uncertain'));
    assert.deepEqual(fixture.lockCalls, options.busy ? ['try'] : ['try', 'release']);
    assert.equal(fixture.reads.length, 0);
  }
});

test('protect and release are exact, idempotent and fenced by a durable high-water mark', () => {
  const fixture = setup();
  assert.deepEqual(fixture.post(), status('protect', 'ok'));
  assert.deepEqual(fixture.sheets[0].protectedRanges, [protection()]);
  assert.deepEqual(fixture.post({ issued: issued + 1 }), status('protect', 'ok'));
  assert.deepEqual(fixture.post({ action: 'release', nonce: nextNonce }), status('release', 'uncertain', { nonce: nextNonce, id }));
  assert.deepEqual(fixture.post({ nonce: nextNonce, id: id + 1, issued: issued + 2 }),
    status('protect', 'uncertain', { nonce: nextNonce, id: id + 1 }));
  assert.deepEqual(fixture.post({ action: 'release', issued: issued + 5 }), status('release', 'ok'));
  assert.deepEqual(fixture.post({ action: 'release', issued: issued + 6 }), status('release', 'ok'));
  assert.deepEqual(fixture.post(), status('protect', 'uncertain'));
  assert.deepEqual(fixture.post({ issued: issued + 7 }), status('protect', 'uncertain'));
  assert.deepEqual(fixture.post({ nonce: nextNonce, id: id + 1, issued: issued + 6 }),
    status('protect', 'uncertain', { nonce: nextNonce, id: id + 1 }));
  assert.deepEqual(fixture.operations, ['addProtectedRange', 'deleteProtectedRange']);
  assert.deepEqual(fixture.sheets[0].protectedRanges, []);
  const next = { nonce: nextNonce, id: id + 1, issued: issued + 7 };
  assert.deepEqual(fixture.post(next), status('protect', 'ok', next));
});

test('an unrelated full-tab protection, colliding ID or marker, and moved tab cause no mutation', () => {
  for (const item of [protection({ protectedRangeId: id + 1, description: 'Existing owner protection' }),
    protection({ description: 'Unrelated range' }), protection({ protectedRangeId: id + 1 }),
    protection({ editors: { users: [owner] } }), protection({ unprotectedRanges: [{ sheetId: Number(gid) }] }),
    protection()]) {
    const fixture = setup();
    fixture.sheets[0].protectedRanges.push(item);
    const expected = item.description === 'Existing owner protection' ? 'refused' : 'uncertain';
    assert.deepEqual(fixture.post(), status('protect', expected));
    assert.deepEqual(fixture.operations, []);
  }
  const foreign = setup();
  foreign.sheets[1].protectedRanges.push(protection({ range: { sheetId: 7 } }));
  assert.deepEqual(foreign.post(), status('protect', 'uncertain'));
  const renamed = setup();
  renamed.sheets[0].properties.title = 'Renamed';
  assert.deepEqual(renamed.post(), status('protect', 'uncertain'));
  assert.deepEqual([...foreign.operations, ...renamed.operations], []);
});

test('only a structured 400/403 with a confirmed absence can refuse an attempted add', () => {
  for (const code of [400, 403, 429]) {
    const fixture = setup({ onMutation: ({ response }) => response({ error: { code, message: 'synthetic',
      status: code === 400 ? 'INVALID_ARGUMENT' : 'PERMISSION_DENIED' } }, code) });
    const expected = code === 429 ? 'uncertain' : 'refused';
    assert.deepEqual(fixture.post(), status('protect', expected));
    assert.deepEqual(fixture.post({ issued: issued + 1 }), status('protect', expected));
    assert.deepEqual(fixture.operations, ['addProtectedRange']);
    assert.equal(fixture.journal().operation.phase, code === 429 ? 'adding' : 'refused');
  }
  const brokenRead = setup({ onMutation: ({ response }) => response({ error: {
    code: 403, message: 'synthetic', status: 'PERMISSION_DENIED' } }, 403), onRead: count => {
      if (count > 1) throw new Error('lost Google read');
    } });
  assert.deepEqual(brokenRead.post(), status('protect', 'uncertain'));
  assert.equal(brokenRead.journal().operation.phase, 'adding');
});

test('lost add and release replies reconcile exact readbacks and keep missing evidence pending', () => {
  const committed = setup({ onMutation: ({ apply }) => { apply(); throw new Error('lost Google response'); } });
  assert.deepEqual(committed.post(), status('protect', 'ok'));
  assert.deepEqual(committed.post({ action: 'release' }), status('release', 'ok'));

  let delayedAdd;
  const pending = setup({ onMutation: ({ type, apply }) => {
    if (type === 'addProtectedRange') delayedAdd = apply;
    throw new Error('lost Google response');
  } });
  assert.deepEqual(pending.post(), status('protect', 'uncertain'));
  assert.deepEqual(pending.post(), status('protect', 'uncertain'));
  assert.deepEqual(pending.post({ action: 'release' }), status('release', 'uncertain'));
  assert.deepEqual(pending.operations, ['addProtectedRange']);
  delayedAdd();
  assert.deepEqual(pending.post(), status('protect', 'ok'));
  assert.deepEqual(pending.post({ action: 'release' }), status('release', 'uncertain'));
  assert.deepEqual(pending.post({ action: 'release' }), status('release', 'uncertain'));
  assert.deepEqual(pending.operations, ['addProtectedRange', 'deleteProtectedRange']);
  pending.sheets[0].protectedRanges.length = 0;
  assert.deepEqual(pending.post({ action: 'release' }), status('release', 'ok'));
});

test('release leaves replaced markers intact and failed persistence blocks every REST mutation', () => {
  const replaced = setup();
  assert.equal(replaced.post().status, 'ok');
  replaced.sheets[0].protectedRanges[0].description = 'Replacement owner protection';
  assert.deepEqual(replaced.post({ action: 'release' }), status('release', 'uncertain'));
  assert.deepEqual(replaced.operations, ['addProtectedRange']);
  assert.equal(replaced.sheets[0].protectedRanges.length, 1);

  const unavailable = setup({ onSave: () => { throw new Error('script property write unavailable'); } });
  assert.deepEqual(unavailable.post(), status('protect', 'uncertain'));
  assert.deepEqual(unavailable.operations, []);
});
