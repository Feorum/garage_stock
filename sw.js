// The release builder substitutes the application entry's complete public module graph.
// Waiting for previous tabs to close keeps a single release in each running app.
const CACHE_PREFIX = 'garage-log-';
const RELEASE = '__GARAGE_RELEASE__';
const CACHE = CACHE_PREFIX + RELEASE;
const SHELL = __GARAGE_SHELL__;
const urls = new Set(SHELL.map(path => new URL(path, self.registration.scope).href));
const entries = new Set([self.registration.scope, new URL('index.html', self.registration.scope).href]);

// Fragments select client-side screens. Only match the public entry document
// for a navigation, never an auth callback, request query, asset or API URL.
function shellKey(request) {
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  if (urls.has(request.url)) return request;
  if (request.mode !== 'navigate') return;
  const url = new URL(request.url);
  const [route, filters, extra] = url.hash.split('?');
  if (extra !== undefined || !/^#[a-z][a-z-]*(?:\/[\w-]+)*$/.test(route)) return;
  // The reports drawer can be reached from a bookmark or an issued act.
  // Cache only the existing public shell, never the fragment or any RPC data.
  const reportPanel = route === '#reports' && filters &&
    /^(?:panel=(?:acts|results)|visit=(?:custom-)?[a-z0-9_-]{1,100})$/i.test(filters);
  if (filters && !reportPanel && !filters.split('&').every(pair => /^(week|day|metric|view|status)=[\w.%-]+$/.test(pair))) return;
  url.hash = '';
  if (entries.has(url.href) && urls.has(url.href)) return url.href;
}

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(
    SHELL.map(path => new Request(new URL(path, self.registration.scope), { cache: 'reload' }))
  )));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE).map(key => caches.delete(key))
  )));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const key = shellKey(request);
  if (!key) return;
  event.respondWith(caches.open(CACHE).then(async cache =>
    await cache.match(key) || await fetch(request)
  ));
});
