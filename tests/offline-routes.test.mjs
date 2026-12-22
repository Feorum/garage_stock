import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const scope = 'https://workshop.example.invalid/garage_stock/';
const shell = ['./', './index.html', './sdk.js'];
const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const handlers = {};
runInNewContext(source, {
  URL,
  self: { registration: { scope }, addEventListener: (name, fn) => { handlers[name] = fn; } },
  __GARAGE_SHELL__: shell,
  caches: { open: async () => ({ match: async key => key.url ?? key }) },
});

async function lookup(relative, options) {
  const request = { url: new URL(relative, scope).href, mode: 'navigate', method: 'GET', headers: new Headers(), ...options };
  let response;
  handlers.fetch({ request, respondWith(promise) { response = promise; } });
  return response;
}

test('section navigations share only the existing root or index shell, including filters and nested cards', async () => {
  for (const entry of ['./', 'index.html']) {
    for (const route of ['my-work', 'history', 'my-pay', 'calendar', 'calendar/2026-12-28/c-1',
      'orders/v1/review', 'home?week=2026-12-28', 'orders?week=2026-12-28&metric=orders&day=2026-12-29',
      'orders?view=favorites', 'settings/views', 'shift?week=2026-12-28', 'reports?panel=acts',
      'reports?panel=results', 'reports?visit=order1', 'reports?visit=custom-v2']) {
      assert.equal(await lookup(entry + '#' + route), new URL(entry, scope).href);
    }
  }
  assert.equal(await lookup('sdk.js', { mode: 'cors' }), scope + 'sdk.js');
});

test('fragments cannot add callbacks, private requests, other origins or resources to the shell', async () => {
  for (const url of ['index.html?token_hash=fixture#calendar', 'index.html?day=1#history',
    'index.html#access_token=fixture&type=recovery', '#error=access_denied', '#calendar?code=fixture',
    '#my-work?day=2026-12-28&access_token=fixture', 'account.html#calendar', 'account.html?code=fixture',
    'sdk.js#calendar', 'release.json#today', 'rest/v1/rpc/garage_mechanic_week#calendar',
    '#orders?panel=acts', '#reports?panel=other', '#reports?visit=v1&code=fixture',
    '#reports?panel=acts&access_token=fixture', '#reports?visit=abc/def',
    '../other-app/index.html#calendar', 'https://another.example.invalid/garage_stock/index.html#calendar']) {
    assert.equal(await lookup(url), undefined, url);
  }
  for (const options of [{ method: 'POST' }, { headers: new Headers({ Authorization: 'Bearer fixture' }) },
    { mode: 'cors' }, { mode: 'same-origin' }]) {
    assert.equal(await lookup('index.html#calendar', options), undefined);
  }
});
