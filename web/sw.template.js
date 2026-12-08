// Service worker, generated into dist/sw.js by vite.config.ts (`serviceWorker()`), which fills
// in VERSION and SHELL. Caddy serves it with Cache-Control: no-cache, so a new build is seen
// on the next visit.
//
//   app shell (pages, scripts, styles, wasm, fonts, icons)  precached; pages network-first
//   /assets/*  (content-hashed)                              cache-first
//   /packs/**.json, /community/manifest.json                 network-first, cache fallback
//   /packs/ pictures                                         cache-first, the last ~60 kept
//   /community/ pictures                                     network-first: an unpublished
//                                                            picture must disappear
//   /api/*, other origins, non-GET                           never touched
const VERSION = '__VERSION__';
const SHELL = __SHELL__;
const SHELL_CACHE = `shell-${VERSION}`;
const PICS = 'pics-v1';
const DATA = 'data-v1';
const PICS_MAX = 60;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL_CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('shell-') && k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Keeps the newest `max` entries of a runtime cache (insertion order). */
async function trim(name, max) {
  const c = await caches.open(name);
  const keys = await c.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((k) => c.delete(k)));
}

async function networkFirst(req, cacheName, fallbackUrl, max) {
  try {
    const res = await fetch(req);
    if (res.ok) {
      const copy = res.clone();
      void caches.open(cacheName).then((c) => c.put(req, copy)).then(() => max && trim(cacheName, max));
    }
    return res;
  } catch (err) {
    const hit = (await caches.match(req, { ignoreSearch: true, ignoreVary: true })) ?? (fallbackUrl && (await caches.match(fallbackUrl, { ignoreVary: true })));
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, cacheName, max) {
  // Static files only: a Vary (Origin from the dev server, Accept-Encoding from compression)
  // must not make a module script's CORS request miss the copy precached without it.
  const hit = await caches.match(req, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    const copy = res.clone();
    void caches.open(cacheName).then((c) => c.put(req, copy)).then(() => max && trim(cacheName, max));
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const p = url.pathname;

  if (req.mode === 'navigate') {
    // The page itself: fresh when online; offline, this language's page, else the root one.
    e.respondWith(networkFirst(req, SHELL_CACHE, '/'));
  } else if (p.startsWith('/assets/')) {
    e.respondWith(cacheFirst(req, SHELL_CACHE));
  } else if (p.endsWith('.json') && (p.startsWith('/packs/') || p.startsWith('/community/'))) {
    e.respondWith(networkFirst(req, DATA));
  } else if (p.startsWith('/packs/')) {
    e.respondWith(cacheFirst(req, PICS, PICS_MAX));
  } else if (p.startsWith('/community/')) {
    e.respondWith(networkFirst(req, PICS, null, PICS_MAX));
  } else if (SHELL.includes(p)) {
    e.respondWith(networkFirst(req, SHELL_CACHE));
  }
});
